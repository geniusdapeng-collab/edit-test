/** Same-attempt adapter. Neither claims a new stage nor dispatches models. */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { assertSystemAutoApprovalReceipt } from "@workloom/pipeline-control";
import { VIDEO_SYSTEM_AUTO_APPROVAL_POLICY as policy } from "@hyperreality/video-pipeline";
import { isMarketingReportInterruption, ARCHIVE_SCHEMA_VERSION, ArchiveStore, classifyError, sha256Json, type StageContext, type StageRunner } from "@hyperreality/video-studio";
import { contractFileNames, legacyPromptOrder } from "./g6-contract-order.js";
import { acquireProjectLease, archiveEnabled, archiveWorkDir, type ProjectLease } from "./archive-host.js";
import { verifiedResumeRequest, type PreproductionResumeRequest } from "./archive-resume.js";
import { bindG3Result, bindMarketingG4, readG3ContinuationCandidate, commitG3ContinuedStage } from "./continue-stage-commit.js";
import { restoreApprovedMarketingFactsSource, verifyMarketingFacts, type PreparedMarketingFacts } from "./marketing-authority.js";
import { verifyMarketingPortraitResume } from "./marketing-portrait-resume.js";
import { marketingPortraitBinding, marketingPortraitScenes, verifyMarketingPortraitGate,
  verifyMarketingPortraitHandoff, type MarketingPortraitBinding } from "./marketing-portrait-handoff.js";

type Row = Record<string, unknown>;
type Scope = { tenantId: string; workspaceId: string };
type Identity = Parameters<typeof readG3ContinuationCandidate>[0];
type Runner = Pick<StageRunner, "run" | "currentContext">;
const nextGates = ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"] as const;
const ordered = ["G1_DOSSIER", ...nextGates];
type ResumeGate = typeof nextGates[number];
type GateScope = Pick<Identity, "scope" | "projectId" | "runId" | "attempt">;
type NativeFiles = Awaited<ReturnType<typeof nativeArtifacts>>;
type FusionGroup = { priorDirectory: string; priorFiles: NativeFiles };

export interface G3ResumeContext {
  kind: "marketing-g3";
  lease: ProjectLease;
  projectId: string;
  runId: string;
  attempt: number;
  stageRunId: string;
  request: PreproductionResumeRequest;
  marketing: PreparedMarketingFacts;
  evidence: Row;
  gates: Row[];
  passedGates: Row[];
  resumeGate: ResumeGate;
  previousOutput: Row;
  failure: { errorClass: string | null; errorMsg: string | null; decisionId: string; outputSha256: string };
  continuationDir: string;
  fusionHistory?: FusionGroup[];
  runner: Runner;
}
export interface G3ResumeInput {
  projectId: string;
  expectedRunId: string;
  expectedAttempt: number;
  operatorId: string;
}

const component = (s: unknown): s is string => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/u.test(s);
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const json = (data: unknown) => Buffer.from(JSON.stringify(data, null, 2));
function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error("G3_RESUME_" + code);
}
function row(v: unknown): Row {
  check(v && typeof v === "object" && !Array.isArray(v), "OBJECT");
  return v as Row;
}
function parse(bytes: Buffer) {
  return row(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)));
}
async function read(file: string, limit = 8_000_000) {
  check(await realpath(file) === file, "PATH");
  const f = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await f.stat();
    check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= limit, "FILE");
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
  throw new Error("G3_RESUME_ALREADY_CLAIMED");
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

async function publishVerified(path: string, bytes: Buffer, reconciling: boolean) {
  try { await publish(path, bytes); }
  catch (error) {
    if (!reconciling || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    check((await read(path)).equals(bytes), "PUBLISHED_ARTIFACT_CHANGED");
  }
}

const actions = new Map([
  ["G1_DOSSIER", "dossier.confirm"], ["G2_THEME", "theme.confirm"], ["G3_INSIGHT", "insight.confirm"], ["G4_PRD", "prd.confirm"],
  ["G6_PROMPT", "prompt.confirm"], ["G7_FINAL", "preproduction.finalize"],
]);
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const boundScope = ({ scope, projectId, runId, attempt }: GateScope) =>
  ({ tenantId: scope.tenantId, workspaceId: scope.workspaceId, projectId, runId, attempt });

interface Binding {
  identity: Identity;
  portrait?: MarketingPortraitBinding;
  workDir: string;
  gateDir: string;
  stageRunId: string;
  inputSha256: string;
}

function verifyDispatch(gate: Row) {
  check(gate.via === "llm" && typeof gate.model === "string" && gate.model.trim()
    && Array.isArray(gate.receipts) && gate.receipts.length && row(gate.dispatchEvidence).invocations === gate.receipts.length
    && row(gate.dispatchEvidence).receiptUnverified === false
    && gate.receipts.map(row).every(r => r.finishReason === "stop" && r.modelId === gate.model && typeof r.responseId === "string" && r.responseId.trim()
      && hash(r.requestHash) && hash(r.responseHash)
      && [r.inputTokens, r.outputTokens].every(n => Number.isSafeInteger(n) && Number(n) >= 0)), "RECEIPT");
}

/** Never follow paths outside the directory of this exact decision. G1 is the
 * only external input to G2–G4 and stays pinned to the original attempt. */
async function verifyGate(gate: Row, dir: string, binding: { identity: GateScope; workDir: string; gateDir: string; portrait?: MarketingPortraitBinding }, g6?: Row) {
  const { identity, workDir, gateDir } = binding;
  const key = gate.gate, passed = gate.approved === true;
  if (key === "G5_PORTRAIT") {
    if (binding.portrait) return verifyMarketingPortraitGate(binding.portrait, gate);
    check(passed && gate.degraded === false && gate.via === "deterministic" && gate.status === "not_applicable"
      && gate.basis === "no-characters-or-products" && equal(gate.evidence, []), "PORTRAITS");
    return;
  }
  check(typeof key === "string" && actions.has(key) && gate.degraded === false
    && (passed ? gate.status === "passed" : gate.approved === false && ["failed", "blocked"].includes(String(gate.status))),
    "GATE");
  const receipt = assertSystemAutoApprovalReceipt(gate.autoApproval, {
    policyId: policy.id, policyVersion: policy.version, gateKey: key,
    outcome: passed ? "passed" : gate.status === "blocked" ? "blocked" : "repair",
  });
  const report = join(dir, key + ".md"), sha256 = digest(await read(report));
  check(receipt.action === actions.get(key) && receipt.artifactSha256 === sha256 && receipt.expectedFactHash === sha256
    && receipt.factHash === sha256 && equal(receipt.evidenceRefs, [{ id: "gate:" + key, kind: "file", sha256,
      ref: relative(workDir, report) }]), "GATE_BINDING");
  const failed = receipt.checks.filter(c => c.status === "failed");
  check((passed || failed.length > 0) && failed.every(c => c.repairClass !== "reconcile"
    && (c.category === "deterministic" || c.category === "semantic"
      || key === "G6_PROMPT" && c.category === "policy" && c.id === "prompt-quality-stalled"))
    && receipt.checks.some(c => c.category === "permission" && c.status === "passed"
      && c.evidenceRef === identity.scope.tenantId + "/" + identity.scope.workspaceId)
    && (gate.dispatchEvidence === undefined || row(gate.dispatchEvidence).receiptUnverified === false), "RECONCILE_REQUIRED");
  check(Array.isArray(gate.evidence) && gate.evidence.length, "EVIDENCE");
  const originals = new Map<string, Buffer>();
  const g1 = join(gateDir, "G1_DOSSIER.md"), control = join(dir, "G4_CONTROL.md");
  for (const item of gate.evidence.map(row)) {
    const path = item.path;
    check(item.scope === "complete-text" && typeof path === "string" && !originals.has(path)
      && (path === report || path === g1 || key === "G4_PRD" && path === control
        || key === "G6_PROMPT" && dirname(path) === join(dir, "prompt-quality")
        || key === "G7_FINAL" && path === join(dir, "render-eligibility.json")), "EVIDENCE");
    const data = await read(path);
    check(digest(data) === item.sha256, "EVIDENCE");
    originals.set(path, data);
  }
  const evidenceFile = (file: string, expected: unknown) => {
    const data = originals.get(file);
    check(data && digest(data) === expected, "EVIDENCE");
    return parse(data);
  };
  if (key === "G6_PROMPT") {
    const quality = row(gate.promptQuality), proof = row(quality.evidence), hashes = row(proof.sha256);
    const semantic = join(dir, "prompt-quality", "semantic-quality-report.json");
    const decision = join(dir, "prompt-quality", "prompt-quality-decision.json");
    const review = evidenceFile(semantic, hashes.semanticReport), verdict = evidenceFile(decision, hashes.decision);
    check(proof.semanticReportPath === semantic && proof.decisionPath === decision && quality.mode === "enforce"
      && gate.via === "llm" && verdict.id === gate.decisionId && verdict.id === quality.decisionId && component(verdict.id)
      && verdict.runId === identity.runId && verdict.stageRunId === identity.runId + ":g6" && verdict.gateId === key
      && Array.isArray(review.shotOutcomes) && review.shotOutcomes.length > 0
      && (passed ? quality.g6Eligible === true && quality.status === "passed" && verdict.status === "passed"
        : quality.g6Eligible === false && ["stalled", "rejected"].includes(String(quality.status)) && verdict.status === "rejected")
      && proof.mode === quality.mode && proof.status === quality.status, "G6");
    const outcomes = review.shotOutcomes.map(row);
    const nextActions = new Map([
      ["accepted", "continue"], ["repaired", "continue"], ["quarantined", "repair_shot"],
      ["blocked", "manual_fix"], ["needs_upstream", "fix_upstream"],
    ]);
    check(outcomes.every(o => typeof o.status === "string" && nextActions.has(o.status)
      && nextActions.get(o.status) === o.nextAction && (!passed || o.nextAction === "continue")), "RECONCILE_REQUIRED");
    check(Array.isArray(proof.contracts) && proof.contracts.length === outcomes.length, "CONTRACTS");
    const entries = proof.contracts.map(row);
    const order = legacyPromptOrder(gate);
    check(order && equal(order, entries.map(entry => entry.shotId)), "CONTRACTS");
    check(new Set(entries.map(e => e.shotId)).size === entries.length
      && sha256Json(entries.map(({ shotId, sha256 }) => ({ shotId, sha256 }))) === hashes.contracts, "CONTRACTS");
    const summaries = entries.map((entry, i) => {
      const { shotId, fieldSchema, fieldCount, fieldsSha256, requestSha256, promptSha256, prompt } = row(entry.contract);
      check(typeof shotId === "string" && shotId.trim() && entry.shotId === shotId && outcomes[i]?.shotId === shotId
        && typeof entry.path === "string" && dirname(entry.path) === join(dir, "prompt-quality")
        && (proof.orderedShotIds === undefined ? contractFileNames(shotId).includes(basename(entry.path))
          : basename(entry.path) === contractFileNames(shotId)[0])
        && equal(evidenceFile(entry.path, entry.sha256), entry.contract)
        && typeof prompt === "string" && digest(Buffer.from(prompt)) === promptSha256
        && hash(requestSha256) && hash(fieldsSha256), "CONTRACTS");
      return { shotId, fieldSchema, fieldCount, fieldsSha256, promptSha256, requestSha256 };
    }).sort((a, b) => a.shotId.localeCompare(b.shotId));
    check(equal(summaries, gate.promptContract) && sha256Json(summaries) === verdict.artifactManifestHash, "CONTRACTS");
    for (const [name, key] of [["repair-plan", "repairPlan"], ["repair-attempt", "repairAttempt"]] as const) {
      if (proof[key + "Path"] !== undefined || hashes[key] !== undefined) {
        const path = join(dir, "prompt-quality", "prompt-semantic-" + name + ".json");
        check(proof[key + "Path"] === path, "EVIDENCE");
        evidenceFile(path, hashes[key]);
      }
    }
  } else if (key === "G7_FINAL") {
    const eligibility = row(gate.renderEligibility), file = join(dir, "render-eligibility.json");
    const report = evidenceFile(file, eligibility.sha256);
    check(g6?.approved === true && gate.via === "deterministic" && eligibility.path === file
      && report.schemaVersion === "workloom.video-render-eligibility/v2"
      && report.projectId === identity.projectId && report.runId === identity.runId && report.attempt === identity.attempt
      && report.g6DecisionId === g6.decisionId && equal(report.promptContracts, g6.promptContract)
      && typeof report.current === "boolean" && typeof report.eligible === "boolean"
      && eligibility.eligible === report.eligible && (!passed || report.eligible && report.current), "G7");
  } else {
    verifyDispatch(gate);
    check(originals.has(report) && originals.has(g1) && digest(originals.get(report)!) === sha256, "PREDECESSOR");
    if (key === "G4_PRD") {
      // G1 carries the original customer request. Only a complete, same-directory
      // supplement matching that request may travel with an accepted G4.
      const requested = row(parse(originals.get(g1)!).requestedMetadata).shotControlPlan;
      const supplement = originals.get(control);
      if (requested === undefined) check(!supplement && gate.controlPlanSha256 === undefined, "CONTROL");
      else {
        check(supplement && equal(parse(supplement), requested), "CONTROL");
        check(passed ? gate.controlPlanSha256 === sha256Json(requested) : gate.controlPlanSha256 === undefined, "CONTROL");
      }
    }
  }
}

interface Point {
  gates: Row[];
  passedGates: Row[];
  resumeGate: ResumeGate;
  decisionId: string;
  outputSha256: string;
  g4ApprovalSha256?: string;
}

function lineage(binding: Binding, point: Point) {
  const { runId, attempt } = binding.identity;
  return { runId, stageRunId: binding.stageRunId, attempt, sourceOutputSha256: point.outputSha256,
    sourceDecisionId: point.decisionId };
}

function directory(binding: Binding, point: Point) {
  return join(binding.gateDir, "g3-continuation", point.outputSha256);
}

/** Bind the native stage snapshots to the output hash held by the ledger.
 * Never trust the neighbouring checksum alone after a worker restart. */
export async function nativeArtifacts(dir: string) {
  const folder = join(dir, "native");
  try { await lstat(folder); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  check(await realpath(folder) === folder && (await lstat(folder)).isDirectory(), "PATH");
  const files = (await readdir(folder)).sort();
  const names = files.filter(n => /^[a-zA-Z0-9_-]+\.json$/u.test(n));
  check(names.length * 2 === files.length && names.every(n => files.includes(n + ".sha256")), "NATIVE_ARCHIVE");
  const snapshots: Array<{ path: string; sha256: string; bytes: number }> = [];
  for (const file of names) {
    const path = join(folder, file), bytes = await read(path, 32 * 1024 * 1024);
    const sha256 = digest(bytes);
    check((await read(path + ".sha256", 128)).toString("utf8").trim() === sha256, "NATIVE_ARCHIVE");
    snapshots.push({ path, sha256, bytes: bytes.length });
  }
  return snapshots;
}

/** Check all inputs needed by the next operation before acquiring a durable
 * dispatch claim. Studio replays approved steps against their native contracts. */
async function verifyNativeInputs(resumeGate: ResumeGate, snapshots: Awaited<ReturnType<typeof nativeArtifacts>>,
  output: Row, g6?: Row) {
  const interrupted = output.insightInterruption !== undefined;
  const select = (step: string) => {
    const entries = snapshots.filter(s => basename(s.path).startsWith(step + "-"));
    check(!entries.length || entries.length === 1 && basename(entries[0]!.path) === step + "-1.json", "NATIVE_ARCHIVE");
    return entries[0];
  };
  const original = async (step: string) => {
    const entry = select(step);
    check(entry, "NATIVE_ARCHIVE");
    const data = await read(entry.path, 32 * 1024 * 1024);
    check(digest(data) === entry.sha256 && data.length === entry.bytes && !data.includes('"[redacted]"'), "NATIVE_ARCHIVE");
    return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(data)) as unknown;
  };
  const approvals = output.vendorConfirmations === undefined ? {} : row(output.vendorConfirmations);
  if (resumeGate === "G2_THEME") {
    check(interrupted ? approvals.creativeTheme == null : row(approvals.creativeTheme).approved === false, "THEME");
    return;
  }
  if (resumeGate === "G7_FINAL") {
    // Only the exact G6-reviewed package may enter G7. No repeat of the G6
    // reviewer, no use of its pre-review source after a field repair.
    const reviewed = await original("g6-reviewed");
    const contracts = row(row(g6?.promptQuality).evidence).contracts;
    check(g6?.approved === true && Array.isArray(contracts) && Array.isArray(reviewed)
      && contracts.length === reviewed.length && reviewed.length > 0, "REVIEWED_CARDS");
    for (const [i, shot] of reviewed.map(row).entries()) {
      const contract = row(row(contracts[i]).contract);
      check((shot.shotId ?? shot.shot_id) === contract.shotId && shot.prompt === contract.prompt
        && typeof shot.prompt === "string" && shot.prompt.trim() && shot.degraded !== true
        && Object.keys(row(shot.fields)).length > 0, "REVIEWED_CARDS");
    }
    return;
  }
  const theme = select("theme") ? row(await original("theme")) : undefined;
  const accepted = approvals.creativeTheme === undefined ? theme : row(approvals.creativeTheme);
  check(accepted?.approved === true && (!theme || theme.approved === true)
    && typeof row(accepted.theme).description === "string" && String(row(accepted.theme).description).trim(), "THEME");
  if (resumeGate === "G3_INSIGHT") {
    check(interrupted ? approvals.requirementList == null : row(approvals.requirementList).approved === false, "INSIGHT");
    return;
  }
  for (const step of ["discovery", "requirements", "G3"]) {
    const data = row(await original(step));
    check(Object.keys(data).length && (step !== "G3" || data.approved === true), "NATIVE_ARCHIVE");
  }
  if (resumeGate === "G4_PRD") return;
  for (const step of ["prd", "G4"]) {
    const data = row(await original(step));
    check(Object.keys(data).length && (step !== "G4" || data.approved === true), "NATIVE_ARCHIVE");
  }
  if (!interrupted || select("production")) {
    for (const step of ["script", "blueprint", "production"]) {
      const value = await original(step);
      check(value && typeof value === "object" && Object.keys(value).length, "NATIVE_ARCHIVE");
    }
  }
  if (select("g6-source")) {
    const source = await original("g6-source");
    check(Array.isArray(source) && source.length && source.map(row).every(s =>
      typeof (s.shotId ?? s.shot_id) === "string" && Object.keys(row(s.fields)).length), "SOURCE_CARDS");
    if (g6) {
      const entries = row(row(g6.promptQuality).evidence).contracts;
      check(Array.isArray(entries) && equal(entries.map(e => row(e).shotId), source.map(s => s.shotId ?? s.shot_id)), "SOURCE_CARDS");
    }
  }
}

const g4Receipt = "g4-approval.json";
const g4Inputs = (files: NativeFiles) => files.filter(item =>
  /^(?:theme|discovery|requirements|G3|prd|G4)-1\.json$/u.test(basename(item.path)));

function reportDirectory(gate: Row, gateDir: string) {
  check(Array.isArray(gate.evidence), "G4_REPORT");
  const files = gate.evidence.map(row).filter(item => typeof item.path === "string"
    && basename(item.path) === gate.gate + ".md");
  check(files.length === 1 && typeof files[0]?.path === "string", "G4_REPORT");
  const dir = dirname(files[0].path);
  check(dir === gateDir || dirname(dir) === join(gateDir, "g3-continuation") && hash(basename(dir)), "G4_REPORT");
  return dir;
}

/** Build the signed bytes from the worker's in-memory decisions. An archived
 * confirmation by itself is never sufficient to reconstruct these decisions. */
export async function saveMarketingG4Approval(identity: GateScope & { lease: ProjectLease },
  proofs: ReadonlyMap<string, Row>, resume?: G3ResumeContext) {
  const { scope, projectId, runId, attempt } = identity;
  check([scope.tenantId, scope.workspaceId, projectId, runId].every(component) && Number.isSafeInteger(attempt)
    && attempt > 0 && identity.lease.projectId === projectId, "G4_SCOPE");
  const gates = JSON.parse(JSON.stringify([...proofs.values()])) as Row[];
  const retained = resume?.passedGates ?? [];
  check(gates.length === 4 && gates.every((g, i) => g.gate === ordered[i] && g.approved === true)
    && retained.length < 4 && equal(gates.slice(0, retained.length), retained), "G4_DECISIONS");
  const root = await realpath(archiveWorkDir()), workDir = join(root, "workspaces", scope.workspaceId);
  const gateDir = join(workDir, "gates", projectId, "attempt-" + attempt);
  const sourceOutputSha256 = resume?.failure.outputSha256 ?? null;
  check(!resume || hash(sourceOutputSha256) && resume.lease === identity.lease && resume.projectId === projectId
    && resume.runId === runId && resume.attempt === attempt
    && resume.continuationDir === join(gateDir, "g3-continuation", sourceOutputSha256), "G4_SCOPE");
  const dir = resume?.continuationDir ?? gateDir;
  const inputFile = join(root, "archive", scope.workspaceId, projectId, `stages/preproduction/attempt-${attempt}.input.json`);
  const inputSha256 = digest(await read(inputFile));
  let continuation: { operatorId: string; stageRunId: string } | undefined;
  let claimSha256: string | null = null;
  if (resume) {
    const bytes = await read(join(dir, "claim.json")), claim = parse(bytes);
    check(claim.stageRunId === resume.stageRunId && claim.stageId === "preproduction" && claim.continued === true
      && component(claim.operatorId) && claim.operatorId !== "GUEST" && claim.inputSha256 === inputSha256
      && claim.resumeGate === resume.resumeGate && equal(claim.previousFailure, resume.failure)
      && Object.entries(boundScope(identity)).every(([k,v]) => claim[k] === v), "G4_CLAIM");
    continuation = { operatorId: claim.operatorId, stageRunId: resume.stageRunId };
    claimSha256 = digest(bytes);
  }
  for (const [i, gate] of gates.entries()) {
    const owner = reportDirectory(gate, gateDir);
    check(i === 0 ? owner === gateDir : i < retained.length ? owner !== dir : owner === dir, "G4_REPORT");
    await verifyGate(gate, owner, { identity, workDir, gateDir });
  }
  const artifacts = await nativeArtifacts(dir);
  check(artifacts.length === 6 && equal(g4Inputs(artifacts), artifacts), "G4_INPUTS");
  await verifyNativeInputs("G6_PROMPT", artifacts, { insightInterruption: true });
  const native = parse(await read(join(dir, "native", "G4-1.json"), 32 * 1024 * 1024));
  check(native.approved === true && Object.keys(row(native.prd)).length && typeof native.reason === "string"
    && native.reason.trim() && !native.fatal && native.adjustments == null && equal(native.suggestions, [])
    && typeof native.reviewedAt === "string" && Number.isFinite(Date.parse(native.reviewedAt)), "G4_DECISION");
  const reportSha256 = digest(await read(join(dir, "G4_PRD.md")));
  check(reportSha256 === row(gates[3]!.autoApproval).artifactSha256, "G4_REPORT");
  const source = { inputSha256, sourceOutputSha256, claimSha256, reportSha256, nativeSha256: sha256Json(artifacts) };
  const bytes = json({ schemaVersion: "workloom.marketing-g4-approval/v1", ...boundScope(identity), ...source, gates, artifacts });
  check(bytes.length <= 8_000_000, "G4_SIZE");
  const path = join(dir, g4Receipt), approvalSha256 = digest(bytes);
  await publish(path, bytes);
  const stageRunId = await bindMarketingG4(identity, { ...source, approvalSha256 }, { record: true, continuation });
  await verifyMarketingG4({ identity, gateDir, workDir, stageRunId, inputSha256 }, dir, sourceOutputSha256,
    await nativeArtifacts(dir), gates, approvalSha256);
  return approvalSha256;
}

async function verifyMarketingG4(binding: { identity: GateScope & { lease: ProjectLease }; gateDir: string;
    workDir: string; stageRunId: string; inputSha256: string },
  dir: string, sourceOutputSha256: string | null, files: NativeFiles, gates?: Row[], expected?: string) {
  const { identity, stageRunId, inputSha256 } = binding;
  const bytes = await read(join(dir, g4Receipt)), approval = parse(bytes), approvalSha256 = digest(bytes);
  const claimSha256 = sourceOutputSha256 === null ? null : digest(await read(join(dir, "claim.json")));
  const artifacts = g4Inputs(files), reportSha256 = digest(await read(join(dir, "G4_PRD.md")));
  const source = { inputSha256, sourceOutputSha256, claimSha256, reportSha256, nativeSha256: sha256Json(artifacts) };
  check((expected === undefined || expected === approvalSha256) && artifacts.length === 6
    && Array.isArray(approval.gates) && approval.gates.length === 4
    && approval.gates.map(row).every((g,i) => g.gate === ordered[i] && g.approved === true)
    && (!gates || equal(approval.gates, gates))
    && equal(approval, { schemaVersion: "workloom.marketing-g4-approval/v1", ...boundScope(identity), ...source,
      gates: approval.gates, artifacts }), "G4_RECEIPT");
  await bindMarketingG4(identity, { ...source, approvalSha256 }, { record: false, stageRunId });
  return { gates: approval.gates.map(row), approvalSha256, reportSha256 };
}

/** Validate each new gate once against its own files. A later rejection may
 * retain accepted gates, never replace them, drop them or reorder reviews. */
async function verifyStep(output: Row, outputSha256: string, binding: Binding, errorClass: unknown, prior?: Point): Promise<Point | null> {
  const evidence = row(output.productionEvidence);
  check(evidence.schemaVersion === "workloom.preproduction-authority/v1" && evidence.issuer === "workloom.studio-worker"
    && evidence.pipelineKind === "marketing" && Array.isArray(evidence.gates)
    && Object.entries(boundScope(binding.identity)).every(([k,v]) => evidence[k] === v), "SCOPE");
  check(output.degraded === false && !output.promptContinuation && !output.receiptUnverified
    && (output.modelCallOutcomes === undefined || Array.isArray(output.modelCallOutcomes)
      && output.modelCallOutcomes.every(call => row(call).dispatchOutcome === "verified-complete")), "RECONCILE_REQUIRED");
  check(prior ? equal(output.insightContinuation, lineage(binding, prior)) : output.insightContinuation === undefined, "LINEAGE");
  const gates = evidence.gates.map(row);
  const reviews = gates.filter(g => g.gate !== "G5_PORTRAIT");
  const portraits = gates.filter(g => g.gate === "G5_PORTRAIT");
  if (binding.portrait && portraits.length) {
    // Real G5 is issued by this execution after G6 and G7. Never retain a
    // predecessor G5 or consume a deterministic no-cast waiver for this route.
    check(prior?.g4ApprovalSha256 && prior.passedGates.length === 4 && output.success === true
      && gates.at(-1)?.gate === "G5_PORTRAIT", "PORTRAITS");
  }
  check(portraits.length <= 1 && reviews.length <= ordered.length && reviews[0]?.approved === true
    && reviews.every((g,i) => g.gate === ordered[i] && (g.approved === true || i === reviews.length - 1)), "GATES");
  const dir = prior ? directory(binding, prior) : binding.gateDir;
  const snapshots = await nativeArtifacts(dir);
  // Old initial theme/insight rejections have no native recording. Never
  // promote adjacent files into trusted artifacts on a legacy read.
  check(equal(output.insightArtifacts, snapshots)
    || (!prior && output.insightArtifacts === undefined && snapshots.length === 0), "NATIVE_ARCHIVE");
  const retained = prior?.passedGates ?? [];
  for (const old of retained) check(equal(gates.find(g => g.gate === old.gate), old), "PREDECESSOR_CHANGED");
  for (const gate of gates) {
    if (!retained.some(old => old.gate === gate.gate)) await verifyGate(gate, dir, binding, reviews[4]);
  }
  const g4ApprovalSha256 = output.g4ApprovalSha256;
  if (prior?.g4ApprovalSha256 !== undefined) {
    check(prior.g4ApprovalSha256 === g4ApprovalSha256, "G4_CHANGED");
  } else if (g4ApprovalSha256 !== undefined) {
    check(hash(g4ApprovalSha256) && reviews[3]?.approved === true && retained.length < 4, "G4_RECEIPT");
    await verifyMarketingG4(binding, dir, prior?.outputSha256 ?? null, snapshots, reviews.slice(0, 4), g4ApprovalSha256);
  }
  const last = reviews.at(-1)!;
  if (output.success === true) {
    check(prior && !output.insightInterruption && reviews.length === ordered.length && last.approved === true
      && portraits.length === 1, "INCOMPLETE");
    return null;
  }
  check(output.success === false && !output.promptsRef && !output.cliShotlistRef && !output.marketingFactsRef
    && !output.shotlistRef && !output.scenePolicyReportRef, "OUTCOME");
  if (!binding.portrait && errorClass === "BUG" && prior && isMarketingReportInterruption(output)) {
    // Preserve the approved G7 in history. Only G1–G6 are inherited by
    // the successor, which must audit the actual handoff again.
    await verifyNativeInputs("G7_FINAL", snapshots, output, reviews[4]);
    return { gates, passedGates: gates.slice(0, -1), resumeGate: "G7_FINAL",
      decisionId: "report-" + outputSha256, outputSha256,
      ...(hash(g4ApprovalSha256) ? { g4ApprovalSha256 } : {}) };
  }
  const passedGates = gates.filter(g => g.approved === true);
  const resumeGate = nextGates[reviews.filter(g => g.approved === true).length - 1];
  check(resumeGate && (!portraits.length || resumeGate === "G6_PROMPT" || resumeGate === "G7_FINAL"), "BREAKPOINT");
  let decisionId: string;
  if (errorClass === "PRODUCTION_FUSION_INVALID") {
    const issue = row(output.insightInterruption), recovery = row(output.fusionRecovery);
    const signed = hash(g4ApprovalSha256) && resumeGate === "G6_PROMPT" && gates.length === 4;
    check(prior && !portraits.length && last.approved === true && typeof output.failureMessage === "string" && output.failureMessage.trim()
      && (signed ? equal(issue, { gate: resumeGate, dispatchOutcome: "not-dispatched" })
        && recovery.reportSha256 === row(last.autoApproval).artifactSha256
        : prior.resumeGate === "G4_PRD" && resumeGate === prior.resumeGate && equal(gates, retained)
          && equal(issue, { gate: resumeGate, dispatchOutcome: "fusion-invalid",
            reportSha256: digest(await read(join(dir, "G4_PRD.md"))), exceptionSha256: recovery.exceptionSha256 }))
      && hash(recovery.journalSha256) && hash(recovery.diagnosticSha256)
      && Number.isSafeInteger(recovery.settlements) && Number(recovery.settlements) > 0
      && recovery.claimSha256 === digest(await read(join(dir, "claim.json")))
      && recovery.exceptionSha256 === digest(await read(join(dir, "exception.json")))
      && !snapshots.some(s => /^(?:production|g6-)/u.test(basename(s.path)))
      && ["prd", "G4", "script", "blueprint"].every(n => snapshots.some(s => basename(s.path) === n + "-1.json")), "FUSION");
    for (const name of ["G6_PROMPT.md", "G7_FINAL.md", "prompt-quality", "render-eligibility.json"]) await absent(join(dir, name));
    decisionId = "fusion-" + outputSha256;
  } else if (errorClass === "PRODUCTION_PROVIDER_REFUSED") {
    // A finance reconciliation is never an approval. The missing G4 worker
    // receipt requires a new independent review of the exact native draft.
    const issue = row(output.insightInterruption), recovery = row(output.providerRecovery);
    check(prior?.resumeGate === "G4_PRD" && resumeGate === prior.resumeGate && equal(gates, retained)
      && !portraits.length && last.approved === true && typeof output.failureMessage === "string" && output.failureMessage.trim()
      && hash(issue.refusalSha256) && equal(issue, { gate: resumeGate, dispatchOutcome: "provider-refused",
        reportSha256: digest(await read(join(dir, "G4_PRD.md"))), refusalSha256: recovery.requestHash })
      && recovery.status === 402 && recovery.code === "insufficient_balance_error" && hash(recovery.journalSha256)
      && recovery.claimSha256 === digest(await read(join(dir, "claim.json")))
      && recovery.exceptionSha256 === digest(await read(join(dir, "exception.json")))
      && recovery.taskHoldPreserved === true && hash(recovery.failureSha256)
      && !snapshots.some(s => /^(?:production|g6-)/u.test(basename(s.path)))
      && ["prd", "G4", "script", "blueprint"].every(n => snapshots.some(s => basename(s.path) === n + "-1.json")), "REFUSAL");
    for (const name of ["G6_PROMPT.md", "G7_FINAL.md", "prompt-quality", "render-eligibility.json"]) await absent(join(dir, name));
    decisionId = "refused-" + outputSha256;
  } else if (output.insightInterruption !== undefined) {
    check(last.approved === true && errorClass === "LOCAL_PREPARATION_FAILED"
      && typeof output.failureMessage === "string" && output.failureMessage.trim()
      && equal(output.insightInterruption, { gate: resumeGate, dispatchOutcome: "not-dispatched" }), "INTERRUPTION");
    await absent(join(dir, resumeGate + ".md"));
    if (resumeGate === "G6_PROMPT" && g4ApprovalSha256 !== undefined) {
      const calls = row(output.marketingDispatches);
      check(calls.pending === 0 && calls.unverified === 0 && hash(calls.receiptsSha256)
        && Number.isSafeInteger(calls.verified) && Number(calls.verified) >= 0
        && !snapshots.some(file => basename(file.path).startsWith("g6-")), "RECONCILE_REQUIRED");
      for (const name of ["G7_FINAL.md", "prompt-quality", "render-eligibility.json"]) await absent(join(dir, name));
    }
    decisionId = "local-" + outputSha256;
  } else {
    check(last.approved === false && last.gate === resumeGate && errorClass !== "LOCAL_PREPARATION_FAILED", "DECISION");
    const id = last.decisionId ?? row(last.autoApproval).evidenceDigest;
    check(component(id), "DECISION");
    decisionId = id;
  }
  await verifyNativeInputs(resumeGate, snapshots, output, reviews[4]);
  return { gates, passedGates, resumeGate, decisionId, outputSha256,
    ...(hash(g4ApprovalSha256) ? { g4ApprovalSha256 } : {}) };
}

/** Extend the current partial batch only through contiguous, pre-review
 * interruptions on the exact PRD, script and blueprint. The immediate group
 * is already supplied by Studio from previousOutput. */
async function fusionHistory(outputs: Row[]): Promise<FusionGroup[]> {
  const groups: FusionGroup[] = [];
  let source: string | undefined;
  for (const output of outputs) {
    if (!output.insightInterruption || !Array.isArray(output.insightArtifacts)) break;
    const interruption = row(output.insightInterruption);
    if (!(interruption.gate === "G6_PROMPT" && interruption.dispatchOutcome === "not-dispatched"
      || interruption.gate === "G4_PRD" && ["fusion-invalid", "provider-refused"].includes(String(interruption.dispatchOutcome)))) break;
    const files = output.insightArtifacts as NativeFiles; // verified by verifyStep, including every byte count
    if (files.some(item => /^(?:production|g6-)/u.test(basename(item.path)))) break;
    const inputs = ["G4", "prd", "script", "blueprint"].map(name => files.find(item => basename(item.path) === name + "-1.json"));
    const [approval, prd, script, blueprint] = inputs;
    if (!approval || !prd || !script || !blueprint) break;
    const bytes = await read(approval.path, 32 * 1024 * 1024);
    check(digest(bytes) === approval.sha256, "NATIVE_ARCHIVE");
    const decision = parse(bytes);
    if (decision.approved !== true || !decision.prd) break;
    const current = sha256Json([decision.prd, prd.sha256, script.sha256, blueprint.sha256]);
    if (!source) { source = current; continue; }
    if (source !== current) break;
    const priorFiles = files.filter(item => basename(item.path).startsWith("fusion-"));
    if (priorFiles.length) groups.push({ priorDirectory: dirname(dirname(approval.path)), priorFiles });
  }
  return groups;
}

async function recover(identity: Identity, expectedClaim?: Buffer, published?: Map<string, string>) {
  const { scope, projectId, runId, attempt } = identity;
  const prior = await readG3ContinuationCandidate(identity, !expectedClaim);
  const root = await realpath(archiveWorkDir());
  const store = new ArchiveStore(root, scope.workspaceId, projectId, "marketing");
  const workDir = join(root, "workspaces", scope.workspaceId);
  const gateDir = join(workDir, "gates", projectId, "attempt-" + attempt);
  const stem = "stages/preproduction/attempt-" + attempt;
  const main = join(store.root, stem);
  check(component(prior.id) && prior.input_ref === stem + ".input.json" && prior.output_ref === stem + ".output.json"
    && prior.created_at && hash(prior.output_sha256) && prior.error_class !== "RECEIPT_UNVERIFIED", "SOURCE");
  const createdAt = new Date(prior.created_at).toISOString();
  const archive = await store.readManifest();
  check(archive && archive.schemaVersion === ARCHIVE_SCHEMA_VERSION && archive.pipelineKind === "marketing"
    && archive.projectIdentity?.kind === "marketing" && archive.projectIdentity.createdAt === createdAt
    && archive.ledger.preproduction?.status === "failed" && archive.ledger.preproduction.attempt === attempt, "ARCHIVE");
  const inputBytes = await read(main + ".input.json"), inputSha256 = digest(inputBytes), envelope = parse(inputBytes);
  const binding: Binding = { identity, workDir, gateDir, stageRunId: prior.id, inputSha256 };
  const request = verifiedResumeRequest(envelope, {
    scope: { ...scope, projectId, runId }, isMarketing: true, createdAt, attempt,
  });
  const stageInput = row(envelope.input);
  check(request && stageInput.pipelineKind === "marketing" && stageInput.isMarketing === true, "SNAPSHOT");
  const project = { ...scope, projectId, workDir };
  binding.portrait = marketingPortraitBinding(request, project);
  await absent(join(gateDir, "g6-continuation"));
  for (const suffix of ["meta", "prompts", "shotlist", "scene-policy-report"]) {
    if (!published?.has(stem + "." + suffix + ".json")) await absent(main + "." + suffix + ".json");
  }
  if (!expectedClaim) {
    await absent(main + ".marketing-facts.json");
    await absent(main + ".marketing-shot-1.review.json");
  }

  // Walk backwards only through immutable hash-addressed backups in this archive.
  // Recheck the chronological chain from the initial failed gate or local interruption.
  const chain: Array<{ output: Row; sha256: string; errorClass: unknown }> = [];
  let errorClass: unknown = prior.error_class;
  const seen = new Set<string>();
  let file = main + ".output.json", sha256 = prior.output_sha256;
  for (;;) {
    const bytes = await read(file);
    check(digest(bytes) === sha256 && !seen.has(sha256), "OUTPUT");
    seen.add(sha256);
    const output = parse(bytes);
    chain.push({ output, sha256, errorClass });
    if (output.insightContinuation === undefined) break;
    const source = row(output.insightContinuation).sourceOutputSha256;
    check(hash(source), "LINEAGE");
    sha256 = source;
    const previous = stem + ".failed-" + source;
    file = join(store.root, previous + ".output.json");
    const receipt = parse(await read(join(store.root, previous + ".receipt.json")));
    check(receipt.projectId === projectId && receipt.runId === runId && receipt.stageRunId === prior.id
      && receipt.stageId === "preproduction" && receipt.attempt === attempt && receipt.expectedOutputSha256 === source
      && receipt.backupRef === previous + ".output.json" && receipt.outputRef === prior.output_ref
      && row(receipt.row).error_class !== "RECEIPT_UNVERIFIED", "BACKUP");
    errorClass = row(receipt.row).error_class;
  }
  const previousOutput = chain[0]!.output;
  let point: Point | undefined;
  for (const saved of chain.reverse()) {
    if (point) {
      const dir = directory(binding, point);
      const claim = parse(await read(join(dir, "claim.json")));
      const result = parse(await read(join(dir, "failure.json")));
      check(claim.stageRunId === prior.id && claim.inputSha256 === inputSha256 && claim.resumeGate === point.resumeGate
        && Object.entries(boundScope(identity)).every(([k,v]) => claim[k] === v)
        && row(claim.previousFailure).outputSha256 === point.outputSha256
        && row(claim.previousFailure).decisionId === point.decisionId && equal(result.output, saved.output)
        && row(result.outcome).status === "failed" && row(result.outcome).errorClass === saved.errorClass, "HISTORY");
    }
    const next = await verifyStep(saved.output, saved.sha256, binding, saved.errorClass, point);
    check(next, "FAILED_ONLY");
    point = next;
  }
  check(point, "BREAKPOINT");
  const continuationDir = directory(binding, point);
  const parent = dirname(continuationDir);
  if (!expectedClaim && chain.length === 1) await absent(parent);
  else {
    check(await realpath(parent) === parent, "PATH");
    const expected = [...seen].filter(s => expectedClaim || s !== prior.output_sha256).sort();
    check(equal((await readdir(parent)).sort(), expected), "ALREADY_CLAIMED");
  }
  if (expectedClaim) check((await read(join(continuationDir, "claim.json"))).equals(expectedClaim), "CLAIM_CHANGED");
  else await absent(continuationDir);
  const g1 = point.gates.find(g => g.gate === "G1_DOSSIER")!;
  const g1ArtifactPath = join(gateDir, "G1_DOSSIER.md");
  const original = await read(g1ArtifactPath), submitted = parse(original);
  check(equal(submitted.requestedMetadata, request.metadata) && submitted.requestedIntent === request.intent, "INTENT");
  const marketing = await restoreApprovedMarketingFactsSource({ root: store.root, scope: boundScope(identity),
    g1Content: original.toString("utf8"), g1ContentSha256: digest(original), g1ArtifactPath, proof: g1 });
  const failure = { errorClass: prior.error_class, errorMsg: prior.error_msg, decisionId: point.decisionId,
    outputSha256: prior.output_sha256 };
  let portraitScenes: ReturnType<typeof marketingPortraitScenes> | undefined;
  if (binding.portrait) {
    verifyMarketingPortraitResume({ ...point, projectId, previousOutput, failure }, binding.portrait.archive, project);
    const files = previousOutput.insightArtifacts as NativeFiles;
    check(["script", "blueprint"].every(step => files.some(file => basename(file.path) === step + "-1.json"))
      && !files.some(file => /^(?:production|g6-)/u.test(basename(file.path))), "PORTRAITS");
    const g4 = point.passedGates[3]!;
    const report = await read(join(reportDirectory(g4, gateDir), "G4_PRD.md"));
    check(digest(report) === row(g4.autoApproval).artifactSha256, "G4_REPORT");
    portraitScenes = marketingPortraitScenes(binding.portrait, report.toString("utf8"));
  }
  const history = await fusionHistory(chain.map(item => item.output).reverse());
  return { store, stem, binding, prior, request, marketing, point, previousOutput, failure, continuationDir, stageInput, inputSha256,
    fusionHistory: history, portraitScenes };
}
type Recovery = Awaited<ReturnType<typeof recover>>;

async function handoff(output: Row, saved: Recovery, written: Map<string, string>, reconciling: boolean) {
  const { store, stem, continuationDir, marketing, binding } = saved;
  const promptsRef = stem + ".prompts.json", shotlistRef = stem + ".shotlist.json", policyRef = stem + ".scene-policy-report.json";
  check(written.has(promptsRef) && written.has(shotlistRef) && output.promptsRef === promptsRef && output.cliShotlistRef === shotlistRef
    && output.promptsSha256 === written.get(promptsRef) && output.cliShotlistSha256 === written.get(shotlistRef)
    && (written.has(policyRef) ? output.scenePolicyReportRef === policyRef && output.scenePolicyPassed === true
      && output.scenePolicyReportSha256 === written.get(policyRef) : !output.scenePolicyReportRef)
    && output.marketingFactsRef === stem + ".marketing-facts.json" && hash(output.marketingFactsSha256), "HANDOFF");
  const buffers = new Map<string, Buffer>();
  for (const [ref, expected] of written) {
    const data = await read(join(continuationDir, basename(ref)));
    check(digest(data) === expected, "ARTIFACT_CHANGED");
    buffers.set(ref, data);
  }
  const promptPack = parse(buffers.get(promptsRef)!), shotlist = parse(buffers.get(shotlistRef)!);
  const scope = boundScope(binding.identity);
  check(promptPack.pipelineKind === "marketing" && promptPack.attempt === scope.attempt
    && shotlist.schemaVersion === "workloom.preproduction-cli-handoff/v1" && shotlist.draft === true
    && shotlist.projectId === scope.projectId && equal(shotlist.characters, binding.portrait?.characters ?? [])
    && Object.entries(scope).every(([k,v]) => row(shotlist.source)[k] === v)
    && Array.isArray(promptPack.shots) && promptPack.shots.length && Array.isArray(shotlist.shots)
    && promptPack.shots.length === shotlist.shots.length, "HANDOFF");
  const cards = shotlist.shots.map(row);
  if (binding.portrait) {
    check(saved.portraitScenes, "PORTRAITS");
    const gates = row(output.productionEvidence).gates as Row[];
    verifyMarketingPortraitHandoff(binding.portrait, saved.portraitScenes, gates, shotlist, promptPack);
  }
  const shots = promptPack.shots.map(row).map(({ shotId, prompt, fields }, index) => {
    const card = cards[index]!;
    check(typeof shotId === "string" && shotId && typeof prompt === "string" && prompt.trim() && fields
      && (card.shot_id ?? card.shotId) === shotId && card.prompt === prompt && equal(card.fields, fields), "SHOTS");
    return { shotId, prompt, fields };
  });
  const facts = await verifyMarketingFacts({ root: store.root, ref: output.marketingFactsRef,
    sha256: output.marketingFactsSha256, scope, shots });
  const { outputReviews, ...source } = facts;
  const { outputReviews: _reviews, ...original } = marketing.bundle;
  check(equal(source, original), "FACTS_CHANGED");
  for (const review of outputReviews) verifyDispatch(row(review.verdict));
  for (const [ref, bytes] of buffers) await publishVerified(join(store.root, ref), bytes, reconciling);
}

function allowedArtifacts(stem: string) {
  return new Set(["prompts", "shotlist", "scene-policy-report"].map(k => stem + "." + k + ".json"));
}

function resultArtifacts(result: Row, stem: string) {
  const allowed = allowedArtifacts(stem);
  const written = new Map<string, string>();
  for (const [ref, sha256] of Object.entries(row(result.written))) {
    check(allowed.has(ref) && hash(sha256), "ARTIFACT");
    written.set(ref, sha256);
  }
  return written;
}

// Both live completion and recovery apply exactly the same evidence and CAS checks.
async function finishResult(final: Recovery, bytes: Buffer, claim: Buffer, written: Map<string, string>, reconciling: boolean) {
  const { continuationDir: dir, prior, binding } = final;
  const result = parse(bytes), output = row(result.output), failed = output.success === false;
  check(equal(resultArtifacts(result, final.stem), written), "ARTIFACT_CHANGED");
  const next = await verifyStep(output, digest(json(output)), binding, failed ? row(result.outcome).errorClass : undefined, final.point);
  let failure: { errorClass: string; errorMsg: string } | undefined;
  if (next) {
    const { status, errorClass, errorMsg } = row(result.outcome);
    check(failed && status === "failed" && !written.size && typeof errorClass === "string" && errorClass
      && errorClass !== "RECEIPT_UNVERIFIED" && typeof errorMsg === "string" && errorMsg.trim()
      && (!output.insightInterruption || errorClass === "LOCAL_PREPARATION_FAILED" || errorClass === "PRODUCTION_PROVIDER_REFUSED"
        || errorClass === "PRODUCTION_FUSION_INVALID"), "OUTCOME");
    failure = { errorClass, errorMsg };
    if (reconciling) await publishVerified(join(dir, "failure.json"), bytes, true);
  } else {
    check(!failed && (!result.outcome || row(result.outcome).status === "done"), "OUTCOME");
    await absent(join(dir, "failure.json"));
    await handoff(output, final, written, reconciling);
  }
  check((await read(join(dir, "claim.json"))).equals(claim)
    && (await read(join(dir, "result.json"))).equals(bytes)
    && (!failed || (await read(join(dir, "failure.json"))).equals(bytes)), "RESULT_CHANGED");
  const receipt = await commitG3ContinuedStage({ ...binding.identity, stageRunId: prior.id,
    expectedOutputSha256: prior.output_sha256, output },
    { inputSha256: final.inputSha256, sourceDecisionId: final.failure.decisionId, failure });
  return { output, receipt };
}

/** Administrative reconciliation of a billed-work interruption. The caller
 * runs in the original private host, never over a client RPC. An independent
 * pin must match the task journal and its exact, retained balance refusal.
 * This path writes a FAILED result only. It cannot grant G4, G6 or dispatch. */
export async function recordMarketingProviderRefusal(scope: Scope, input: G3ResumeInput & {
  expectedOutputSha256: string; expectedStageRunId: string;
  task: string; journalPath: string; decisionSha256: string; failurePath: string;
  claimSha256: string; exceptionSha256: string; nativeSha256: string; reportSha256: string;
  commit: boolean;
}) {
  const { projectId, expectedAttempt: attempt, expectedRunId: runId, operatorId, expectedOutputSha256: source } = input;
  check(archiveEnabled() && [scope.tenantId, scope.workspaceId, projectId, runId, operatorId, input.expectedStageRunId, input.task].every(component)
    && operatorId !== "GUEST" && Number.isSafeInteger(attempt) && attempt > 0 && [source, input.decisionSha256, input.claimSha256,
      input.exceptionSha256, input.nativeSha256, input.reportSha256].every(hash), "INPUT");
  const lease = await acquireProjectLease(scope, projectId);
  check(lease, "BUSY");
  try {
    const identity = { scope, projectId, runId, attempt, operatorId, lease };
    const root = await realpath(archiveWorkDir());
    const dir = join(root, "workspaces", scope.workspaceId, "gates", projectId, "attempt-" + attempt, "g3-continuation", source);
    const claimBytes = await read(join(dir, "claim.json")), claim = parse(claimBytes);
    const exception = await read(join(dir, "exception.json")), error = parse(exception);
    const report = await read(join(dir, "G4_PRD.md"));
    const journal = await read(input.journalPath, 32 * 1024 * 1024), failure = await read(input.failurePath, 4096);
    const raw = new TextDecoder("utf8", { fatal: true }).decode(journal);
    const lines = raw.split("\n");
    check(lines.pop() === "" && lines.length > 3, "REFUSAL_JOURNAL");
    const events = lines.map(line => parse(Buffer.from(line)));
    const { type, ...decision } = events.at(-1)!;
    const frozen = events.at(-2)!, reserve = events.at(-3)!, code = parse(failure);
    check(type === "retain-deepseek-402" && decision.schema === "workloom.retain-deepseek-402/v1"
      && decision.task === input.task && events[0]?.task === input.task && decision.operatorUid === process.getuid?.()
      && digest(Buffer.from(JSON.stringify(decision))) === input.decisionSha256
      && decision.journalSha256 === digest(Buffer.from(lines.slice(0,-1).join("\n") + "\n"))
      && frozen.type === "freeze" && frozen.hash === decision.hash && frozen.reason === "BUDGET_TEXT_INSUFFICIENT_BALANCE"
      && reserve.type === "reserve" && reserve.hash === decision.hash && hash(decision.hash)
      && reserve.wireSha256 === decision.wireSha256 && hash(decision.wireSha256)
      && row(reserve.claim).kind === "llm" && row(reserve.claim).microCny === decision.maxMicroCny
      && Number.isSafeInteger(decision.maxMicroCny) && Number(decision.maxMicroCny) > 0
      && code.status === 402 && code.providerErrorCode === "insufficient_balance_error" && code.code === "BUDGET_UPSTREAM_HTTP_UNVERIFIED"
      && decision.failureSha256 === digest(failure) && Number(decision.balanceCny) > 0, "REFUSAL_JOURNAL");
    const old = await readG3ContinuationCandidate(identity, true);
    const saved = await recover(identity, claimBytes);
    check(equal(saved.prior, old) && old.output_sha256 === source && old.id === input.expectedStageRunId
      && saved.continuationDir === dir && saved.point.resumeGate === "G4_PRD"
      && saved.point.passedGates.length === 3 && digest(claimBytes) === input.claimSha256
      && digest(exception) === input.exceptionSha256 && digest(report) === input.reportSha256
      && equal(claim.previousFailure, saved.failure) && claim.resumeGate === "G4_PRD" && claim.inputSha256 === saved.inputSha256
      && claim.tenantId === scope.tenantId && claim.workspaceId === scope.workspaceId
      && Object.entries({ stageId: "preproduction", stageRunId: old.id, projectId, operatorId, attempt, runId, continued: true })
        .every(([key,value]) => claim[key] === value && error[key] === value)
      && typeof error.message === "string" && error.message.startsWith("PRD_PRODUCTION_MODEL_UNVERIFIED: PromptFusionAgent ")
      && equal(error.artifacts, {}) && Date.parse(String(claim.claimedAt)) <= Number(reserve.at)
      && Number(reserve.at) <= Number(frozen.at) && Number(frozen.at) <= Date.parse(String(error.failedAt))
      && Date.parse(String(error.failedAt)) - Number(frozen.at) < 120_000
      && Date.parse(String(error.failedAt)) <= Number(decision.at), "REFUSAL_SCOPE");
    for (const file of ["result.json", "failure.json", "G6_PROMPT.md", "G7_FINAL.md", "prompt-quality", "render-eligibility.json"]) {
      await absent(join(dir, file));
    }
    const snapshots = await nativeArtifacts(dir);
    check(sha256Json(snapshots) === input.nativeSha256, "REFUSAL_DRAFT");
    const errorMsg = "文字服务在提示词融合阶段明确拒绝新请求。保留该笔费用上界，原 G4 只有草稿和本机记录，须用当前原件重新独立核验制作规格后再继续。";
    const output = {
      success: false, degraded: false, resumed: true, failureMessage: errorMsg,
      productionEvidence: { ...row(saved.previousOutput.productionEvidence), gates: saved.point.passedGates },
      insightContinuation: lineage(saved.binding, saved.point), insightArtifacts: snapshots,
      insightInterruption: { gate: "G4_PRD", dispatchOutcome: "provider-refused",
        reportSha256: input.reportSha256, refusalSha256: decision.hash },
      providerRecovery: { status: 402, code: code.providerErrorCode, requestHash: decision.hash,
        taskHoldPreserved: true, journalSha256: digest(journal), failureSha256: digest(failure),
        claimSha256: digest(claimBytes), exceptionSha256: digest(exception) },
    };
    const outcome = { status: "failed", errorClass: "PRODUCTION_PROVIDER_REFUSED", errorMsg };
    const bytes = json({ output, outcome, written: {} });
    const next = await verifyStep(output, digest(json(output)), saved.binding, outcome.errorClass, saved.point);
    check(next?.resumeGate === "G4_PRD" && equal(next.passedGates, saved.point.passedGates), "REFUSAL_SCOPE");
    const result = { projectId, runId, attempt, sourceOutputSha256: source, next: next.resumeGate,
      outputSha256: next.outputSha256, previousGates: next.passedGates.map(g => g.gate) };
    if (input.commit === false) return { ...result, committed: false };
    check(input.commit === true && (await read(input.journalPath, 32 * 1024 * 1024)).equals(journal)
      && (await read(input.failurePath, 4096)).equals(failure), "REFUSAL_CHANGED");
    await bindG3Result(identity, { stageRunId: old.id, sourceOutputSha256: source, inputSha256: saved.inputSha256,
      claimSha256: digest(claimBytes), resultSha256: digest(bytes) }, "record");
    await publish(join(dir, "result.json"), bytes);
    await publish(join(dir, "failure.json"), bytes);
    const { receipt } = await finishResult(saved, bytes, claimBytes, new Map(), false);
    check(receipt.outputSha256 === next.outputSha256, "REFUSAL_CHANGED");
    return { ...result, committed: true };
  } finally { await lease.release(); }
}

/** Reconcile a stopped host with fully settled model calls and an explicit
 * local rejection of a degraded card. This never infers a review from a draft.
 * The private operator supplies independently checked byte digests. */
export async function recordMarketingFusionFailure(scope: Scope, input: G3ResumeInput & {
  expectedOutputSha256: string; expectedStageRunId: string;
  task: string; journalPath: string; journalSha256: string; diagnosticSha256: string;
  claimSha256: string; exceptionSha256: string; nativeSha256: string; reportSha256: string; commit: boolean;
}) {
  const { projectId, expectedRunId: runId, expectedAttempt: attempt, operatorId, expectedOutputSha256: source } = input;
  check(archiveEnabled() && [scope.tenantId, scope.workspaceId, projectId, runId, operatorId, input.expectedStageRunId, input.task].every(component)
    && operatorId !== "GUEST" && Number.isSafeInteger(attempt) && attempt > 0 && [source, input.journalSha256, input.diagnosticSha256,
      input.claimSha256, input.exceptionSha256, input.nativeSha256, input.reportSha256].every(hash), "INPUT");
  const lease = await acquireProjectLease(scope, projectId);
  check(lease, "BUSY");
  try {
    const identity = { scope, projectId, runId, attempt, operatorId, lease };
    const root = await realpath(archiveWorkDir());
    const dir = join(root, "workspaces", scope.workspaceId, "gates", projectId, "attempt-" + attempt, "g3-continuation", source);
    const claimBytes = await read(join(dir, "claim.json")), claim = parse(claimBytes);
    const exception = await read(join(dir, "exception.json")), error = parse(exception);
    const old = await readG3ContinuationCandidate(identity, true);
    const saved = await recover(identity, claimBytes);
    const start = Date.parse(String(claim.claimedAt)), end = Date.parse(String(error.failedAt));
    const skill = error.message === "SKILL_SELECTION_INVALID: Phase3 未通过，拒绝规则恢复/提示词重建后的出片";
    const replay = saved.point.resumeGate === "G6_PROMPT";
    const reportDir = replay ? reportDirectory(saved.point.passedGates[3]!, saved.binding.gateDir) : dir;
    check(equal(saved.prior, old) && old.output_sha256 === source && old.id === input.expectedStageRunId
      && saved.continuationDir === dir && saved.point.resumeGate !== "G7_FINAL"
      && (!replay || saved.point.g4ApprovalSha256 && saved.point.passedGates.length === 4
        && saved.point.gates.length === 4 && saved.previousOutput.insightInterruption !== undefined)
      && digest(claimBytes) === input.claimSha256 && digest(exception) === input.exceptionSha256
      && digest(await read(join(reportDir, "G4_PRD.md"))) === input.reportSha256
      && equal(claim.previousFailure, saved.failure) && claim.resumeGate === saved.point.resumeGate && claim.inputSha256 === saved.inputSha256
      && claim.tenantId === scope.tenantId && claim.workspaceId === scope.workspaceId
      && Object.entries({ stageId: "preproduction", stageRunId: old.id, projectId, operatorId, attempt, runId, continued: true })
        .every(([key,value]) => claim[key] === value && error[key] === value)
      && (skill || error.message === "PHASE3_FUSION_UNVERIFIED: Phase3 未通过，拒绝规则恢复/提示词重建后的出片")
      && equal(error.artifacts, {}) && start <= end, "FUSION_SCOPE");
    const diagnostic = join(saved.store.root, "logs", "preproduction.jsonl");
    const journal = await read(input.journalPath, 32 * 1024 * 1024), log = await read(diagnostic, 32 * 1024 * 1024);
    const records = (data: Buffer) => {
      const lines = new TextDecoder("utf8", { fatal: true }).decode(data).split("\n");
      check(lines.pop() === "", "FUSION_LINES");
      return lines.map(line => parse(Buffer.from(line)));
    };
    const match = records(log).filter(e => e.stage === "preproduction" && e.attempt === attempt
      && start <= Date.parse(String(e.ts)) && Date.parse(String(e.ts)) <= end && typeof e.msg === "string"
      && (skill ? /^\[PROMPT-FUSION-FAIL\] \[Phase3-PromptFusion\] SKILL_SELECTION_INVALID: 技能选择包含未知\/重复技能或缺依据(?: \[shot=[1-9]\d{0,5} pick=[12] candidate=[0-8] ref=[0-9a-f]{12} issue=(?:unknown-file|missing-file|missing-reason|duplicate-file|duplicate-operation)\])?$/u.test(e.msg)
        : /^\[PROMPT-FUSION-FAIL\] \[Phase3-PromptFusion\] PHASE3_FUSION_UNVERIFIED: 融合镜头合同无效：index=\d+ expected=([\w.:-]+) actual=\1 prompt=present degraded=true explicitDegradation=true$/u.test(e.msg)));
    const ledger = records(journal);
    check(digest(journal) === input.journalSha256 && digest(log) === input.diagnosticSha256 && match.length === 1
      && ledger[0]?.type === "open" && ledger[0].task === input.task && ledger[0].schema === "workloom.provider-budget-wal/v2", "FUSION_LEDGER");
    const first = ledger.findIndex(e => Number(e.at) >= start);
    check(first > 0 && ledger.slice(0, first).every(e => Number.isSafeInteger(e.at) && Number(e.at) < start), "FUSION_LEDGER");
    const calls = ledger.slice(first);
    const seen = new Set<string>();
    let time = start;
    for (let i = 0; i < calls.length; i += 2) {
      const reserve = calls[i]!, settle = calls[i + 1];
      check(reserve.type === "reserve" && hash(reserve.hash) && !seen.has(reserve.hash) && hash(reserve.wireSha256)
        && row(reserve.claim).kind === "llm" && settle?.type === "settle" && settle.hash === reserve.hash
        && row(settle.usage).kind === "llm" && Number.isSafeInteger(row(settle.usage).microCny)
        && Number(row(settle.usage).microCny) >= 0 && Number(row(settle.usage).microCny) <= Number(row(reserve.claim).microCny)
        && Number.isSafeInteger(reserve.at) && Number.isSafeInteger(settle.at)
        && time <= Number(reserve.at) && Number(reserve.at) <= Number(settle.at) && Number(settle.at) <= end, "FUSION_UNSETTLED");
      seen.add(reserve.hash);
      time = Number(settle.at);
    }
    for (const name of ["result.json", "failure.json", "G6_PROMPT.md", "G7_FINAL.md", "prompt-quality", "render-eligibility.json"]) {
      await absent(join(dir, name));
    }
    const snapshots = await nativeArtifacts(dir);
    check(sha256Json(snapshots) === input.nativeSha256 && seen.size > 0, "FUSION_DRAFT");
    const hasReceipt = (await readdir(dir)).includes(g4Receipt);
    check(!replay || !hasReceipt, "G4_DUPLICATE");
    const approval = hasReceipt ? await verifyMarketingG4(saved.binding, dir, source, snapshots) : undefined;
    const g4ApprovalSha256 = approval?.approvalSha256 ?? saved.point.g4ApprovalSha256;
    const gates = approval?.gates ?? saved.point.passedGates;
    check(g4ApprovalSha256 ? gates.length === 4 && row(gates[3]!.autoApproval).artifactSha256 === input.reportSha256
      : saved.point.resumeGate === "G4_PRD" && gates.length === 3, "FUSION_SCOPE");
    const errorMsg = (skill ? "本次文字调用已结算，融合前的技能选择未通过本地校验。"
      : "本次文字调用已结算，单镜字段缺失导致本地融合校验拒绝降级稿。")
      + (g4ApprovalSha256 ? "保留已签收的 G4，继续准备镜头，仍须通过 G6 和 G7。"
        : "保留同轮剧本及可核验的单镜草稿，重新独立审核原 G4，缺失镜头必须按原分场生成完整结构。");
    const output = {
      success: false, degraded: false, resumed: true, failureMessage: errorMsg,
      productionEvidence: { ...row(saved.previousOutput.productionEvidence), gates },
      insightContinuation: lineage(saved.binding, saved.point), insightArtifacts: snapshots,
      ...(g4ApprovalSha256 ? { g4ApprovalSha256 } : {}),
      insightInterruption: g4ApprovalSha256 ? { gate: "G6_PROMPT", dispatchOutcome: "not-dispatched" }
        : { gate: "G4_PRD", dispatchOutcome: "fusion-invalid",
        reportSha256: input.reportSha256, exceptionSha256: input.exceptionSha256 },
      fusionRecovery: { settlements: seen.size, journalSha256: input.journalSha256, diagnosticSha256: input.diagnosticSha256,
        ...(g4ApprovalSha256 ? { reportSha256: input.reportSha256 } : {}),
        claimSha256: input.claimSha256, exceptionSha256: input.exceptionSha256 },
    };
    const outcome = { status: "failed", errorClass: "PRODUCTION_FUSION_INVALID", errorMsg };
    const bytes = json({ output, outcome, written: {} });
    const next = await verifyStep(output, digest(json(output)), saved.binding, outcome.errorClass, saved.point);
    check(next?.resumeGate === (g4ApprovalSha256 ? "G6_PROMPT" : "G4_PRD") && equal(next.passedGates, gates), "FUSION_SCOPE");
    const result = { projectId, runId, attempt, sourceOutputSha256: source, next: next.resumeGate,
      outputSha256: next.outputSha256, previousGates: next.passedGates.map(g => g.gate), settlements: seen.size };
    if (input.commit === false) return { ...result, committed: false };
    check(input.commit === true && (await read(input.journalPath, 32 * 1024 * 1024)).equals(journal)
      && (await read(diagnostic, 32 * 1024 * 1024)).equals(log) && (await read(join(dir, "claim.json"))).equals(claimBytes)
      && equal(snapshots, await nativeArtifacts(dir)), "FUSION_CHANGED");
    await bindG3Result(identity, { stageRunId: old.id, sourceOutputSha256: source, inputSha256: saved.inputSha256,
      claimSha256: digest(claimBytes), resultSha256: digest(bytes) }, "record");
    await publish(join(dir, "result.json"), bytes);
    await publish(join(dir, "failure.json"), bytes);
    const { receipt } = await finishResult(saved, bytes, claimBytes, new Map(), false);
    check(receipt.outputSha256 === next.outputSha256, "FUSION_CHANGED");
    return { ...result, committed: true };
  } finally { await lease.release(); }
}

/** Commit-only recovery. No stage callback, model, generation, retry or new attempt. */
export async function reconcileG3Result(scope: Scope, input: G3ResumeInput & { expectedOutputSha256: string }) {
  const { projectId, expectedRunId: runId, expectedAttempt: attempt, operatorId, expectedOutputSha256: source } = input;
  check(archiveEnabled() && [scope.tenantId, scope.workspaceId, projectId, runId, operatorId].every(component)
    && Number.isSafeInteger(attempt) && attempt > 0 && operatorId !== "GUEST" && hash(source), "INPUT");
  const tenant = { tenantId: scope.tenantId, workspaceId: scope.workspaceId };
  const lease = await acquireProjectLease(tenant, projectId);
  check(lease, "BUSY");
  try {
    const identity = { scope: tenant, projectId, runId, attempt, operatorId, lease };
    const prior = await readG3ContinuationCandidate(identity);
    check(prior.output_sha256 === source && component(prior.id), "STALE");
    const root = await realpath(archiveWorkDir()), stem = "stages/preproduction/attempt-" + attempt;
    const dir = join(root, "workspaces", tenant.workspaceId, "gates", projectId, "attempt-" + attempt, "g3-continuation", source);
    const claim = await read(join(dir, "claim.json")), bytes = await read(join(dir, "result.json"));
    const inputSha256 = digest(await read(join(root, "archive", tenant.workspaceId, projectId, stem + ".input.json")));
    await bindG3Result(identity, { stageRunId: prior.id, sourceOutputSha256: source,
      inputSha256, claimSha256: digest(claim), resultSha256: digest(bytes) }, "verify");
    const written = resultArtifacts(parse(bytes), stem);
    const saved = await recover(identity, claim, written);
    check(equal(saved.prior, prior) && saved.inputSha256 === inputSha256 && saved.continuationDir === dir, "STALE");
    const { output, receipt } = await finishResult(saved, bytes, claim, written, true);
    return { kind: "reconciled" as const, stage: "preproduction" as const, projectId, runId, attempt,
      sourceOutputSha256: source, outputSha256: receipt.outputSha256, success: output.success === true };
  } finally { await lease.release(); }
}

function stageAdapter(identity: Identity, saved: Recovery): Runner {
  let active: StageContext | null = null, used = false;
  const { projectId, attempt, runId, operatorId } = identity;
  const { store, stem, continuationDir: dir, prior } = saved;
  const scope = { stageId: "preproduction", projectId, attempt, runId, operatorId, stageRunId: prior.id, continued: true };
  const local = (file: string, data: unknown) => publish(join(dir, file), json(data));
  const allowed = allowedArtifacts(stem);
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
  const reload = async (claim?: Buffer) => {
    const current = await recover(identity, claim);
    check(equal(current.prior, prior) && current.inputSha256 === saved.inputSha256 && current.continuationDir === dir
      && equal(current.point, saved.point) && equal(current.request, saved.request), "STALE");
    return current;
  };
  return {
    currentContext: () => active,
    async run(stageId, input, fn) {
      check(stageId === scope.stageId && !used, "ALREADY_CLAIMED");
      used = true;
      const current = await reload();
      const proposed = typeof input === "function" ? input(ctx) : input;
      check(equal(parse(json(proposed)), current.stageInput), "INPUT_CHANGED");
      const parent = dirname(dir);
      check(await realpath(dirname(parent)) === dirname(parent), "PATH");
      await mkdir(parent, { mode: 0o700, recursive: true });
      check(await realpath(parent) === parent, "PATH");
      await syncDir(dirname(parent));
      await mkdir(dir, { mode: 0o700 });
      try {
        await syncDir(parent);
        const claim = json({ ...scope, ...identity.scope, inputSha256: current.inputSha256, resumeGate: current.point.resumeGate,
          previousFailure: current.failure, claimedAt: new Date().toISOString() });
        await publish(join(dir, "claim.json"), claim);
        active = ctx;
        const result = await fn(ctx);
        active = null;
        const bytes = json({ ...result, output: { ...result.output, insightArtifacts: await nativeArtifacts(dir) },
          written: Object.fromEntries(written) });
        // Commit the worker's in-memory hashes independently before exposing
        // the result file. No later reader can mint a receipt from disk.
        await bindG3Result(identity, { stageRunId: prior.id, sourceOutputSha256: prior.output_sha256,
          inputSha256: current.inputSha256, claimSha256: digest(claim), resultSha256: digest(bytes) }, "record");
        await publish(join(dir, "result.json"), bytes);
        if (row(parse(bytes).output).success === false) await publish(join(dir, "failure.json"), bytes);
        const final = await reload(claim);
        return (await finishResult(final, bytes, claim, written, false)).output;
      } catch (error) {
        // No automatic replay: without a durable verified outcome even a timeout
        // may conceal a real review. The unique claim remains a hard barrier.
        try {
          await local("exception.json", { ...scope, failedAt: new Date().toISOString(), errorClass: classifyError(error),
            message: error instanceof Error ? error.message : String(error), artifacts: Object.fromEntries(written) });
        } catch (cause) { throw new AggregateError([error, cause], "G3_RESUME_FAILURE_ARCHIVE"); }
        throw error;
      } finally { active = null; }
    },
  };
}

/** The worker owns the acquired project lease until the same run has settled. */
export async function prepareG3Resume(scope: Scope, input: G3ResumeInput): Promise<G3ResumeContext> {
  const { projectId, expectedRunId: runId, expectedAttempt: attempt, operatorId } = input;
  check(archiveEnabled() && [scope.tenantId, scope.workspaceId, projectId, runId, operatorId].every(component)
    && Number.isSafeInteger(attempt) && attempt > 0 && operatorId !== "GUEST", "INPUT");
  const tenant = { tenantId: scope.tenantId, workspaceId: scope.workspaceId };
  const lease = await acquireProjectLease(tenant, projectId);
  check(lease, "BUSY");
  try {
    const identity = { scope: tenant, projectId, runId, attempt, operatorId, lease };
    const saved = await recover(identity);
    const { request, point, marketing, previousOutput, failure, continuationDir } = saved;
    return { kind: "marketing-g3", lease, projectId, runId, attempt, stageRunId: saved.prior.id, request, marketing,
      gates: point.gates, passedGates: point.passedGates, resumeGate: point.resumeGate,
      ...(saved.fusionHistory.length ? { fusionHistory: saved.fusionHistory } : {}),
      evidence: row(previousOutput.productionEvidence), previousOutput, failure, continuationDir, runner: stageAdapter(identity, saved) };
  } catch (error) {
    try { await lease.release(); }
    catch (releaseError) { throw new AggregateError([error, releaseError], "G3_RESUME_RELEASE_FAILED"); }
    throw error;
  }
}
