/** Same-attempt G5 portrait continuation. Re-reads the already approved
 * portrait/scene copies, never dispatches generation or a G2–G7 review. */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual as equal } from "node:util";
import { VIDEO_SYSTEM_AUTO_APPROVAL_POLICY as policy } from "@hyperreality/video-pipeline";
import { assertSystemAutoApprovalReceipt, sha256Json } from "@workloom/pipeline-control";
import { ARCHIVE_SCHEMA_VERSION, ArchiveStore, classifyError,
  type StageContext, type StageRunner } from "@hyperreality/video-studio";
import { acquireProjectLease, archiveEnabled, archiveWorkDir, type ProjectLease } from "./archive-host.js";
import { verifiedResumeRequest, type PreproductionResumeRequest } from "./archive-resume.js";
import { commitContinuedStage, commitG5RejectedStage, readContinuationCandidate } from "./continue-stage-commit.js";
import { verifyGate } from "./g6-resume-runner.js";
import { acceptPortraitArchiveReuse, loadPortraitReuseManifest,
  verifyPortraitArchiveReuseAcceptance } from "./portrait-reuse-acceptance.js";
import { sceneManifest } from "./scene-binding.js";
import type { G7ResumeQuality } from "./g7-resume-runner.js";

type Row = Record<string, unknown>;
type Scope = { tenantId: string; workspaceId: string };
type Identity = Parameters<typeof readContinuationCandidate>[0];
type Runner = Pick<StageRunner, "run" | "currentContext">;

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../../..");
/** One explicit G5-only re-acceptance after the original attempt failed at G5. */
export const G5_RESUME_LIMIT = 1;
export const G5_RESUME_STATE_SCHEMA = "workloom.g5-portrait-resume-state/v1";

export type G5ResumeQuality = G7ResumeQuality;

export interface G5ResumeInput {
  projectId: string;
  expectedRunId: string;
  expectedAttempt: number;
  expectedOutputSha256?: string;
  operatorId: string;
}

export interface G5ResumeContext {
  kind: "g5-portrait";
  resumeGate: "G5_PORTRAIT";
  pipelineKind: "marketing" | "narrative";
  lease: ProjectLease;
  projectId: string;
  runId: string;
  attempt: number;
  stageRunId: string;
  request: PreproductionResumeRequest;
  gates: Row[];
  passedGates: Row[];
  g5: Row;
  evidence: Row;
  previousOutput: Row;
  shots: Row[];
  prompts?: Row[];
  stages: Row;
  confirmations?: Row;
  character?: Row;
  promptQuality?: G5ResumeQuality;
  marketing?: Row;
  failure: { errorClass: string | null; errorMsg: string | null; decisionId: string; outputSha256: string };
  continuationDir: string;
  resumeSerial: number;
  resumeLimit: number;
  runner: Runner;
}

const component = (s: unknown): s is string => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/u.test(s);
const hash = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/u.test(s);
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const json = (data: unknown) => Buffer.from(JSON.stringify(data, null, 2));
function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error("G5_RESUME_" + code);
}
function row(v: unknown): Row {
  check(v && typeof v === "object" && !Array.isArray(v), "OBJECT");
  return v as Row;
}
function rows(v: unknown): Row[] {
  check(Array.isArray(v) && v.length > 0, "LIST");
  return v.map(row);
}
function parse(bytes: Buffer): Row {
  return row(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)));
}
async function read(file: string): Promise<Buffer> {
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
  throw new Error("G5_RESUME_ALREADY_CLAIMED");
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

async function verifyG5Rejected(gate: Row, gateDir: string, workDir: string): Promise<string> {
  check(gate.gate === "G5_PORTRAIT" && gate.approved === false
    && ["failed", "blocked"].includes(String(gate.status)) && gate.degraded === false, "G5_REJECTION");
  if (gate.autoApproval !== undefined) {
    const receipt = assertSystemAutoApprovalReceipt(gate.autoApproval, {
      policyId: policy.id, policyVersion: policy.version, gateKey: "G5_PORTRAIT",
      outcome: gate.status === "blocked" ? "blocked" : "repair",
    });
    const refs = Array.isArray(receipt.evidenceRefs) ? receipt.evidenceRefs : [];
    check(refs.length === 1 && refs[0]?.kind === "file" && typeof refs[0]?.ref === "string", "G5_BINDING");
    const report = resolve(workDir, refs[0]!.ref as string);
    check(report.startsWith(gateDir + "/") && basename(report) === "G5_PORTRAIT.md", "G5_BINDING");
    const reportHash = digest(await read(report));
    check(receipt.action === "portrait.confirm" && receipt.artifactSha256 === reportHash
      && receipt.expectedFactHash === reportHash && receipt.factHash === reportHash
      && equal(receipt.evidenceRefs, [{ id: "gate:G5_PORTRAIT", kind: "file", sha256: reportHash,
        ref: relative(workDir, report) }]), "G5_BINDING");
    check(gate.dispatchEvidence === undefined || row(gate.dispatchEvidence).receiptUnverified === false, "G5_RECONCILE");
    if (Array.isArray(gate.evidence)) for (const item of gate.evidence.map(row)) {
      check(item.scope === "complete-text" && typeof item.path === "string" && item.path.startsWith(gateDir + "/")
        && digest(await read(item.path)) === item.sha256, "G5_EVIDENCE");
    }
    check(typeof receipt.evidenceDigest === "string" && hash(receipt.evidenceDigest), "G5_DECISION");
    return receipt.evidenceDigest;
  }
  // The archive-reuse acceptance branch returns this narrow shape without an
  // auto-approval receipt. It is a real G5 rejection, not a generic failure.
  check(gate.via === "archive-reuse-acceptance" && gate.status === "failed" && gate.degraded === false
    && gate.model === null && Array.isArray(gate.evidence) && gate.evidence.length === 0
    && gate.archiveReuse === undefined && typeof gate.reason === "string"
    && gate.reason.startsWith("portrait-reuse-evidence-failed："), "G5_REJECTION");
  return sha256Json(gate);
}

async function verifyG5Passed(gate: Row, gateDir: string, workDir: string, projectId: string, decisionId: string) {
  check(gate.gate === "G5_PORTRAIT" && gate.approved === true && gate.status === "passed"
    && gate.degraded === false && gate.supersedesDecisionId === decisionId, "G5");
  if (gate.via === "archive-reuse-acceptance") {
    verifyPortraitArchiveReuseAcceptance({ workDir, projectId, proof: gate.archiveReuse, evidence: gate.evidence });
    return;
  }
  if (gate.autoApproval !== undefined) {
    const receipt = assertSystemAutoApprovalReceipt(gate.autoApproval, {
      policyId: policy.id, policyVersion: policy.version, gateKey: "G5_PORTRAIT", outcome: "passed",
    });
    const refs = Array.isArray(receipt.evidenceRefs) ? receipt.evidenceRefs : [];
    check(refs.length === 1 && refs[0]?.kind === "file" && typeof refs[0]?.ref === "string", "G5_BINDING");
    const report = resolve(workDir, refs[0]!.ref as string);
    check(report.startsWith(gateDir + "/") && basename(report) === "G5_PORTRAIT.md", "G5_BINDING");
    const reportHash = digest(await read(report));
    check(receipt.action === "portrait.confirm" && receipt.artifactSha256 === reportHash
      && receipt.expectedFactHash === reportHash && receipt.factHash === reportHash
      && equal(receipt.evidenceRefs, [{ id: "gate:G5_PORTRAIT", kind: "file", sha256: reportHash,
        ref: relative(workDir, report) }]), "G5_BINDING");
  } else {
    check(gate.via === "llm" || gate.via === "deterministic" || gate.via === "owner-acceptance", "G5");
  }
  check(Array.isArray(gate.evidence), "G5_EVIDENCE");
  for (const item of gate.evidence.map(row)) {
    check(typeof item.path === "string" && typeof item.sha256 === "string"
      && digest(await read(item.path)) === item.sha256, "G5_EVIDENCE");
  }
}

function g5ReviewDirectory(gateDir: string, sourceOutputSha256: string) {
  check(hash(sourceOutputSha256), "SOURCE");
  return join(gateDir, "g5-continuation", sourceOutputSha256);
}

async function recover(identity: Identity, expectedOutputSha256?: string) {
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
  const kind = archive?.pipelineKind;
  check(archive && archive.schemaVersion === ARCHIVE_SCHEMA_VERSION
    && (kind === "narrative" || kind === "marketing") && archive.projectIdentity?.kind === kind
    && archive.projectIdentity.createdAt === createdAt
    && archive.ledger.preproduction?.status === "failed" && archive.ledger.preproduction.attempt === attempt, "ARCHIVE");
  const inputBytes = await read(main + ".input.json"), envelope = parse(inputBytes);
  const request = verifiedResumeRequest(envelope, { scope: { ...scope, projectId, runId },
    isMarketing: kind === "marketing", createdAt, attempt });
  check(request, "SNAPSHOT");
  const workDir = join(root, "workspaces", scope.workspaceId);
  const gateDir = join(workDir, "gates", projectId, "attempt-" + attempt);
  for (const suffix of ["meta", "prompts", "shotlist", "scene-policy-report"]) await absent(main + "." + suffix + ".json");
  if (kind === "marketing") await absent(main + ".marketing-facts.json");
  const bytes = await read(main + ".output.json");
  check(digest(bytes) === prior.output_sha256, "OUTPUT");
  check(prior.error_class !== "RECEIPT_UNVERIFIED", "RECEIPT");
  const output = parse(bytes), evidence = row(output.productionEvidence);
  check(output.success === false && output.degraded !== true && output.receiptUnverified !== true
    && !output.promptsRef && !output.cliShotlistRef && !output.marketingFactsRef
    && !output.scenePolicyReportRef && !output.shotlistRef && !output.insightInterruption, "OUTCOME");
  check(evidence.schemaVersion === "workloom.preproduction-authority/v1" && evidence.issuer === "workloom.studio-worker"
    && evidence.pipelineKind === kind && evidence.tenantId === scope.tenantId
    && evidence.workspaceId === scope.workspaceId && evidence.projectId === projectId
    && evidence.runId === runId && evidence.attempt === attempt, "SCOPE");
  const gates = rows(evidence.gates);
  const last = gates[gates.length - 1];
  check(last?.gate === "G5_PORTRAIT" && last.approved === false, "NOT_GATE");
  check(output.g5Continuation === undefined, "RETRY_EXHAUSTED");
  const order = kind === "marketing"
    ? ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL", "G5_PORTRAIT"]
    : ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL", "G5_PORTRAIT"];
  check(gates.length === order.length && gates.every((gate, index) => gate.gate === order[index]), "GATES");
  const passed = gates.slice(0, -1);
  check(passed.every(gate => gate.approved === true && gate.status === "passed" && gate.degraded === false), "PREDECESSORS");
  for (const gate of passed) await verifyGate(gate, gateDir, workDir);
  const decisionId = await verifyG5Rejected(last!, gateDir, workDir);

  check(output.g5ResumeState !== undefined && output.g5ResumeState !== null, "STATE");
  const state = row(output.g5ResumeState);
  check(output.g5ResumeStateSha256 === sha256Json(state), "STATE");
  check(state.schemaVersion === G5_RESUME_STATE_SCHEMA && state.projectId === projectId
    && state.runId === runId && state.attempt === attempt && state.gate === "G5_PORTRAIT"
    && state.gateProofSha256 === sha256Json(last), "STATE");
  const autoArtifact = jsonRecordChunk(last!.autoApproval)?.artifactSha256;
  if (autoArtifact !== undefined) check(state.gateArtifactSha256 === autoArtifact, "STATE");
  else check(state.gateArtifactSha256 === undefined, "STATE");
  const shots = rows(state.shots);
  const prompts = state.prompts === undefined ? undefined : rows(state.prompts);
  if (prompts) check(prompts.length === shots.length, "STATE");
  const stages = row(state.stages);
  const confirmations = state.confirmations === undefined ? undefined : row(state.confirmations);
  const character = state.character === undefined ? undefined : row(state.character);
  const promptQuality = state.promptQuality === undefined ? undefined : state.promptQuality as G5ResumeQuality;
  if (promptQuality !== undefined) {
    check(promptQuality && Array.isArray(promptQuality.shotContracts)
      && promptQuality.shotContracts.length === shots.length, "STATE");
  }
  let marketing: Row | undefined;
  if (kind === "marketing") {
    marketing = row(state.marketing);
    check(marketing.prefix === `stages/preproduction/attempt-${attempt}.marketing`
      && marketing.root === store.root, "STATE");
    check(marketing.storeRoot === join(store.root, String(marketing.prefix) + "-dossier"), "STATE");
    const g1 = passed.find(gate => gate.gate === "G1_DOSSIER")!;
    const g1Receipt = assertSystemAutoApprovalReceipt(g1.autoApproval, {
      policyId: policy.id, policyVersion: policy.version, gateKey: "G1_DOSSIER", outcome: "passed",
    });
    const g1Ref = Array.isArray(g1Receipt.evidenceRefs) ? g1Receipt.evidenceRefs[0] : undefined;
    check(g1Ref && typeof g1Ref.ref === "string", "STATE");
    const g1Path = resolve(workDir, g1Ref.ref as string);
    check(g1Path.startsWith(gateDir + "/") && basename(g1Path) === "G1_DOSSIER.md", "STATE");
    check(digest(Buffer.from(String(marketing.g1Content), "utf8")) === digest(await read(g1Path)), "STATE");
    const mscope = row(row(marketing.bundle).scope);
    check(mscope.tenantId === scope.tenantId && mscope.workspaceId === scope.workspaceId
      && mscope.projectId === projectId && mscope.runId === runId && mscope.attempt === attempt, "STATE");
  }
  // The same scene pin is part of the accepted G6/G7 proof; do not trust a
  // path/sha merely because it was supplied in the environment. Verify the
  // actual current scene bytes before the G5 retry can acquire anything.
  const scene = sceneManifest(process.env);
  if (scene) {
    try {
      check(digest(await read(scene.path)) === scene.sha256, "SCENE_UNVERIFIED");
    } catch { throw new Error("G5_RESUME_SCENE_UNVERIFIED"); }
    const pinned = [...gates].reverse().find(gate => typeof gate.sceneArchiveSha256 === "string");
    if (pinned?.sceneArchiveSha256 !== scene.sha256) throw new Error("G5_RESUME_SCENE_UNVERIFIED");
  }
  // Re-read the current manifest and project copy bytes. The accepted G5
  // retry must be about the same manifest and the same copied image bytes,
  // never a newly generated or swapped portrait.
  const portraitManifest = process.env.HR_PORTRAIT_REUSE_MANIFEST?.trim();
  if (portraitManifest) {
    try {
      const raw = portraitManifest;
      const file = raw.startsWith("/") ? raw : resolve(REPO_ROOT, raw);
      const expected = process.env.HR_REAL_PORTRAIT_MANIFEST_SHA256?.trim();
      const configured = loadPortraitReuseManifest(file, expected || undefined);
      acceptPortraitArchiveReuse({ workDir, projectId, stage: stages.portraitStudio,
        manifest: { path: configured.manifestPath, sha256: configured.manifestSha256 } });
    } catch { throw new Error("G5_RESUME_PORTRAIT_UNVERIFIED"); }
  }
  const continuationDir = g5ReviewDirectory(gateDir, prior.output_sha256);
  await absent(continuationDir);
  const failure = { errorClass: prior.error_class, errorMsg: prior.error_msg,
    decisionId, outputSha256: prior.output_sha256 };
  return { store, stem, workDir, gateDir, prior, request, output, evidence, gates, passed, g5: last!,
    projectId, runId, attempt, stageRunId: prior.id, decisionId, shots, prompts, stages, confirmations,
    character, promptQuality, marketing, failure, continuationDir, inputSha256: digest(inputBytes), kind };
}
type Recovery = Awaited<ReturnType<typeof recover>>;

function jsonRecordChunk(v: unknown): Row | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? v as Row : undefined;
}

async function validateSuccess(output: Row, saved: Recovery) {
  check(output.success === true && output.degraded !== true && output.receiptUnverified !== true, "OUTCOME");
  const evidence = row(output.productionEvidence);
  check(evidence.schemaVersion === saved.evidence.schemaVersion && evidence.issuer === saved.evidence.issuer
    && evidence.pipelineKind === saved.evidence.pipelineKind && evidence.tenantId === saved.evidence.tenantId
    && evidence.workspaceId === saved.evidence.workspaceId && evidence.projectId === saved.evidence.projectId
    && evidence.runId === saved.evidence.runId && evidence.attempt === saved.evidence.attempt, "SCOPE");
  const gates = rows(evidence.gates);
  check(gates.length === saved.gates.length, "GATES");
  for (let i = 0; i < saved.passed.length; i++) check(equal(gates[i], saved.passed[i]), "PREDECESSOR_CHANGED");
  const g5 = gates[gates.length - 1]!;
  const notApplicable = g5.status === "not_applicable" && g5.basis === "no-characters-or-products";
  check(g5.gate === "G5_PORTRAIT" && g5.approved === true && g5.degraded === false
    && (g5.status === "passed" || notApplicable) && g5.supersedesDecisionId === saved.decisionId, "G5");
  if (notApplicable) check(Array.isArray(g5.evidence) && g5.evidence.length === 0, "G5");
  else await verifyG5Passed(g5, saved.continuationDir, saved.workDir, saved.projectId, saved.decisionId);
  check(equal(output.g5Continuation, { gate: "G5_PORTRAIT", runId: saved.runId, stageRunId: saved.prior.id,
    attempt: saved.attempt, sourceOutputSha256: saved.failure.outputSha256, sourceDecisionId: saved.decisionId,
    serial: 1, limit: G5_RESUME_LIMIT }), "LINEAGE");
  check(!output.promptContinuation && !output.finalContinuation && !output.narrativeGateContinuation
    && !output.insightContinuation, "LINEAGE");
}

function validateFailure(output: Row, saved: Recovery) {
  check(output.success === false && output.degraded !== true && output.receiptUnverified !== true
    && !output.promptsRef && !output.cliShotlistRef && !output.marketingFactsRef
    && !output.scenePolicyReportRef && !output.shotlistRef, "OUTCOME");
  const evidence = row(output.productionEvidence), gates = rows(evidence.gates);
  check(gates.length === saved.gates.length, "GATES");
  for (let i = 0; i < saved.passed.length; i++) check(equal(gates[i], saved.passed[i]), "PREDECESSOR_CHANGED");
  const g5 = gates[gates.length - 1]!;
  check(g5.gate === "G5_PORTRAIT" && g5.approved === false && g5.degraded === false
    && ["failed", "blocked"].includes(String(g5.status)) && g5.supersedesDecisionId === saved.decisionId, "G5");
  check(equal(output.g5Continuation, { gate: "G5_PORTRAIT", runId: saved.runId, stageRunId: saved.prior.id,
    attempt: saved.attempt, sourceOutputSha256: saved.failure.outputSha256, sourceDecisionId: saved.decisionId,
    serial: 1, limit: G5_RESUME_LIMIT }), "LINEAGE");
}

function stageAdapter(identity: Identity, saved: Recovery): Runner {
  let active: StageContext | null = null, used = false;
  const { projectId, attempt, runId } = identity;
  const { store, stem, continuationDir: dir, prior } = saved;
  const scope = { stageId: "preproduction", projectId, attempt, runId, operatorId: identity.operatorId,
    stageRunId: prior.id, continued: true };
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
      check(current.prior.id === prior.id && current.inputSha256 === saved.inputSha256 && current.continuationDir === dir
        && equal(current.gates, saved.gates) && equal(current.shots, saved.shots), "STALE");
      await mkdir(dirname(dir), { mode: 0o700, recursive: true });
      check(await realpath(dirname(dir)) === dirname(dir), "PATH");
      await syncDir(dirname(dirname(dir)));
      await mkdir(dir, { mode: 0o700 });
      try {
        await syncDir(dirname(dir));
        const claim = json({ ...scope, ...identity.scope, inputSha256: current.inputSha256,
          previousFailure: current.failure, resumeGate: "G5_PORTRAIT", resumeSerial: 1,
          claimedAt: new Date().toISOString() });
        await publish(join(dir, "claim.json"), claim);
        active = ctx;
        const proposed = typeof input === "function" ? input(ctx) : input;
        const result = await fn(ctx);
        active = null;
        const bytes = json(result);
        await publish(join(dir, "result.json"), bytes);
        const archived = parse(bytes), output = row(archived.output);
        const failed = output.success !== true || (archived.outcome && row(archived.outcome).status !== "done");
        if (failed) {
          await publish(join(dir, "failure.json"), bytes);
          await store.appendJsonl("events.jsonl", { ...scope, kind: "stage.continuation_failed",
            status: result.outcome?.status ?? "failed" });
          check(output.success === false, "OUTCOME");
          if (!output.g5Continuation) return output;
          validateFailure(output, saved);
          const { status, errorClass, errorMsg } = row(archived.outcome);
          check(status === "failed" && written.size === 0 && typeof errorClass === "string" && errorClass.trim()
            && errorClass !== "RECEIPT_UNVERIFIED" && typeof errorMsg === "string" && errorMsg.trim(), "OUTCOME");
          await commitG5RejectedStage({
            scope: { tenantId: identity.scope.tenantId, workspaceId: identity.scope.workspaceId },
            projectId, runId, attempt, stageRunId: prior.id, operatorId: identity.operatorId,
            expectedOutputSha256: prior.output_sha256, lease: identity.lease, output,
          }, { inputSha256: current.inputSha256, sourceDecisionId: saved.decisionId,
            failure: { errorClass, errorMsg } });
          return output;
        }
        validateSuccess(output, saved);
        check(written.has(stem + ".prompts.json") && written.has(stem + ".shotlist.json")
          && output.promptsSha256 === written.get(stem + ".prompts.json")
          && output.cliShotlistSha256 === written.get(stem + ".shotlist.json"), "HANDOFF");
        for (const [ref, sha256] of written) {
          const data = await read(join(dir, basename(ref)));
          check(digest(data) === sha256, "ARTIFACT_CHANGED");
          await publish(join(store.root, ref), data);
        }
        await commitContinuedStage({
          scope: { tenantId: identity.scope.tenantId, workspaceId: identity.scope.workspaceId },
          projectId, runId, attempt, stageRunId: prior.id, operatorId: identity.operatorId,
          expectedOutputSha256: prior.output_sha256, lease: identity.lease, output,
        });
        return output;
      } catch (error) {
        try {
          await publish(join(dir, "exception.json"), json({ ...scope, failedAt: new Date().toISOString(),
            errorClass: classifyError(error), message: error instanceof Error ? error.message : String(error),
            artifacts: Object.fromEntries(written) }));
        } catch (cause) { throw new AggregateError([error, cause], "G5_RESUME_FAILURE_ARCHIVE"); }
        throw error;
      } finally { active = null; }
    },
  };
}

/** Ownership of a successful lease transfers to the studio worker. */
export async function prepareG5Resume(scope: Scope, input: G5ResumeInput): Promise<G5ResumeContext> {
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
    return { kind: "g5-portrait", resumeGate: "G5_PORTRAIT", pipelineKind: saved.kind,
      lease, projectId, runId, attempt, stageRunId: saved.prior.id, request: saved.request,
      gates: saved.gates, passedGates: saved.passed, g5: saved.g5, evidence: saved.evidence,
      previousOutput: saved.output, shots: saved.shots, ...(saved.prompts ? { prompts: saved.prompts } : {}),
      stages: saved.stages, ...(saved.confirmations ? { confirmations: saved.confirmations } : {}),
      ...(saved.character ? { character: saved.character } : {}),
      ...(saved.promptQuality !== undefined ? { promptQuality: saved.promptQuality } : {}),
      ...(saved.marketing ? { marketing: saved.marketing } : {}),
      failure: saved.failure, continuationDir: saved.continuationDir,
      resumeSerial: 1, resumeLimit: G5_RESUME_LIMIT, runner: stageAdapter(identity, saved) };
  } catch (error) {
    try { await lease.release(); }
    catch (releaseError) { throw new AggregateError([error, releaseError], "G5_RESUME_RELEASE_FAILED"); }
    throw error;
  }
}
export const isG5ResumeContext = (value: unknown): value is G5ResumeContext =>
  Boolean(value && (value as G5ResumeContext).kind === "g5-portrait"
    && (value as G5ResumeContext).resumeGate === "G5_PORTRAIT");
