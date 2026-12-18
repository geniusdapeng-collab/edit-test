/** Read-only, local projection. Only the producer checks the full review chain and grants a continuation. */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const id = key => typeof key === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(key) && !key.includes("..");
const ordered = ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"];
const labels = new Map([
  ["G1_DOSSIER", "商品事实"], ["G2_THEME", "主题创意"], ["G3_INSIGHT", "需求与场景"],
  ["G4_PRD", "制作规格"], ["G5_PORTRAIT", "定妆照"], ["G6_PROMPT", "逐镜提示词"], ["G7_FINAL", "前期终审"],
]);

const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const fingerprint = input => sha(JSON.stringify(input, (_key, value) => record(value)
  ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value));
const present = file => lstatSync(file, { throwIfNoEntry: false });
const owned = stat => stat.uid === process.getuid?.() && !(stat.mode & 0o077);
function check(ok) { if (!ok) throw new Error("CHECKPOINT_EVIDENCE_INVALID"); }

function read(file, limit, privateFile = true) {
  check(realpathSync(file) === file);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= limit && (!privateFile || owned(stat)));
    const bytes = readFileSync(fd);
    const current = lstatSync(file);
    check(bytes.length === stat.size && current.size === stat.size && current.nlink === 1 && current.ino === stat.ino
      && current.dev === stat.dev && (!privateFile || owned(current)) && realpathSync(file) === file);
    return bytes;
  } finally { closeSync(fd); }
}

const parse = bytes => JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
function pinnedJson(file, digest) {
  const bytes = read(file, 16_000_000, false);
  check(hash(digest) && sha(bytes) === digest);
  return parse(bytes);
}

// A local checksum is only a consistency check. No native snapshot, claim
// or CLI acknowledgement can add to the gates in the service-pinned output.
function nativeProgress(dir, scope) {
  const root = join(dir, "native");
  check(realpathSync(root) === root && lstatSync(root).isDirectory() && owned(lstatSync(root)));
  const files = new Set(readdirSync(root));
  const names = [...files].filter(name => name.endsWith(".json"));
  check(files.size === names.length * 2 && names.every(name => files.has(name + ".sha256")
    && /^(?:(?:theme|discovery|requirements|G3|prd|G4|script|blueprint|production)-1|fusion-(?:[1-9]\d*|input-[a-f0-9]{64}))\.json$/u.test(name)));
  let remaining = 128 * 1024 * 1024;
  const snapshot = name => {
    const path = join(root, name);
    const bytes = read(path, Math.min(remaining, 32 * 1024 * 1024));
    remaining -= bytes.length;
    check(read(path + ".sha256", 65).equals(Buffer.from(sha(bytes) + "\n")));
    return parse(bytes);
  };
  const g4 = snapshot("G4-1.json"), script = snapshot("script-1.json");
  check(g4?.approved === true && !g4.fatal && isDeepStrictEqual(g4.prd?._workloomPrdAuthority?.scope, scope)
    && script?.degraded === false && !script._degraded && script.report?.adaptation_status === "success"
    && Array.isArray(script.adapted?.scenes) && script.adapted.scenes.length > 0
    && script.report.scenes_count === script.adapted.scenes.length
    && isDeepStrictEqual(script.userIntent?.metadata?._prd, g4.prd));
  const ids = new Set();
  let batch;
  for (const name of names) {
    if (name === "G4-1.json" || name === "script-1.json") continue;
    const data = snapshot(name);
    check(record(data));
    if (!name.startsWith("fusion-")) continue;
    const { key, result, resultSha256 } = data;
    if (name.startsWith("fusion-input-")) {
      check(key?.schemaVersion === "workloom.marketing-fusion-input/v1" && id(key.agent)
        && key.scopeSha256 === fingerprint(scope) && [key.modelSha256, key.requestSha256, data.receiptSha256].every(hash)
        && record(data.data) && name === "fusion-input-" + fingerprint(key) + ".json"
        && fingerprint([key, data.data, data.receiptSha256]) === data.bindingSha256);
      continue;
    }
    const receipts = data.proof?.receipts ?? data.receipts;
    const position = Number(name.slice(7, -5));
    const current = key?.schemaVersion === "workloom.marketing-fusion/v2";
    check((current || key?.schemaVersion === "workloom.marketing-fusion/v1") && Number.isSafeInteger(position)
      && key.position === position && id(key.shotId) && !ids.has(key.shotId) && hash(key.shotSha256)
      && result?.degraded === false && !result.receiptUnverified && (result.shotId ?? result.shot_id) === key.shotId
      && (result.shot_id === undefined || result.shot_id === key.shotId)
      && Array.isArray(receipts) && receipts.length && receipts.every(hash)
      && hash(resultSha256) && fingerprint(result) === resultSha256);
    if (current) {
      check(key.scopeSha256 === fingerprint(scope)
        && [key.modelSha256, key.policySha256, key.blueprintSha256, key.neighborSha256].every(hash)
        && data.proof?.primary === receipts[0] && fingerprint([key, resultSha256, data.proof]) === data.bindingSha256);
    } else {
      batch ??= key;
      check(hash(key.blueprintHash) && hash(key.order) && key.blueprintHash === batch.blueprintHash && key.order === batch.order);
    }
    ids.add(key.shotId);
  }
  return { beforeGate: "G6_PROMPT", nativeG4Observed: true, scriptObserved: true, visibleFusionShots: ids.size };
}

// Find only the successor of the exact failed output. An existing claim is
// a barrier to dispatch even if the CLI receipt was lost. Only the server
// can authenticate a result against its separately persisted receipt.
function continuationStatus({ root, archive, stage, output, info, acknowledged }) {
  const { tenantId, workspaceId, projectId, runId, attempt } = output.productionEvidence;
  const scope = { tenantId, workspaceId, projectId, runId, attempt };
  const source = info.outputSha256;
  let dir = root;
  for (const component of ["workspaces", workspaceId, "gates", projectId, "attempt-" + attempt, "g3-continuation", source]) {
    dir = join(dir, component);
    const stat = present(dir);
    if (!stat) {
      check(!acknowledged);
      return null;
    }
    check(stat.isDirectory() && realpathSync(dir) === dir && stat.uid === process.getuid?.()
      && !(stat.mode & 0o022) && (component !== source || owned(stat)));
  }
  const claim = parse(read(join(dir, "claim.json"), 8_000_000));
  const previous = claim?.previousFailure;
  const rejected = output.productionEvidence.gates.find(g => !g.approved);
  const decision = info.cause === "report" ? "report-" + source
    : output.insightInterruption?.dispatchOutcome === "provider-refused" ? "refused-" + source
    : stage.errorClass === "PRODUCTION_FUSION_INVALID" ? "fusion-" + source
    : output.insightInterruption ? "local-" + source : rejected?.decisionId ?? rejected?.autoApproval?.evidenceDigest;
  check(id(decision) && claim?.stageId === "preproduction" && claim.continued === true && claim.resumeGate === info.gate
    && Object.entries(scope).every(([key, value]) => claim[key] === value) && id(claim.operatorId) && id(claim.stageRunId)
    && (!output.insightContinuation || output.insightContinuation.stageRunId === claim.stageRunId)
    && previous?.outputSha256 === source && previous.decisionId === decision && previous.errorClass === stage.errorClass);
  const bytes = read(join(archive.archiveRoot, "stages/preproduction/attempt-" + attempt + ".input.json"), 8_000_000);
  check(hash(claim.inputSha256) && sha(bytes) === claim.inputSha256);
  const input = parse(bytes);
  check(input?.stageId === "preproduction" && input.attempt === attempt && input.input?.pipelineKind === "marketing"
    && input.input.isMarketing === true && isDeepStrictEqual(input.input.resumeSnapshot?.scope, { tenantId, workspaceId, projectId, runId }));
  const resultPath = join(dir, "result.json");
  if (present(resultPath)) {
    const candidate = parse(read(resultPath, 8_000_000))?.output;
    const proof = candidate?.productionEvidence;
    check(typeof candidate?.success === "boolean" && proof?.issuer === "workloom.studio-worker"
      && proof.schemaVersion === "workloom.preproduction-authority/v1" && proof.pipelineKind === "marketing"
      && Object.entries(scope).every(([key, value]) => proof[key] === value)
      && isDeepStrictEqual(candidate.insightContinuation, { runId, attempt, stageRunId: claim.stageRunId,
        sourceOutputSha256: source, sourceDecisionId: decision }));
    return { status: "result-present" };
  }
  check(!present(join(dir, "failure.json")));
  const exceptionPath = join(dir, "exception.json");
  if (!present(exceptionPath)) return { status: "result-missing" };
  const exception = parse(read(exceptionPath, 8_000_000));
  check(["projectId", "runId", "attempt", "stageId", "operatorId", "stageRunId", "continued"].every(k => exception?.[k] === claim[k])
    && ["tenantId", "workspaceId"].every(k => exception[k] === undefined || exception[k] === scope[k])
    && typeof claim.claimedAt === "string" && typeof exception.failedAt === "string"
    && Date.parse(exception.failedAt) >= Date.parse(claim.claimedAt));
  const interrupted = { status: "exception", resultMissing: true };
  if (!["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT"].includes(info.gate)
    || ["G6_PROMPT.md", "G7_FINAL.md", "prompt-quality", "render-eligibility.json"].some(name => present(join(dir, name)))
    || !present(join(dir, "native"))) return interrupted;
  const progress = nativeProgress(dir, scope);
  check(!present(resultPath));
  return { ...interrupted, ...progress };
}

function uncertainReview(gate, gateDir) {
  if (gate.dispatchEvidence?.receiptUnverified === true || gate.autoApproval?.checks?.some(
    check => check?.status === "failed" && check.repairClass === "reconcile")) return true;
  const evidence = gate.promptQuality?.evidence;
  if (gate.gate !== "G6_PROMPT" || !evidence) return false;
  const file = evidence.semanticReportPath;
  // A continuation has its own report, but it may never escape this exact attempt directory.
  if (typeof file !== "string" || !file.startsWith(gateDir + "/") || !file.endsWith("/prompt-quality/semantic-quality-report.json")
    || file.includes("..") || !gate.evidence?.some(item => item.path === file && item.sha256 === evidence.sha256?.semanticReport)) return true;
  const report = pinnedJson(file, evidence.sha256?.semanticReport);
  return !Array.isArray(report?.shotOutcomes) || !report.shotOutcomes.length ||
    report.shotOutcomes.some(shot => !shot || shot.status === "unknown_receipt" || shot.nextAction === "reconcile");
}

// Local hints must not encourage a POST for missing or replaced originals.
// Studio still verifies the independently registered result and full review chain.
function checkReportOriginals(output, gateDir) {
  // Keep this read-only projection usable without a TypeScript loader.
  // Match the specific legacy writer failure in isMarketingReportInterruption.
  const { projectId, runId, attempt, gates } = output.productionEvidence;
  const message = "Cannot read properties of undefined (reading 'title')";
  const failure = output.failures?.[0], confirmation = output.vendorConfirmations?.preproduction;
  check(output.degraded === false && output.resumed === true && !output.receiptUnverified && !output.promptContinuation
    && !output.promptsRef && !output.cliShotlistRef && !output.marketingFactsRef && !output.shotlistRef && !output.scenePolicyReportRef
    && Array.isArray(output.modelCallOutcomes) && output.modelCallOutcomes.every(c => c?.dispatchOutcome === "verified-complete")
    && Array.isArray(output.failures) && output.failures.length === 1 && failure?.stage === "HYPERREALITY_SYSTEM"
    && output.failureMessage === message && failure.message === message && typeof failure.stack === "string");
  const [error, frame] = failure.stack.split(/\r?\n/u, 3);
  check(error === "TypeError: " + message && typeof frame === "string"
    && /^\s+at HyperrealitySystem\._generateFinalReport \(.+\/vendor\/supermickey\/hyperreality-system\/index\.js:\d+:\d+\)$/u.test(frame));
  check(gates.length === 7 && gates[4].gate === "G5_PORTRAIT" && gates.every((gate, i) =>
    gate.approved && gate.degraded === false && (i === 4
      ? gate.status === "not_applicable" && gate.via === "deterministic" && gate.basis === "no-characters-or-products"
      : gate.status === "passed" && gate.autoApproval?.outcome === "passed")));
  const prior = output.insightContinuation;
  check(prior.runId === runId && prior.attempt === attempt && id(prior.stageRunId)
    && id(prior.sourceDecisionId) && hash(prior.sourceOutputSha256));
  const dir = join(gateDir, "g3-continuation", prior.sourceOutputSha256);
  const [g6, g7] = gates.slice(5);
  check(g6.promptQuality?.g6Eligible === true && g7.via === "deterministic" && g7.renderEligibility?.eligible === true
    && confirmation?.approved === true && !confirmation.fatal && typeof confirmation.report === "string"
    && confirmation.report.trim() && sha(confirmation.report) === g7.autoApproval.artifactSha256);
  const quality = g6.promptQuality.evidence;
  // G6 may have been retained from the initial attempt or a prior continuation.
  const g6Dir = dirname(dirname(quality.decisionPath));
  check(g6Dir === gateDir || (dirname(g6Dir) === join(gateDir, "g3-continuation") && hash(basename(g6Dir))));
  const qualityDir = join(g6Dir, "prompt-quality");
  for (const [gate, parent] of [[g6, g6Dir], [g7, dir]]) {
    const { artifactSha256, factHash, expectedFactHash } = gate.autoApproval;
    check(artifactSha256 === factHash && artifactSha256 === expectedFactHash
      && sha(read(join(parent, gate.gate + ".md"), 8_000_000, false)) === artifactSha256);
  }
  check(quality.decisionPath === join(qualityDir, "prompt-quality-decision.json")
    && quality.semanticReportPath === join(qualityDir, "semantic-quality-report.json"));
  const decision = pinnedJson(quality.decisionPath, quality.sha256.decision);
  check(id(g6.decisionId) && decision.id === g6.decisionId && decision.runId === runId && decision.status === "passed"
    && decision.stageRunId === runId + ":g6" && decision.gateId === g6.gate);
  const cards = join(dir, "native/g6-reviewed-1.json");
  const [original, duplicate] = output.insightArtifacts.filter(item => item.path === cards);
  check(original && !duplicate && hash(original.sha256));
  const bytes = read(cards, 32 * 1024 * 1024, false);
  check(bytes.length === original.bytes && sha(bytes) === original.sha256
    && read(cards + ".sha256", 128, false).toString("utf8").trim() === original.sha256);
  const reviewed = parse(bytes);
  check(Array.isArray(reviewed) && reviewed.length && Array.isArray(quality.contracts)
    && quality.contracts.length === reviewed.length && Array.isArray(g6.promptContract)
    && g6.promptContract.length === reviewed.length);
  const ids = quality.contracts.map(ref => ref.shotId);
  check(new Set(ids).size === ids.length);
  const orderedProof = quality.orderedShotIds !== undefined || quality.sha256.order !== undefined;
  if (orderedProof) check(isDeepStrictEqual(quality.orderedShotIds, ids) && quality.sha256.order === fingerprint(ids));
  for (const [i, ref] of quality.contracts.entries()) {
    const card = reviewed[i];
    check(id(ref.shotId) && (card.shotId ?? card.shot_id) === ref.shotId
      && (ref.path === join(qualityDir, "prompt-contract-" + ref.shotId + ".json")
        || !orderedProof && ref.path === join(qualityDir, "prompt-contract-" + ref.shotId.slice(0, 120) + ".json"))
      && isDeepStrictEqual(pinnedJson(ref.path, ref.sha256), ref.contract)
      && ref.contract.shotId === ref.shotId && ref.contract.prompt === card.prompt);
  }
  const eligibility = g7.renderEligibility;
  check(eligibility.path === join(dir, "render-eligibility.json")
    && g7.evidence.some(item => item.path === eligibility.path && item.sha256 === eligibility.sha256));
  const report = pinnedJson(eligibility.path, eligibility.sha256);
  check(report.schemaVersion === "workloom.video-render-eligibility/v2" && report.current === true && report.eligible === true
    && report.projectId === projectId && report.runId === runId && report.attempt === attempt
    && report.g6DecisionId === g6.decisionId && isDeepStrictEqual(report.promptContracts, g6.promptContract));
}

export function checkpointDiagnosis({ service, archive, result, acknowledged = false, env = process.env }) {
  const { projectId, currentAttempt: attempt, runId, pipeline } = result;
  const stage = archive?.stages?.find(row => row?.stageId === "preproduction" && row.attempt === attempt);
  const manifest = archive?.manifest;
  const root = env.WORKLOOM_EDIT_STUDIO_ROOT ?? env.HR_WORK_DIR;
  const blocked = { evidence: "unverified", action: "inspect" };
  if (!stage || stage.runId !== runId || stage.status !== "failed" || stage.errorClass === "RECEIPT_UNVERIFIED") return blocked;
  // Older clients can still request the server's full verification. Do not infer a failed gate from an error message.
  if (root === undefined) return { evidence: "ledger-only", action: "verify-on-service" };
  try {
    const workspace = manifest?.workspaceId;
    if (!Number.isSafeInteger(attempt) || attempt < 1 || !id(runId) || !isAbsolute(root) || sha(root) !== service.videoStudio.workDirSha256 || realpathSync(root) !== root
      || !id(workspace) || !id(projectId) || manifest.projectId !== projectId || manifest.pipelineKind !== pipeline
      || archive.archiveRoot !== join(root, "archive", workspace, projectId)
      || stage.outputRef !== "stages/preproduction/attempt-" + attempt + ".output.json") return blocked;
    const stat = lstatSync(root);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) return blocked;
    const output = pinnedJson(join(archive.archiveRoot, stage.outputRef), stage.outputSha256);
    const proof = output?.productionEvidence;
    if (output?.success !== false || proof?.schemaVersion !== "workloom.preproduction-authority/v1"
      || proof.issuer !== "workloom.studio-worker" || !id(proof.tenantId) || proof.workspaceId !== workspace
      || proof.projectId !== projectId || proof.pipelineKind !== pipeline || proof.runId !== runId || proof.attempt !== attempt
      || !Array.isArray(proof.gates) || !proof.gates.length || proof.gates.some(row =>
        !labels.has(row?.gate) || typeof row.approved !== "boolean") ||
        new Set(proof.gates.map(g => g.gate)).size !== proof.gates.length) return blocked;
    const rejected = proof.gates.filter(g => !g.approved);
    const gateDir = join(root, "workspaces", workspace, "gates", projectId, "attempt-" + attempt);
    const interruption = output.insightInterruption;
    const sequence = pipeline === "marketing" ? ordered : ordered.slice(1);
    const reviews = proof.gates.filter(g => g.gate !== "G5_PORTRAIT");
    if (reviews.some((g, i) => g.gate !== sequence[i])) return blocked;
    const refused = interruption?.dispatchOutcome === "provider-refused";
    const fusion = interruption?.dispatchOutcome === "fusion-invalid";
    const signedFusion = stage.errorClass === "PRODUCTION_FUSION_INVALID" && interruption?.gate === "G6_PROMPT";
    if (output.g4ApprovalSha256 !== undefined && (!hash(output.g4ApprovalSha256) || reviews[3]?.approved !== true)) return blocked;
    if (signedFusion) {
      const recovery = output.fusionRecovery;
      if (pipeline !== "marketing" || rejected.length || proof.gates.length !== 4
        || !hash(output.g4ApprovalSha256) || interruption.dispatchOutcome !== "not-dispatched"
        || !hash(recovery?.reportSha256) || reviews[3]?.autoApproval?.artifactSha256 !== recovery.reportSha256
        || ![recovery.exceptionSha256, recovery.journalSha256, recovery.claimSha256, recovery.diagnosticSha256,
          output.insightContinuation?.sourceOutputSha256].every(hash)
        || !Number.isSafeInteger(recovery.settlements) || recovery.settlements <= 0) return blocked;
    } else if (fusion) {
      const recovery = output.fusionRecovery;
      if (pipeline !== "marketing" || rejected.length || stage.errorClass !== "PRODUCTION_FUSION_INVALID"
        || interruption.gate !== "G4_PRD" || reviews.length !== 3 || proof.gates.length !== 3
        || !hash(interruption.reportSha256) || !hash(interruption.exceptionSha256)
        || recovery?.exceptionSha256 !== interruption.exceptionSha256 || !hash(recovery.journalSha256)
        || !hash(recovery.diagnosticSha256) || !Number.isSafeInteger(recovery.settlements) || recovery.settlements <= 0
        || !hash(output.insightContinuation?.sourceOutputSha256)) return blocked;
    } else if (refused) {
      if (pipeline !== "marketing" || rejected.length || stage.errorClass !== "PRODUCTION_PROVIDER_REFUSED"
        || interruption.gate !== "G4_PRD" || reviews.length !== 3 || proof.gates.length !== 3
        || !hash(interruption.reportSha256) || !hash(interruption.refusalSha256)
        || output.providerRecovery?.requestHash !== interruption.refusalSha256 || output.providerRecovery.status !== 402
        || output.providerRecovery.taskHoldPreserved !== true || !hash(output.providerRecovery.journalSha256)
        || !hash(output.insightContinuation?.sourceOutputSha256)) return blocked;
    } else if (interruption !== undefined) {
      if (pipeline !== "marketing" || rejected.length || stage.errorClass !== "LOCAL_PREPARATION_FAILED"
        || interruption?.dispatchOutcome !== "not-dispatched" || !labels.has(interruption.gate)
        || interruption.gate !== sequence[reviews.length]) return blocked;
      if (interruption.gate === "G6_PROMPT" && output.g4ApprovalSha256 !== undefined) {
        const calls = output.marketingDispatches;
        if (calls?.pending !== 0 || calls.unverified !== 0 || !hash(calls.receiptsSha256)
          || !Number.isSafeInteger(calls.verified) || calls.verified < 0) return blocked;
      }
    } else if (!rejected.length && pipeline === "marketing" && stage.errorClass === "BUG") {
      checkReportOriginals(output, gateDir);
    } else if (rejected.length !== 1 || (rejected[0].gate !== "G5_PORTRAIT" && rejected[0] !== reviews.at(-1))) return blocked;
    const gate = interruption?.gate ?? rejected[0]?.gate ?? "G7_FINAL";
    const info = { evidence: "archive", gate, label: labels.get(gate), outputSha256: stage.outputSha256,
      cause: !interruption && !rejected.length ? "report" : signedFusion ? "fusion-recovered" : fusion ? "fusion-invalid" : refused ? "provider-refused" : interruption ? "local-preparation" : "rejected",
      ...(interruption ? { dispatchOutcome: interruption.dispatchOutcome } : {}),
      passed: proof.gates.filter(g => g.approved).map(g => g.gate) };
    if (output.receiptUnverified === true || output.degraded === true || output.promptsRef || output.cliShotlistRef
      || (output.modelCallOutcomes !== undefined && (!Array.isArray(output.modelCallOutcomes)
        || output.modelCallOutcomes.some(call => call?.dispatchOutcome !== "verified-complete")))
      || proof.gates.some(g => uncertainReview(g, gateDir))) return { ...info, action: "inspect", requiresReconciliation: true };
    if (pipeline === "marketing") {
      const continuation = continuationStatus({ root, archive, stage, output, info, acknowledged });
      if (continuation) return { evidence: "archive", action: "inspect", outputSha256: info.outputSha256,
        sourceGate: gate, passed: info.passed, cause: "continuation", continuation, requiresReconciliation: true };
    }
    const eligible = pipeline === "marketing" ? ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"].includes(gate)
      : gate === "G6_PROMPT";
    return { ...info, action: eligible ? "verify-on-service" : "inspect" };
  } catch {
    // Missing, mismatched or unsafe files are never surfaced as a resumable checkpoint.
    return blocked;
  }
}
