/** Same-attempt G7 continuation. Reuses the passed G6 decision and its reviewed cards; never calls G6. */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { VIDEO_SYSTEM_AUTO_APPROVAL_POLICY as policy } from "@hyperreality/video-pipeline";
import { assertSystemAutoApprovalReceipt } from "@workloom/pipeline-control";
import { ARCHIVE_SCHEMA_VERSION, ArchiveStore, classifyError, validatePromptContract,
  type PromptContract, type StageContext, type StageRunner } from "@hyperreality/video-studio";
import { sha256Json } from "@workloom/pipeline-control";
import { acquireProjectLease, archiveEnabled, archiveWorkDir, type ProjectLease } from "./archive-host.js";
import { verifiedResumeRequest, type PreproductionResumeRequest } from "./archive-resume.js";
import { commitContinuedStage, commitG7RejectedStage, readContinuationCandidate } from "./continue-stage-commit.js";
import { readCurrentPortraitArchiveCopies, verifyPortraitArchiveReuseAcceptance } from "./portrait-reuse-acceptance.js";
import { readG6ReviewedCheckpoint, type G6ReviewedCheckpointReceipt } from "./g6-checkpoint.js";
import { verifyCalls, verifyGate } from "./g6-resume-runner.js";
import { legacyPromptOrder } from "./g6-contract-order.js";
import { promptContractSummary, type PromptQualityResult } from "./prompt-quality-gate.js";

type Row = Record<string, unknown>;
type Scope = { tenantId: string; workspaceId: string };
type Identity = Parameters<typeof readContinuationCandidate>[0];
type Runner = Pick<StageRunner, "run" | "currentContext">;

/** One automatic G7 re-review after the first rejection. Recorded, never reset by a caller. */
export const NARRATIVE_G7_RESUME_LIMIT = 1;

export interface G7ResumeInput {
  projectId: string;
  expectedRunId: string;
  expectedAttempt: number;
  expectedOutputSha256?: string;
  operatorId: string;
}

export type G7ResumeQuality = Pick<PromptQualityResult, "schemaVersion" | "mode" | "status"
  | "g6Eligible" | "renderEligible" | "approvedProductionPlanSha256"> & {
  decision: Pick<PromptQualityResult["decision"], "id">;
  shotContracts: Array<Pick<PromptQualityResult["shotContracts"][number], "contract" | "source">>;
};

export interface G7ResumeContext {
  resumeGate: "G7_FINAL";
  lease: ProjectLease;
  projectId: string;
  runId: string;
  attempt: number;
  stageRunId: string;
  request: PreproductionResumeRequest;
  shots: Row[];
  gates: Row[];
  g6: Row;
  g7: Row;
  evidence: Row;
  previousOutput: Row;
  promptQuality: G7ResumeQuality;
  portraitCount: number;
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
  if (!ok) throw new Error("G7_RESUME_" + code);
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
  throw new Error("G7_RESUME_ALREADY_CLAIMED");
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

function g7ReviewDirectory(gateDir: string, sourceOutputSha256: string) {
  check(hash(sourceOutputSha256), "SOURCE");
  return join(gateDir, "g7-continuation", sourceOutputSha256);
}

type Binding = Scope & {
  projectId: string; runId: string; attempt: number; operatorId: string;
  workDir: string; gateDir: string; stageRunId: string; inputSha256: string;
  manifest: { path: string; sha256: string };
};

interface G7Point {
  output: Row; outputSha256: string; gates: Row[]; g6: Row; g7: Row;
  shots: Row[]; quality: G7ResumeQuality; decisionId: string; serial: number;
  errorClass?: unknown; errorMsg?: unknown;
}

async function pinned(path: unknown, expected: unknown, root: string) {
  check(typeof path === "string" && path.startsWith(root + "/") && hash(expected), "EVIDENCE_PATH");
  const bytes = await read(path);
  check(digest(bytes) === expected, "EVIDENCE_SHA256");
  return bytes;
}

/** Locate a gate report only in the server-owned decision directories for this attempt. */
async function gateDirectory(gate: Row, binding: Binding, name: "G6_PROMPT" | "G7_FINAL") {
  const auto = row(gate.autoApproval);
  const refs = Array.isArray(auto.evidenceRefs) ? auto.evidenceRefs.map(row) : [];
  check(refs.length === 1 && refs[0]?.kind === "file" && typeof refs[0]?.ref === "string", "REPORT");
  const report = resolve(binding.workDir, String(refs[0]!.ref));
  check(basename(report) === name + ".md" && relative(binding.workDir, report) === refs[0]!.ref, "REPORT");
  const dir = dirname(report);
  const rel = relative(binding.gateDir, dir);
  const parts = rel.split(/[\\/]/u);
  const allowed = rel === "" || rel === "g6-continuation"
    || parts.length === 3 && parts[0] === "g6-continuation" && parts[1] === "reviews" && hash(parts[2])
    || parts.length === 2 && parts[0] === "g7-continuation" && hash(parts[1])
    || parts.length === 2 && parts[0] === "narrative-gate-continuation" && hash(parts[1]);
  check(allowed && await realpath(dir) === dir, "REPORT_DIR");
  return dir;
}

async function reviewedCards(g6: Row, binding: Binding, gateDir: string) {
  const quality = row(g6.promptQuality), proof = row(quality.evidence), hashes = row(proof.sha256);
  check(g6.gate === "G6_PROMPT" && g6.approved === true && g6.status === "passed"
    && g6.via === "llm" && g6.degraded === false && component(g6.decisionId), "G6_STATE");
  check(quality.mode === "enforce" && quality.status === "passed" && quality.g6Eligible === true
    && quality.renderEligible === false && quality.decisionId === g6.decisionId, "G6_QUALITY");
  check(proof.schemaVersion === quality.schemaVersion && proof.mode === quality.mode
    && proof.status === quality.status, "G6_QUALITY");
  const entries = rows(proof.contracts);
  const ordered = proof.orderedShotIds === undefined ? legacyPromptOrder(g6) : proof.orderedShotIds;
  check(Array.isArray(ordered) && ordered.length === entries.length
    && ordered.every((id, i) => id === entries[i]!.shotId), "G6_ORDER");
  const contracts: PromptContract[] = [];
  for (const entry of entries) {
    check(typeof entry.shotId === "string" && entry.shotId && typeof entry.sha256 === "string", "G6_CONTRACT");
    const bytes = await pinned(entry.path, entry.sha256, join(gateDir, "prompt-quality"));
    const contract = row(entry.contract) as unknown as PromptContract;
    check(equal(parse(bytes), contract) && validatePromptContract(contract).valid
      && contract.shotId === entry.shotId, "G6_CONTRACT");
    contracts.push(contract);
  }
  check(equal(promptContractSummary(contracts), g6.promptContract)
    && (g6.evidence as Row[]).some(item => item.scope === "complete-text"
      && item.path === proof.decisionPath && item.sha256 === hashes.decision), "G6_CONTRACT_SUMMARY");
  const decision = parse(await pinned(proof.decisionPath, hashes.decision, gateDir));
  check(decision.id === g6.decisionId && decision.status === "passed" && decision.gateId === "G6_PROMPT"
    && decision.runId === binding.runId && decision.stageRunId === binding.runId + ":g6"
    && decision.artifactManifestHash === sha256Json(g6.promptContract), "G6_DECISION");
  await pinned(proof.semanticReportPath, hashes.semanticReport, gateDir);
  check(hashes.contracts === sha256Json(entries.map(entry => ({ shotId: entry.shotId, sha256: entry.sha256 })))
    && hashes.order === sha256Json(ordered), "G6_EVIDENCE");

  const reviewedReceipt = row(g6.promptReviewedCheckpoint) as unknown as G6ReviewedCheckpointReceipt;
  const approval = row(g6.autoApproval);
  const reviewed = readG6ReviewedCheckpoint({
    tenantId: binding.tenantId, workspaceId: binding.workspaceId, projectId: binding.projectId,
    runId: binding.runId, attempt: binding.attempt, workDir: binding.workDir, manifest: binding.manifest,
    inputSha256: binding.inputSha256, checkpoint: reviewedReceipt,
    g6DecisionId: g6.decisionId as string, promptContractSha256: sha256Json(g6.promptContract),
    autoApprovalEvidenceDigest: approval.evidenceDigest as string, g6ReportSha256: approval.artifactSha256 as string,
  });
  check(reviewed.shots.length === contracts.length && equal(reviewed.shots.map(shot => shot.shotId), ordered),
    "G6_REVIEWED");
  for (const [i, shot] of reviewed.shots.entries()) {
    const contract = contracts[i]!;
    check(shot.shotId === contract.shotId && typeof shot.prompt === "string" && shot.prompt.trim()
      && shot.prompt === contract.prompt && shot.degraded !== true && shot.status !== "degraded"
      && shot._degraded !== true, "G6_REVIEWED_SHOT");
    const fields = row(shot.fields);
    check(contract.bindings.every(binding => Object.hasOwn(fields, binding.field) && fields[binding.field] !== undefined
      && sha256Json(fields[binding.field]) === binding.valueSha256), "G6_REVIEWED_FIELDS");
    if (typeof contract.request?.parameters?.duration_sec === "number") {
      check(shot.duration === contract.request.parameters.duration_sec, "G6_REVIEWED_DURATION");
    }
  }

  const shotContracts = reviewed.shots.map((source, i) => ({ contract: contracts[i]!, source }));
  const reviewedQuality: G7ResumeQuality = {
    schemaVersion: quality.schemaVersion as G7ResumeQuality["schemaVersion"],
    mode: "enforce", status: "passed", g6Eligible: true, renderEligible: false,
    decision: { id: g6.decisionId as string }, shotContracts,
  };
  return { shots: reviewed.shots, quality: reviewedQuality };
}

async function verifyG7Gate(g7: Row, g6: Row, binding: Binding, rejected: boolean) {
  const dir = await gateDirectory(g7, binding, "G7_FINAL");
  await verifyGate(g7, dir, binding.workDir, rejected);
  check(g7.gate === "G7_FINAL" && g7.approved === !rejected && g7.degraded === false
    && (rejected ? ["failed", "blocked"].includes(String(g7.status)) : g7.status === "passed")
    && g7.via === "deterministic", "G7_STATE");
  check(equal(g7.promptContract, g6.promptContract), "G7_CONTRACT");
  const eligibility = row(g7.renderEligibility);
  const path = join(dir, "render-eligibility.json");
  check(eligibility.schemaVersion === "workloom.video-render-eligibility/v2"
    && eligibility.path === path && hash(eligibility.sha256) && eligibility.eligible === !rejected, "G7_ELIGIBILITY");
  const report = parse(await pinned(path, eligibility.sha256, dir));
  check((g7.evidence as Row[]).some(item => item.path === path && item.sha256 === eligibility.sha256
    && item.scope === "complete-text") && report.schemaVersion === "workloom.video-render-eligibility/v2"
    && report.projectId === binding.projectId && report.runId === binding.runId
    && report.attempt === binding.attempt && report.g6DecisionId === g6.decisionId
    && equal(report.promptContracts, g6.promptContract) && report.current === report.eligible
    && report.eligible === eligibility.eligible, "G7_ELIGIBILITY");
  return dir;
}

async function verifyFinalReview(binding: Binding, bytes: Buffer, outputSha256: string,
  previous?: G7Point): Promise<G7Point> {
  const output = parse(bytes), evidence = row(output.productionEvidence);
  check(output.success === false && output.degraded !== true && output.receiptUnverified !== true
    && !output.promptsRef && !output.cliShotlistRef && !output.marketingFactsRef
    && !output.scenePolicyReportRef && !output.shotlistRef && !output.insightInterruption, "OUTCOME");
  check(evidence.schemaVersion === "workloom.preproduction-authority/v1"
    && evidence.issuer === "workloom.studio-worker" && evidence.pipelineKind === "narrative"
    && evidence.tenantId === binding.tenantId && evidence.workspaceId === binding.workspaceId
    && evidence.projectId === binding.projectId && evidence.runId === binding.runId
    && evidence.attempt === binding.attempt, "SCOPE");
  verifyCalls(output);
  const gates = rows(evidence.gates);
  check(gates.length === 5 && equal(gates.map(gate => gate.gate),
    ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"]), "GATES");
  for (const gate of gates.slice(0, 3)) {
    check(gate.approved === true && gate.status === "passed" && gate.degraded === false, "PREDECESSOR");
    await verifyGate(gate, binding.gateDir, binding.workDir);
  }
  const g6 = gates[3]!, g7 = gates[4]!;
  check(g6.approved === true && g6.status === "passed" && g6.via === "llm" && g6.degraded === false, "G6_STATE");
  const g6Dir = await gateDirectory(g6, binding, "G6_PROMPT");
  await verifyGate(g6, g6Dir, binding.workDir);
  const reviewed = await reviewedCards(g6, binding, g6Dir);
  await verifyG7Gate(g7, g6, binding, true);
  const approval = assertSystemAutoApprovalReceipt(g7.autoApproval, {
    policyId: policy.id, policyVersion: policy.version, gateKey: "G7_FINAL",
    outcome: g7.status === "blocked" ? "blocked" : "repair",
  });
  const serial = previous ? previous.serial + 1 : 0;
  check(serial <= NARRATIVE_G7_RESUME_LIMIT, "RETRY_EXHAUSTED");
  if (previous) {
    check(equal(gates.slice(0, 4), previous.gates.slice(0, 4)), "PREDECESSOR_CHANGED");
    check(equal(output.finalContinuation, {
      gate: "G7_FINAL", runId: binding.runId, stageRunId: binding.stageRunId, attempt: binding.attempt,
      sourceOutputSha256: previous.outputSha256, sourceDecisionId: previous.decisionId,
      serial, limit: NARRATIVE_G7_RESUME_LIMIT,
    }), "LINEAGE");
    check(g7.finalReviewResume === undefined || equal(g7.finalReviewResume, {
      serial, limit: NARRATIVE_G7_RESUME_LIMIT,
      sourceOutputSha256: previous.outputSha256, sourceDecisionId: previous.decisionId,
    }), "RESUME_COUNT");
  } else check(output.finalContinuation === undefined, "LINEAGE");
  return { output, outputSha256, gates, g6, g7, shots: reviewed.shots, quality: reviewed.quality,
    decisionId: approval.evidenceDigest, serial };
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
  const request = verifiedResumeRequest(envelope, { scope: { ...scope, projectId, runId }, isMarketing: false, createdAt, attempt });
  check(request, "SNAPSHOT");
  const workDir = join(root, "workspaces", scope.workspaceId);
  const gateDir = join(workDir, "gates", projectId, "attempt-" + attempt);
  for (const suffix of ["meta", "prompts", "shotlist", "scene-policy-report"]) await absent(main + "." + suffix + ".json");
  const path = process.env.HR_PORTRAIT_REUSE_MANIFEST?.trim();
  const sha256 = process.env.HR_REAL_PORTRAIT_MANIFEST_SHA256?.trim();
  check(path && sha256 && /^[a-f0-9]{64}$/.test(sha256)
    && row(row(request.metadata.brief).constraints).portraitReuseSha256 === sha256, "PORTRAIT_MANIFEST");
  const manifest = { path, sha256 };
  const inputSha256 = digest(inputBytes);
  const binding: Binding = { ...scope, projectId, runId, attempt, operatorId: identity.operatorId,
    workDir, gateDir, stageRunId: prior.id, inputSha256, manifest };
  const copies = readCurrentPortraitArchiveCopies({ workDir, projectId, manifest });

  const chain: Array<{ bytes: Buffer; sha256: string; errorClass: unknown; errorMsg: unknown }> = [];
  const seen = new Set<string>();
  let file = main + ".output.json", sha256Output = prior.output_sha256;
  let errorClass: unknown = prior.error_class, errorMsg: unknown = prior.error_msg;
  for (;;) {
    const bytes = await read(file);
    check(digest(bytes) === sha256Output && !seen.has(sha256Output) && errorClass !== "RECEIPT_UNVERIFIED", "OUTPUT");
    seen.add(sha256Output);
    chain.push({ bytes, sha256: sha256Output, errorClass, errorMsg });
    const link = parse(bytes).finalContinuation;
    if (link === undefined) break;
    check(equal(row(link).gate, "G7_FINAL") && hash(row(link).sourceOutputSha256)
      && row(link).runId === runId && row(link).attempt === attempt
      && row(link).stageRunId === prior.id, "LINEAGE");
    const source = row(link).sourceOutputSha256 as string;
    sha256Output = source;
    const suffix = ".failed-" + source;
    file = main + suffix + ".output.json";
    const receipt = parse(await read(main + suffix + ".receipt.json"));
    check(receipt.projectId === projectId && receipt.runId === runId && receipt.stageRunId === prior.id
      && receipt.stageId === "preproduction" && receipt.attempt === attempt && receipt.expectedOutputSha256 === source
      && receipt.backupRef === prior.output_ref.replace(".output.json", suffix + ".output.json")
      && receipt.outputRef === prior.output_ref && component(receipt.operatorId), "BACKUP");
    errorClass = row(receipt.row).error_class;
    errorMsg = row(receipt.row).error_msg;
  }

  let point: G7Point | undefined;
  for (const item of chain.reverse()) {
    const verified = await verifyFinalReview(binding, item.bytes, item.sha256, point);
    if (point) {
      const dir = g7ReviewDirectory(gateDir, point.outputSha256);
      const claim = parse(await read(join(dir, "claim.json")));
      const resultBytes = await read(join(dir, "result.json")), saved = parse(resultBytes), outcome = row(saved.outcome);
      const expected = { stageId: "preproduction", projectId, runId, attempt, stageRunId: prior.id,
        inputSha256, tenantId: scope.tenantId, workspaceId: scope.workspaceId, operatorId: identity.operatorId,
        continued: true, resumeGate: "G7_FINAL", resumeSerial: point.serial + 1 };
      const failure = { decisionId: point.decisionId, outputSha256: point.outputSha256,
        errorClass: point.errorClass, errorMsg: point.errorMsg };
      check(Object.entries(expected).every(([key, value]) => claim[key] === value)
        && equal(claim.previousFailure, failure) && (await read(join(dir, "failure.json"))).equals(resultBytes)
        && equal(saved.output, verified.output) && outcome.status === "failed"
        && outcome.errorClass === item.errorClass && outcome.errorMsg === item.errorMsg, "HISTORY");
      await absent(join(dir, "exception.json"));
    }
    point = { ...verified, errorClass: item.errorClass, errorMsg: item.errorMsg };
  }
  check(point, "BREAKPOINT");
  check(point.serial < NARRATIVE_G7_RESUME_LIMIT, "RETRY_EXHAUSTED");
  const continuationDir = g7ReviewDirectory(gateDir, point.outputSha256);
  if (expectedClaim) check((await read(join(continuationDir, "claim.json"))).equals(expectedClaim), "CLAIM_CHANGED");
  else await absent(continuationDir);
  return { store, stem, workDir, prior, request, point, ...point, previousOutput: point.output, failure: {
    errorClass: prior.error_class, errorMsg: prior.error_msg,
    decisionId: point.decisionId, outputSha256: prior.output_sha256,
  }, continuationDir, resumeSerial: point.serial + 1, portraitCount: copies.character.angles.length,
  binding, stageInput: row(envelope.input), inputSha256 };
}
type Recovery = Awaited<ReturnType<typeof recover>>;

async function validateSuccess(output: Row, recovered: Recovery, identity: Identity) {
  const { continuationDir, workDir, gates, failure, prior, point } = recovered;
  const { projectId, runId, attempt } = identity;
  verifyCalls(output);
  check(equal(output.finalContinuation, {
    gate: "G7_FINAL", runId, stageRunId: prior.id, attempt,
    sourceOutputSha256: failure.outputSha256, sourceDecisionId: failure.decisionId,
    serial: point.serial + 1, limit: NARRATIVE_G7_RESUME_LIMIT,
  }), "LINEAGE");
  const evidence = row(output.productionEvidence);
  const list = evidence.gates;
  check(Array.isArray(list) && list.length === 6, "GATES");
  const current = list.map(row);
  for (const old of gates.slice(0, 4)) check(current.some(item => equal(item, old)), "PREDECESSOR_CHANGED");
  const g6 = current.find(item => item.gate === "G6_PROMPT");
  check(g6 && equal(g6, gates[3]), "G6_CHANGED");
  const g7 = current.find(item => item.gate === "G7_FINAL");
  check(g7, "GATES");
  await verifyG7Gate(g7!, g6!, recovered.binding, false);
  const g5 = current.find(item => item.gate === "G5_PORTRAIT");
  check(g5?.approved === true && g5.status === "passed" && g5.degraded === false
    && g5.via === "archive-reuse-acceptance", "PORTRAITS");
  verifyPortraitArchiveReuseAcceptance({ workDir, projectId, proof: g5.archiveReuse, evidence: g5.evidence });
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
        && current.continuationDir === dir && equal(current.shots, saved.shots)
        && equal(current.gates, saved.gates) && equal(current.g6, saved.g6)
        && equal(current.point, saved.point) && equal(current.request, saved.request), "STALE");
      const proposed = typeof input === "function" ? input(ctx) : input;
      check(equal(parse(json(proposed)), current.stageInput), "INPUT_CHANGED");
      await mkdir(dirname(dir), { mode: 0o700, recursive: true });
      check(await realpath(dirname(dir)) === dirname(dir), "PATH");
      await syncDir(dirname(dirname(dir)));
      await mkdir(dir, { mode: 0o700 });
      try {
        await syncDir(dirname(dir));
        const claim = json({ ...scope, ...identity.scope, inputSha256: current.inputSha256,
          previousFailure: current.failure, resumeGate: "G7_FINAL", resumeSerial: current.resumeSerial,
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
          if (!output.finalContinuation) return output;
        }
        const final = await recover(identity, prior.output_sha256, claim);
        check(equal(final.prior, prior) && final.inputSha256 === current.inputSha256
          && final.continuationDir === dir, "SOURCE_CHANGED");
        const commit = { ...identity, stageRunId: prior.id, expectedOutputSha256: prior.output_sha256, output };
        if (failed) {
          const { status, errorClass, errorMsg } = row(archived.outcome);
          check(status === "failed" && written.size === 0 && typeof errorClass === "string" && errorClass.trim()
            && errorClass !== "RECEIPT_UNVERIFIED" && typeof errorMsg === "string" && errorMsg.trim(), "OUTCOME");
          await verifyFinalReview(final.binding, json(output), digest(json(output)), final.point);
          check((await read(join(dir, "claim.json"))).equals(claim)
            && (await read(join(dir, "result.json"))).equals(bytes)
            && (await read(join(dir, "failure.json"))).equals(bytes), "RESULT_CHANGED");
          await commitG7RejectedStage(commit, { inputSha256: final.inputSha256,
            sourceDecisionId: final.failure.decisionId, failure: { errorClass, errorMsg } });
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
        } catch (cause) { throw new AggregateError([error, cause], "G7_RESUME_FAILURE_ARCHIVE"); }
        throw error;
      } finally { active = null; }
    },
  };
}

/** Ownership of a successful lease transfers to the studio worker, including all asynchronous failure paths. */
export async function prepareG7Resume(scope: Scope, input: G7ResumeInput): Promise<G7ResumeContext> {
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
    const { request, point, continuationDir, failure } = saved;
    return { resumeGate: "G7_FINAL", lease, projectId, runId, attempt, stageRunId: saved.prior.id,
      request, shots: point.shots, gates: point.gates, g6: point.g6, g7: point.g7,
      evidence: row(point.output.productionEvidence), previousOutput: point.output,
      promptQuality: point.quality, portraitCount: saved.portraitCount, failure,
      continuationDir, resumeSerial: saved.resumeSerial, resumeLimit: NARRATIVE_G7_RESUME_LIMIT,
      runner: stageAdapter(identity, saved) };
  } catch (error) {
    try { await lease.release(); }
    catch (releaseError) { throw new AggregateError([error, releaseError], "G7_RESUME_RELEASE_FAILED"); }
    throw error;
  }
}
