/** Same-attempt narrative G2 gate continuation. Re-enters only the rejected
 * theme gate after proving the latest failed source's receipt, report bytes
 * and scope. It never claims a new attempt or dispatches outside the worker. */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { VIDEO_SYSTEM_AUTO_APPROVAL_POLICY as policy } from "@hyperreality/video-pipeline";
import { assertSystemAutoApprovalReceipt } from "@workloom/pipeline-control";
import { ARCHIVE_SCHEMA_VERSION, ArchiveStore, classifyError, type StageContext, type StageRunner } from "@hyperreality/video-studio";
import { acquireProjectLease, archiveEnabled, archiveWorkDir, type ProjectLease } from "./archive-host.js";
import { verifiedResumeRequest, type PreproductionResumeRequest } from "./archive-resume.js";
import { commitContinuedStage, commitNarrativeGateContinuedStage, readContinuationCandidate } from "./continue-stage-commit.js";
import { verifyCalls, verifyGate } from "./g6-resume-runner.js";
import { verifyPortraitArchiveReuseAcceptance } from "./portrait-reuse-acceptance.js";

type Row = Record<string, unknown>;
type Scope = { tenantId: string; workspaceId: string };
type Identity = Parameters<typeof readContinuationCandidate>[0];
type Runner = Pick<StageRunner, "run" | "currentContext">;

/** One explicit G2 continuation per failed G2 source. The exclusive claim is the limit. */
export const NARRATIVE_G2_RESUME_LIMIT = 1;

export interface NarrativeGateResumeInput {
  projectId: string;
  expectedRunId: string;
  expectedAttempt: number;
  expectedOutputSha256?: string;
  operatorId: string;
}

export interface NarrativeGateResumeContext {
  kind: "narrative-gate";
  resumeGate: "G2_THEME";
  lease: ProjectLease;
  projectId: string;
  runId: string;
  attempt: number;
  stageRunId: string;
  request: PreproductionResumeRequest;
  gates: Row[];
  passedGates: Row[];
  evidence: Row;
  previousOutput: Row;
  failure: { errorClass: string | null; errorMsg: string | null; decisionId: string; outputSha256: string };
  continuationDir: string;
  runner: Runner;
}

const actions: Record<string, string> = {
  G2_THEME: "theme.confirm", G3_INSIGHT: "insight.confirm", G4_PRD: "prd.confirm",
  G6_PROMPT: "prompt.confirm", G7_FINAL: "preproduction.finalize",
};
const order = ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"];

const component = (s: unknown): s is string => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/u.test(s);
const hash = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/u.test(s);
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const json = (data: unknown) => Buffer.from(JSON.stringify(data, null, 2));
function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error("G2_RESUME_" + code);
}
function row(v: unknown): Row {
  check(v && typeof v === "object" && !Array.isArray(v), "OBJECT");
  return v as Row;
}
function parse(bytes: Buffer): Row {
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
  throw new Error("G2_RESUME_ALREADY_CLAIMED");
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

function lineage(runId: string, stageRunId: string, attempt: number, failure: NarrativeGateResumeContext["failure"]) {
  return { gate: "G2_THEME", runId, stageRunId, attempt,
    sourceOutputSha256: failure.outputSha256, sourceDecisionId: failure.decisionId };
}

/** Verify a rejected gate proof by its own report and auto-approval receipt.
 * A rejected gate can be deterministic (no model receipt), so only a via=llm
 * rejection must carry the model dispatch proof. */
async function verifyRejectedGate(gate: Row, dir: string, workDir: string) {
  const key = gate.gate;
  check(typeof key === "string" && Object.hasOwn(actions, key) && gate.approved === false
    && gate.degraded === false && ["failed", "blocked"].includes(String(gate.status))
    && (gate.via === "llm" || gate.via === "deterministic"), "GATE");
  const receipt = assertSystemAutoApprovalReceipt(gate.autoApproval, {
    policyId: policy.id, policyVersion: policy.version, gateKey: key,
    outcome: gate.status === "blocked" ? "blocked" : "repair",
  });
  const report = join(dir, key + ".md"), sha = digest(await read(report));
  check(receipt.action === actions[key] && receipt.artifactSha256 === sha
    && receipt.expectedFactHash === sha && receipt.factHash === sha
    && equal(receipt.evidenceRefs, [{ id: "gate:" + key, kind: "file", sha256: sha, ref: relative(workDir, report) }]),
    "GATE_BINDING");
  check(!receipt.checks.some(c => c.status === "failed" && (c.repairClass === "reconcile"
    || ["budget", "qualification", "permission", "fence", "fact_hash"].includes(String(c.category))))
    && (gate.dispatchEvidence === undefined || row(gate.dispatchEvidence).receiptUnverified === false), "RECONCILE_REQUIRED");
  check(Array.isArray(gate.evidence), "EVIDENCE");
  for (const item of (gate.evidence as unknown[]).map(row)) {
    check(item.scope === "complete-text" && typeof item.path === "string" && item.path.startsWith(dir + "/")
      && digest(await read(item.path)) === item.sha256, "EVIDENCE");
  }
  if (key !== "G6_PROMPT" && key !== "G7_FINAL") {
    if (gate.via === "llm") {
      check(Array.isArray(gate.receipts) && gate.receipts.length > 0
        && row(gate.dispatchEvidence).invocations === gate.receipts.length
        && row(gate.dispatchEvidence).receiptUnverified === false
        && gate.receipts.map(row).every(r => r.finishReason === "stop" && typeof r.responseId === "string" && r.responseId.trim()
          && [r.requestHash, r.responseHash].every(s => typeof s === "string" && /^[a-f0-9]{64}$/.test(s))), "DISPATCH");
    }
  }
  return receipt;
}

function acceptedPortraitGate(gate: Row): boolean {
  if (gate.approved !== true) return false;
  if (gate.status === "not_applicable") return gate.basis === "no-characters-or-products";
  if (gate.status !== "passed" || gate.degraded !== false) return false;
  const auto = gate.autoApproval && typeof gate.autoApproval === "object" && !Array.isArray(gate.autoApproval)
    ? gate.autoApproval as Row : undefined;
  return gate.via === "llm"
    || (auto?.outcome === "passed" && typeof auto.policyVersion === "string")
    || gate.via === "owner-acceptance"
    || (gate.via === "archive-reuse-acceptance" && gate.archiveReuse !== undefined);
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
  const outputBytes = await read(main + ".output.json");
  check(digest(outputBytes) === prior.output_sha256, "OUTPUT");
  const output = parse(outputBytes), evidence = row(output.productionEvidence);
  const gates = Array.isArray(evidence.gates) ? evidence.gates.map(row) : [];
  if (!(gates.length === 1 && gates[0]?.gate === "G2_THEME" && gates[0]?.approved === false)) {
    throw new Error("G2_RESUME_NOT_GATE");
  }
  check(output.narrativeGateContinuation === undefined, "RETRY_EXHAUSTED");
  verifyCalls(output);
  check(output.success === false && output.degraded !== true && output.receiptUnverified !== true
    && !output.promptsRef && !output.cliShotlistRef && !output.marketingFactsRef && !output.scenePolicyReportRef
    && !output.shotlistRef && output.promptContinuation === undefined && output.finalContinuation === undefined
    && output.insightContinuation === undefined && output.insightInterruption === undefined, "OUTCOME");
  check(evidence.schemaVersion === "workloom.preproduction-authority/v1"
    && evidence.issuer === "workloom.studio-worker" && evidence.pipelineKind === "narrative"
    && evidence.tenantId === scope.tenantId && evidence.workspaceId === scope.workspaceId
    && evidence.projectId === projectId && evidence.runId === runId && evidence.attempt === attempt, "SCOPE");
  const workDir = join(root, "workspaces", scope.workspaceId);
  const gateDir = join(workDir, "gates", projectId, "attempt-" + attempt);
  const receipt = await verifyRejectedGate(gates[0]!, gateDir, workDir);
  const decisionId = receipt.evidenceDigest;
  check(hash(decisionId), "DECISION");
  for (const suffix of ["meta", "prompts", "shotlist", "scene-policy-report"]) await absent(main + "." + suffix + ".json");
  const inputSha256 = digest(inputBytes);
  const failure = { errorClass: prior.error_class, errorMsg: prior.error_msg, decisionId, outputSha256: prior.output_sha256 };
  const continuationDir = join(gateDir, "narrative-gate-continuation", prior.output_sha256);
  if (expectedClaim) check((await read(join(continuationDir, "claim.json"))).equals(expectedClaim), "CLAIM_CHANGED");
  else await absent(continuationDir);
  return { store, stem, workDir, prior, request, gates, evidence, previousOutput: output, failure, continuationDir,
    inputSha256, stageInput: row(envelope.input) };
}
type Recovery = Awaited<ReturnType<typeof recover>>;

async function validateSuccess(output: Row, recovered: Recovery, identity: Identity) {
  verifyCalls(output);
  const { workDir, prior, failure } = recovered;
  const { projectId, runId, attempt } = identity;
  const gateDir = join(workDir, "gates", projectId, "attempt-" + attempt);
  check(equal(output.narrativeGateContinuation, lineage(runId, prior.id, attempt, failure)), "LINEAGE");
  const evidence = row(output.productionEvidence);
  const list = evidence.gates;
  check(Array.isArray(list) && list.length === 6, "GATES");
  const current = (list as unknown[]).map(row);
  check(order.every((key, i) => current[i]?.gate === key) && current[5]?.gate === "G5_PORTRAIT", "GATES");
  check(current[0]!.supersedesDecisionId === failure.decisionId, "SUPERSEDED");
  for (const gate of current.slice(0, 5)) await verifyGate(gate, gateDir, workDir);
  const g5 = current[5]!;
  check(acceptedPortraitGate(g5), "PORTRAITS");
  if (g5.via === "archive-reuse-acceptance") {
    verifyPortraitArchiveReuseAcceptance({ workDir, projectId, proof: g5.archiveReuse, evidence: g5.evidence });
  }
}

async function validateContinuationFailure(output: Row, recovered: Recovery, identity: Identity) {
  verifyCalls(output);
  const { workDir, prior, failure, continuationDir } = recovered;
  const { runId, attempt } = identity;
  check(equal(output.narrativeGateContinuation, lineage(runId, prior.id, attempt, failure)), "LINEAGE");
  const evidence = row(output.productionEvidence);
  const list = evidence.gates;
  check(Array.isArray(list) && list.length >= 1 && list.length <= order.length, "GATES");
  const current = (list as unknown[]).map(row);
  check(order.slice(0, current.length).every((key, i) => current[i]?.gate === key), "GATES");
  check(current[0]!.supersedesDecisionId === failure.decisionId, "SUPERSEDED");
  check(current.slice(0, -1).every(gate => gate.approved === true && gate.status === "passed" && gate.degraded === false), "GATES");
  const last = current[current.length - 1]!;
  check(last.approved === false && ["failed", "blocked"].includes(String(last.status)) && last.degraded === false, "GATES");
  if (current.length === 1) check(current[0]!.approved === false, "GATES");
  const gateDir = join(workDir, "gates", identity.projectId, "attempt-" + identity.attempt);
  for (const gate of current.slice(0, -1)) await verifyGate(gate, gateDir, workDir);
  await verifyRejectedGate(last, continuationDir, workDir);
}

function stageAdapter(identity: Identity, saved: Recovery): Runner {
  let active: StageContext | null = null, used = false;
  const { projectId, attempt, runId, operatorId } = identity;
  const { store, stem, continuationDir: dir, prior } = saved;
  const scope = { stageId: "preproduction", projectId, attempt, runId, operatorId, stageRunId: prior.id, continued: true };
  const local = (file: string, data: unknown) => publish(join(dir, file), json(data));
  const written = new Map<string, string>();
  const allowed = new Set(["prompts", "shotlist", "scene-policy-report"].map(k => stem + "." + k + ".json"));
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
      check(equal(current.prior, prior) && current.inputSha256 === saved.inputSha256
        && current.continuationDir === dir && equal(current.gates, saved.gates)
        && equal(current.previousOutput, saved.previousOutput) && equal(current.request, saved.request), "STALE");
      const proposed = typeof input === "function" ? input(ctx) : input;
      check(equal(parse(json(proposed)), current.stageInput), "INPUT_CHANGED");
      await mkdir(dirname(dir), { mode: 0o700, recursive: true });
      check(await realpath(dirname(dir)) === dirname(dir), "PATH");
      await syncDir(dirname(dirname(dir)));
      await mkdir(dir, { mode: 0o700 });
      try {
        await syncDir(dirname(dir));
        const claim = json({ ...scope, ...identity.scope, inputSha256: current.inputSha256,
          previousFailure: current.failure, resumeGate: "G2_THEME",
          claimedAt: new Date().toISOString() });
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
          if (!output.narrativeGateContinuation) return output;
        }
        const final = await recover(identity, prior.output_sha256, claim);
        check(equal(final.prior, prior) && final.inputSha256 === current.inputSha256
          && final.continuationDir === dir, "SOURCE_CHANGED");
        const commit = { ...identity, stageRunId: prior.id, expectedOutputSha256: prior.output_sha256, output };
        if (failed) {
          const { status, errorClass, errorMsg } = row(archived.outcome);
          check(status === "failed" && written.size === 0 && typeof errorClass === "string" && errorClass.trim()
            && errorClass !== "RECEIPT_UNVERIFIED" && typeof errorMsg === "string" && errorMsg.trim(), "OUTCOME");
          await validateContinuationFailure(output, final, identity);
          check((await read(join(dir, "claim.json"))).equals(claim)
            && (await read(join(dir, "result.json"))).equals(bytes)
            && (await read(join(dir, "failure.json"))).equals(bytes), "RESULT_CHANGED");
          await commitNarrativeGateContinuedStage(commit, { inputSha256: final.inputSha256,
            sourceDecisionId: final.failure.decisionId, failure: { errorClass: errorClass as string, errorMsg: errorMsg as string } });
          return output;
        }
        await validateSuccess(output, final, identity);
        check(written.has(stem + ".prompts.json") && written.has(stem + ".shotlist.json")
          && output.promptsSha256 === written.get(stem + ".prompts.json")
          && output.cliShotlistSha256 === written.get(stem + ".shotlist.json"), "HANDOFF");
        for (const [ref, sha256] of written) {
          const data = await read(join(dir, basename(ref)));
          check(digest(data) === sha256, "ARTIFACT_CHANGED");
          await publish(join(store.root, ref), data);
        }
        await commitContinuedStage(commit);
        return output;
      } catch (error) {
        try {
          await local("exception.json", { ...scope, failedAt: new Date().toISOString(), errorClass: classifyError(error),
            message: error instanceof Error ? error.message : String(error), artifacts: Object.fromEntries(written) });
        } catch (cause) { throw new AggregateError([error, cause], "G2_RESUME_FAILURE_ARCHIVE"); }
        throw error;
      } finally { active = null; }
    },
  };
}

/** Ownership of a successful lease transfers to the studio worker, including all asynchronous failure paths. */
export async function prepareNarrativeGateResume(scope: Scope, input: NarrativeGateResumeInput): Promise<NarrativeGateResumeContext> {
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
    const { request, gates, evidence, previousOutput, failure, continuationDir } = saved;
    return { kind: "narrative-gate", resumeGate: "G2_THEME", lease, projectId, runId, attempt,
      stageRunId: saved.prior.id, request, gates, passedGates: [], evidence, previousOutput, failure,
      continuationDir, runner: stageAdapter(identity, saved) };
  } catch (error) {
    try { await lease.release(); }
    catch (releaseError) { throw new AggregateError([error, releaseError], "G2_RESUME_RELEASE_FAILED"); }
    throw error;
  }
}
