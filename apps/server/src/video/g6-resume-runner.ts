/** Same-attempt adapter. Neither claims a new stage nor dispatches models. */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { assertSystemAutoApprovalReceipt } from "@workloom/pipeline-control";
import { VIDEO_SYSTEM_AUTO_APPROVAL_POLICY as policy } from "@hyperreality/video-pipeline";
import { ARCHIVE_SCHEMA_VERSION, ArchiveStore, classifyError, type StageContext, type StageRunner } from "@hyperreality/video-studio";
import { acquireProjectLease, archiveEnabled, archiveWorkDir, type ProjectLease } from "./archive-host.js";
import { verifiedResumeRequest, type PreproductionResumeRequest } from "./archive-resume.js";
import { commitContinuedStage, commitG6RejectedStage, readContinuationCandidate } from "./continue-stage-commit.js";
import { verifyPortraitArchiveReuseAcceptance } from "./portrait-reuse-acceptance.js";
import { g6ReviewDirectory, recoverCurrentCards, type CurrentCardsInput, type G6ReviewSource } from "./recover-current-cards.js";

type Row = Record<string, unknown>;
type Scope = { tenantId: string; workspaceId: string };
type Identity = Parameters<typeof readContinuationCandidate>[0];
type Cards = ReturnType<typeof recoverCurrentCards>;
type Runner = Pick<StageRunner, "run" | "currentContext">;
export interface G6ResumeContext {
  lease: ProjectLease;
  projectId: string;
  runId: string;
  attempt: number;
  stageRunId: string;
  request: PreproductionResumeRequest;
  shots: Cards["shots"];
  cards: Cards;
  evidence: Row;
  gates: Row[];
  previousOutput: Row;
  failure: { errorClass: string | null; errorMsg: string | null; decisionId: string; outputSha256: string };
  continuationDir: string;
  runner: Runner;
}
export interface G6ResumeInput {
  projectId: string;
  expectedRunId: string;
  expectedAttempt: number;
  expectedOutputSha256?: string;
  operatorId: string;
}

const component = (s: unknown): s is string => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/u.test(s);
const hash = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/u.test(s);
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const json = (data: unknown) => Buffer.from(JSON.stringify(data, null, 2));
function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error("G6_RESUME_" + code);
}
function row(v: unknown): Row {
  check(v && typeof v === "object" && !Array.isArray(v), "OBJECT");
  return v as Row;
}
function parse(bytes: Buffer) {
  return row(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)));
}
async function read(file: string) {
  check(await realpath(file) === file, "PATH");
  const f = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await f.stat();
    check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 8_000_000, "FILE");
    const data = await f.readFile();
    check(data.length === stat.size && await realpath(file) === file, "CHANGED");
    return data;
  } finally { await f.close(); }
}
async function absent(file: string) {
  try { await lstat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new Error("G6_RESUME_ALREADY_CLAIMED");
}
async function syncDir(dir: string) {
  const handle = await open(dir, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}
async function publish(path: string, bytes: Buffer) {
  check(await realpath(dirname(path)) === dirname(path), "PATH");
  const f = await open(path, "wx", 0o600);
  try { await f.writeFile(bytes); await f.sync(); }
  finally { await f.close(); }
  await syncDir(dirname(path));
}

const actions = new Map([
  ["G1_DOSSIER", "dossier.confirm"], ["G2_THEME", "theme.confirm"], ["G3_INSIGHT", "insight.confirm"],
  ["G4_PRD", "prd.confirm"], ["G5_PORTRAIT", "portrait.confirm"], ["G6_PROMPT", "prompt.confirm"],
  ["G7_FINAL", "preproduction.finalize"],
]);
export async function verifyGate(gate: Row, dir: string, workDir: string, rejected = false) {
  const key = gate.gate;
  check(typeof key === "string" && actions.has(key) && gate.degraded === false
    && gate.approved === !rejected && (rejected ? ["failed", "blocked"].includes(String(gate.status)) : gate.status === "passed"),
    "GATE");
  const receipt = assertSystemAutoApprovalReceipt(gate.autoApproval, {
    policyId: policy.id, policyVersion: policy.version, gateKey: key,
    outcome: rejected ? gate.status === "blocked" ? "blocked" : "repair" : "passed",
  });
  const refs = Array.isArray(receipt.evidenceRefs) ? receipt.evidenceRefs : [];
  check(refs.length === 1 && refs[0]?.kind === "file" && typeof refs[0]?.ref === "string", "GATE_BINDING");
  const report = resolve(workDir, refs[0]!.ref as string);
  check(report.startsWith(dir + "/") && basename(report) === key + ".md", "GATE_BINDING");
  const hash = digest(await read(report));
  check(receipt.action === actions.get(key) && receipt.artifactSha256 === hash && receipt.expectedFactHash === hash
    && receipt.factHash === hash && equal(receipt.evidenceRefs, [{ id: "gate:" + key, kind: "file", sha256: hash,
      ref: relative(workDir, report) }]), "GATE_BINDING");
  check(!receipt.checks.some(c => c.status === "failed" && (c.repairClass === "reconcile"
    || ["budget", "qualification", "permission", "fence", "fact_hash"].includes(c.category)))
    && (gate.dispatchEvidence === undefined || row(gate.dispatchEvidence).receiptUnverified === false), "RECONCILE_REQUIRED");
  check(Array.isArray(gate.evidence) && gate.evidence.length, "EVIDENCE");
  for (const item of gate.evidence.map(row)) {
    check(item.scope === "complete-text" && typeof item.path === "string" && item.path.startsWith(dir + "/")
      && digest(await read(item.path)) === item.sha256, "EVIDENCE");
  }
  if (key !== "G6_PROMPT" && key !== "G7_FINAL") {
    check(gate.via === "llm" && gate.evidence.some(item => item.path === report && item.sha256 === hash)
      && Array.isArray(gate.receipts) && gate.receipts.length && row(gate.dispatchEvidence).invocations === gate.receipts.length
      && gate.receipts.map(row).every(r => r.finishReason === "stop" && typeof r.responseId === "string" && r.responseId.trim()
        && [r.requestHash, r.responseHash].every(s => typeof s === "string" && /^[a-f0-9]{64}$/.test(s)))
      && row(gate.dispatchEvidence).receiptUnverified === false, "PREDECESSOR");
  }
}

type Binding = Omit<CurrentCardsInput, "outputBytes" | "outputSha256" | "source"> & { gateDir: string; stageRunId: string };
type Review = { source: G6ReviewSource; output: Row; gates: Row[] };

export function verifyCalls(output: Row) {
  check(!output.receiptUnverified && (output.modelCallOutcomes === undefined
    || (Array.isArray(output.modelCallOutcomes)
      && output.modelCallOutcomes.every(call => row(call).dispatchOutcome === "verified-complete"))), "RECONCILE_REQUIRED");
}

/** Bind a rejection to the current cards. Only G6 may change. Its input checkpoint
 * remains in the original directory and its contracts come from the latest review. */
async function rejection(binding: Binding, outputBytes: Buffer, outputSha256: string, previous?: Review) {
  const output = parse(outputBytes);
  verifyCalls(output);
  check(output.success === false && output.degraded !== true && !output.promptsRef && !output.cliShotlistRef
    && !output.marketingFactsRef && !output.scenePolicyReportRef && !output.shotlistRef
    && !output.insightContinuation && !output.insightInterruption, "RECONCILE_REQUIRED");
  const evidence = row(output.productionEvidence);
  check(Array.isArray(evidence.gates) && evidence.gates.length === 4, "GATES");
  const gates = evidence.gates.map(row);
  const g6 = gates[3]!, decisionId = g6.decisionId;
  check(g6.gate === "G6_PROMPT" && g6.via === "llm" && component(decisionId), "DECISION");
  if (previous) {
    check(equal(previous.gates.slice(0, 3), gates.slice(0, 3))
      && equal(previous.gates[3]!.promptCheckpoint, g6.promptCheckpoint), "PREDECESSOR_CHANGED");
    const old = row(previous.output.vendorConfirmations), current = row(output.vendorConfirmations);
    check(equal(current, { ...old, priorPrompts: old.prompts, prompts: current.prompts }), "CONFIRMATIONS_CHANGED");
  }
  const source = previous?.source;
  const dir = source ? g6ReviewDirectory(binding.gateDir, source) : binding.gateDir;
  const cards = recoverCurrentCards({ ...binding, outputBytes, outputSha256, source });
  // The predecessor files are verified on the original step and compared byte-for-byte above.
  if (!source) for (const gate of gates.slice(0, 3)) await verifyGate(gate, binding.gateDir, binding.workDir);
  await verifyGate(g6, dir, binding.workDir, true);
  return { output, gates, evidence, cards,
    source: { stageRunId: binding.stageRunId, outputSha256, decisionId, continued: Boolean(previous) } };
}

/** A second request never adopts an uncommitted result. Resolve each link from
 * the locked database digest, its archived backup and the original claim. */
async function failedReviews(binding: Binding, main: string, prior: Awaited<ReturnType<typeof readContinuationCandidate>>,
  expectedOutputSha256?: string, expectedClaim?: Buffer) {
  const { gateDir, projectId, runId, attempt, stageRunId, inputSha256, tenantId, workspaceId } = binding;
  const chain: Array<{ bytes: Buffer; sha256: string; errorClass: unknown; errorMsg: unknown; operatorId?: string }> = [];
  const seen = new Set<string>();
  let file = main + ".output.json", sha256 = prior.output_sha256;
  let errorClass: unknown = prior.error_class, errorMsg: unknown = prior.error_msg;
  let operatorId: string | undefined;
  for (;;) {
    const bytes = await read(file);
    check(digest(bytes) === sha256 && !seen.has(sha256) && errorClass !== "RECEIPT_UNVERIFIED", "OUTPUT");
    seen.add(sha256);
    chain.push({ bytes, sha256, errorClass, errorMsg, operatorId });
    const link = parse(bytes).promptContinuation;
    if (link === undefined) break;
    check(expectedOutputSha256 === prior.output_sha256, "SOURCE_UNBOUND");
    const source = row(link).sourceOutputSha256;
    check(hash(source), "LINEAGE");
    sha256 = source;
    const suffix = ".failed-" + source;
    file = main + suffix + ".output.json";
    const receipt = parse(await read(main + suffix + ".receipt.json"));
    check(receipt.projectId === projectId && receipt.runId === runId && receipt.stageRunId === stageRunId
      && receipt.stageId === "preproduction" && receipt.attempt === attempt && receipt.expectedOutputSha256 === source
      && receipt.backupRef === prior.output_ref.replace(".output.json", suffix + ".output.json")
      && receipt.outputRef === prior.output_ref && component(receipt.operatorId), "BACKUP");
    operatorId = receipt.operatorId;
    errorClass = row(receipt.row).error_class;
    errorMsg = row(receipt.row).error_msg;
  }
  let point: Awaited<ReturnType<typeof rejection>> | undefined;
  const reviews: string[] = [];
  for (const [index, item] of chain.reverse().entries()) {
    const verified = await rejection(binding, item.bytes, item.sha256, point);
    if (point) {
      const parent = chain[index - 1]!;
      const dir = g6ReviewDirectory(gateDir, point.source);
      if (point.source.continued) reviews.push(point.source.outputSha256);
      const claim = parse(await read(join(dir, "claim.json")));
      const result = await read(join(dir, "result.json")), saved = parse(result);
      const outcome = row(saved.outcome);
      const expected = { stageId: "preproduction", projectId, runId, attempt, stageRunId, inputSha256,
        tenantId, workspaceId, operatorId: parent.operatorId, continued: true };
      const failure = { decisionId: point.source.decisionId, outputSha256: parent.sha256,
        errorClass: parent.errorClass, errorMsg: parent.errorMsg };
      check(Object.entries(expected).every(([k, v]) => claim[k] === v)
        && equal(claim.previousFailure, failure) && (await read(join(dir, "failure.json"))).equals(result)
        && equal(saved.output, verified.output) && outcome.status === "failed"
        && outcome.errorClass === item.errorClass && outcome.errorMsg === item.errorMsg, "HISTORY");
      await absent(join(dir, "exception.json"));
    }
    point = verified;
  }
  check(point, "BREAKPOINT");
  const continuationDir = g6ReviewDirectory(gateDir, point.source);
  if (point.source.continued) {
    const parent = dirname(continuationDir);
    if (expectedClaim) reviews.push(prior.output_sha256);
    if (reviews.length) {
      check(await realpath(parent) === parent && equal((await readdir(parent)).sort(), reviews.sort()), "ALREADY_CLAIMED");
    } else await absent(parent);
  }
  if (expectedClaim) check((await read(join(continuationDir, "claim.json"))).equals(expectedClaim), "CLAIM_CHANGED");
  else await absent(continuationDir);
  return { ...point, continuationDir };
}

async function recover(identity: Identity, expectedOutputSha256?: string, expectedClaim?: Buffer) {
  const { scope, projectId, runId, attempt } = identity;
  const prior = await readContinuationCandidate(identity);
  const root = await realpath(archiveWorkDir());
  const store = new ArchiveStore(root, scope.workspaceId, projectId);
  const stem = "stages/preproduction/attempt-" + attempt;
  const main = join(store.root, stem);
  check(component(prior.id) && prior.input_ref === stem + ".input.json" && prior.output_ref === stem + ".output.json"
    && prior.created_at && hash(prior.output_sha256), "SOURCE");
  check(expectedOutputSha256 === undefined || prior.output_sha256 === expectedOutputSha256, "STALE");
  const createdAt = new Date(prior.created_at).toISOString();
  const archive = await store.readManifest();
  check(archive && archive.schemaVersion === ARCHIVE_SCHEMA_VERSION && archive.pipelineKind === "narrative"
    && archive.projectIdentity?.kind === "narrative" && archive.projectIdentity.createdAt === createdAt
    && archive.ledger.preproduction?.status === "failed" && archive.ledger.preproduction.attempt === attempt, "ARCHIVE");
  const inputBytes = await read(main + ".input.json"), envelope = parse(inputBytes);
  const request = verifiedResumeRequest(envelope, {
    scope: { ...scope, projectId, runId }, isMarketing: false, createdAt, attempt,
  });
  check(request, "SNAPSHOT");
  const workDir = join(root, "workspaces", scope.workspaceId);
  const gateDir = join(workDir, "gates", projectId, "attempt-" + attempt);
  await absent(join(gateDir, "g3-continuation"));
  for (const suffix of ["meta", "prompts", "shotlist", "scene-policy-report"]) await absent(main + "." + suffix + ".json");
  const path = process.env.HR_PORTRAIT_REUSE_MANIFEST?.trim();
  const sha256 = process.env.HR_REAL_PORTRAIT_MANIFEST_SHA256?.trim();
  check(path && sha256 && /^[a-f0-9]{64}$/.test(sha256)
    && row(row(request.metadata.brief).constraints).portraitReuseSha256 === sha256, "PORTRAIT_MANIFEST");
  const inputSha256 = digest(inputBytes);
  const binding = { ...scope, projectId, runId, attempt, workDir, manifest: { path, sha256 },
    inputSha256, stageRunId: prior.id, gateDir };
  const point = await failedReviews(binding, main, prior, expectedOutputSha256, expectedClaim);
  const { cards, output: previousOutput, gates, evidence, continuationDir } = point;
  check(cards.copies.selectionReceipt.rawIntent === request.rawIntent, "INTENT");
  const decisionId = point.source.decisionId;
  const failure = { errorClass: prior.error_class, errorMsg: prior.error_msg, decisionId, outputSha256: prior.output_sha256 };
  return { store, stem, workDir, prior, request, cards, evidence, gates, previousOutput, failure, continuationDir, binding, point,
    stageInput: row(envelope.input), inputSha256 };
}
type Recovery = Awaited<ReturnType<typeof recover>>;

async function validateSuccess(output: Row, recovered: Recovery, identity: Identity) {
  const { continuationDir, workDir, gates, failure, prior } = recovered;
  const { projectId, runId, attempt } = identity;
  verifyCalls(output);
  check(equal(output.promptContinuation, { runId, stageRunId: prior.id, attempt, sourceOutputSha256: failure.outputSha256,
    sourceDecisionId: failure.decisionId }), "LINEAGE");
  const list = row(output.productionEvidence).gates;
  check(Array.isArray(list) && list.length === 6, "GATES");
  const current = list.map(row);
  for (const old of gates.slice(0, 3)) check(current.some(item => equal(item, old)), "PREDECESSOR_CHANGED");
  const reuse = current.find(g => g.gate === "G5_PORTRAIT");
  check(reuse?.approved === true && reuse.status === "passed" && reuse.degraded === false
    && reuse.via === "archive-reuse-acceptance", "PORTRAITS");
  verifyPortraitArchiveReuseAcceptance({ workDir, projectId, proof: reuse.archiveReuse, evidence: reuse.evidence });
  for (const key of ["G6_PROMPT", "G7_FINAL"]) {
    const gate = current.find(g => g.gate === key);
    check(gate, "GATES");
    await verifyGate(gate, continuationDir, workDir);
    if (key === "G6_PROMPT") check(gate.supersedesDecisionId === failure.decisionId
      && equal(gate.promptCheckpoint, gates[3]!.promptCheckpoint)
      && row(gate.promptQuality).g6Eligible === true, "G6");
    else check(row(gate.renderEligibility).eligible === true, "G7");
  }
}

function stageAdapter(identity: Identity, saved: Recovery): Runner {
  let active: StageContext | null = null, used = false;
  const { projectId, attempt, runId, operatorId } = identity;
  const { store, stem, continuationDir: dir, prior } = saved;
  const scope = { stageId: "preproduction", projectId, attempt, runId, operatorId, stageRunId: prior.id, continued: true };
  const local = (file: string, data: unknown) => publish(join(dir, file), json(data));
  const allowed = new Set(["prompts", "shotlist", "scene-policy-report"].map(k => stem + "." + k + ".json"));
  const written = new Map<string, string>();
  const ctx: StageContext = {
    stageId: scope.stageId, attempt,
    async log(level, msg, data) {
      check(active === ctx, "INACTIVE");
      await store.appendJsonl("logs/preproduction.jsonl", { ...data, ...scope, level, msg });
    },
    async heartbeat(data) {
      check(active === ctx, "INACTIVE");
      await store.appendJsonl("events.jsonl", { ...data, ...scope, kind: "stage.heartbeat" });
    },
    async writeArtifact(ref, data, opts) {
      check(active === ctx && allowed.has(ref) && !written.has(ref), "ARTIFACT");
      const bytes = json(data);
      check(bytes.length <= (opts?.maxBytes ?? 4 * 1024 * 1024), "ARTIFACT_TOO_LARGE");
      await publish(join(dir, basename(ref)), bytes);
      const sha256 = digest(bytes);
      written.set(ref, sha256);
      return { sha256, bytes: bytes.length, truncated: false };
    },
  };
  return {
    currentContext: () => active,
    async run(stageId, input, fn) {
      check(stageId === scope.stageId && !used, "ALREADY_CLAIMED");
      used = true;
      const current = await recover(identity, prior.output_sha256);
      check(equal(current.prior, prior) && current.inputSha256 === saved.inputSha256 && current.continuationDir === dir
        && equal(current.cards.shots, saved.cards.shots) && equal(current.previousOutput, saved.previousOutput)
        && equal(current.gates, saved.gates) && equal(current.failure, saved.failure)
        && equal(current.request, saved.request), "STALE");
      const proposed = typeof input === "function" ? input(ctx) : input;
      check(equal(parse(json(proposed)), current.stageInput), "INPUT_CHANGED");
      if (current.point.source.continued) {
        await mkdir(dirname(dir), { mode: 0o700, recursive: true });
        check(await realpath(dirname(dir)) === dirname(dir), "PATH");
        await syncDir(dirname(dirname(dir)));
      }
      await mkdir(dir, { mode: 0o700 });
      try {
        await syncDir(dirname(dir));
        const claim = json({ ...scope, ...identity.scope, inputSha256: current.inputSha256,
          previousFailure: current.failure, claimedAt: new Date().toISOString() });
        await publish(join(dir, "claim.json"), claim);
        active = ctx;
        const result = await fn(ctx);
        active = null;
        const bytes = json(result);
        await publish(join(dir, "result.json"), bytes);
        const archived = parse(bytes), output = row(archived.output);
        const failed = output.success !== true || (archived.outcome && row(archived.outcome).status !== "done");
        if (failed) {
          await publish(join(dir, "failure.json"), bytes);
          await store.appendJsonl("events.jsonl", { ...scope, kind: "stage.continuation_failed", status: result.outcome?.status ?? "failed" });
          check(output.success === false, "OUTCOME");
          // Only a complete, independently verifiable G6 rejection can become
          // the next source. Other failures retain their exclusive claim.
          if (!output.promptContinuation || !output.productionEvidence) return output;
        }
        // A review may run long enough for an operator to revoke a permission or for a file to change.
        // Re-verify every original pin before copying any artifact into the canonical handoff.
        const final = await recover(identity, prior.output_sha256, claim);
        check(equal(final.prior, prior) && final.inputSha256 === current.inputSha256 && final.continuationDir === dir,
          "SOURCE_CHANGED");
        const commit = { ...identity, stageRunId: prior.id, expectedOutputSha256: prior.output_sha256, output };
        if (failed) {
          const { status, errorClass, errorMsg } = row(archived.outcome);
          check(status === "failed" && written.size === 0 && typeof errorClass === "string" && errorClass.trim()
            && errorClass !== "RECEIPT_UNVERIFIED" && typeof errorMsg === "string" && errorMsg.trim(), "OUTCOME");
          const body = json(output);
          await rejection(final.binding, body, digest(body), final.point);
          check((await read(join(dir, "claim.json"))).equals(claim)
            && (await read(join(dir, "result.json"))).equals(bytes)
            && (await read(join(dir, "failure.json"))).equals(bytes), "RESULT_CHANGED");
          await commitG6RejectedStage(commit, { inputSha256: final.inputSha256, sourceDecisionId: final.failure.decisionId,
            failure: { errorClass, errorMsg } });
          return output;
        }
        await validateSuccess(output, final, identity);
        check(written.has(stem + ".prompts.json") && written.has(stem + ".shotlist.json")
          && output.promptsSha256 === written.get(stem + ".prompts.json")
          && output.cliShotlistSha256 === written.get(stem + ".shotlist.json"), "HANDOFF");
        for (const [ref, hash] of written) {
          const data = await read(join(dir, basename(ref)));
          check(digest(data) === hash, "ARTIFACT_CHANGED");
          await publish(join(store.root, ref), data);
        }
        await commitContinuedStage(commit);
        return output;
      } catch (error) {
        try {
          await local("exception.json", { ...scope, failedAt: new Date().toISOString(), errorClass: classifyError(error),
            message: error instanceof Error ? error.message : String(error), artifacts: Object.fromEntries(written) });
        } catch (cause) { throw new AggregateError([error, cause], "G6_RESUME_FAILURE_ARCHIVE"); }
        throw error;
      } finally { active = null; }
    },
  };
}

/** Ownership of a successful lease transfers to the studio worker, including all asynchronous failure paths. */
export async function prepareG6Resume(scope: Scope, input: G6ResumeInput): Promise<G6ResumeContext> {
  const { projectId, expectedRunId: runId, expectedAttempt: attempt, operatorId } = input;
  check(archiveEnabled() && [scope.tenantId, scope.workspaceId, projectId, runId, operatorId].every(component)
    && Number.isSafeInteger(attempt) && attempt > 0 && operatorId !== "GUEST"
    && (input.expectedOutputSha256 === undefined || hash(input.expectedOutputSha256)), "INPUT");
  const tenant = { tenantId: scope.tenantId, workspaceId: scope.workspaceId };
  const lease = await acquireProjectLease(tenant, projectId);
  check(lease, "BUSY");
  try {
    const identity = { scope: tenant, projectId, runId, attempt, operatorId, lease };
    const saved = await recover(identity, input.expectedOutputSha256);
    const { request, cards, gates, evidence, previousOutput, failure, continuationDir } = saved;
    return { lease, projectId, runId, attempt, stageRunId: saved.prior.id, request, cards, shots: cards.shots, gates,
      evidence, previousOutput, failure, continuationDir, runner: stageAdapter(identity, saved) };
  } catch (error) {
    try { await lease.release(); }
    catch (releaseError) { throw new AggregateError([error, releaseError], "G6_RESUME_RELEASE_FAILED"); }
    throw error;
  }
}
