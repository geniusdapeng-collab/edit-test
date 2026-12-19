import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { compilePromptShot, promptContractManifestHash, type PromptCompileShot } from "@hyperreality/video-studio";
import { sceneBindings, sceneManifest } from "./scene-binding.js";
import { recoverContractFields } from "./approved-source-fields.js";
import { readCurrentPortraitArchiveCopies, verifyRealPortraitPromptShots } from "./portrait-reuse-acceptance.js";
import { readG6Checkpoint, type G6CheckpointScope } from "./g6-checkpoint.js";
import { contractFileNames, legacyPromptOrder } from "./g6-contract-order.js";
import { promptContractSummary, resolvePromptAssets, SEMANTIC_QUALITY_POLICY_VERSION } from "./prompt-quality-gate.js";

type Row = Record<string, unknown>;
export interface G6ReviewSource {
  stageRunId: string;
  outputSha256: string;
  decisionId: string;
  continued: boolean;
}
export interface CurrentCardsInput extends G6CheckpointScope {
  /** Selected under a current server project lease. Do not accept these pins from request metadata. */
  inputSha256: string;
  outputBytes: Uint8Array;
  outputSha256: string;
  /** Only supplied after the runner resolves the predecessor from the project's immutable backup. */
  source?: G6ReviewSource;
}
function check(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Error("CURRENT_CARDS_" + code);
}
function row(value: unknown): Row {
  check(value && typeof value === "object" && !Array.isArray(value), "OBJECT");
  return value as Row;
}
function rows(value: unknown): Row[] {
  check(Array.isArray(value) && value.length > 0, "LIST");
  return value.map(row);
}
function pin(bytes: Uint8Array, digest: unknown, label: string): string {
  check(bytes instanceof Uint8Array && bytes.length && createHash("sha256").update(bytes).digest("hex") === digest, label);
  return new TextDecoder("utf8", { fatal: true }).decode(bytes);
}
function pinnedFile(path: string, sha256: unknown) {
  const stat = lstatSync(path);
  check(realpathSync(path) === path && stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 16_000_000, "ARTIFACT_PATH");
  const bytes = readFileSync(path);
  const text = pin(bytes, sha256, "ARTIFACT_SHA256");
  check(bytes.length === stat.size && realpathSync(path) === path, "ARTIFACT_CHANGED");
  return { bytes, text };
}

/** The first review keeps its existing exclusive claim. Later claims are scoped
 * to the exact failed output, even if two reviews produced the same decision id. */
export function g6ReviewDirectory(root: string, source: G6ReviewSource) {
  check(typeof source.outputSha256 === "string" && /^[a-f0-9]{64}$/u.test(source.outputSha256)
    && typeof source.stageRunId === "string" && source.stageRunId.trim()
    && typeof source.decisionId === "string" && source.decisionId.trim()
    && typeof source.continued === "boolean", "REVIEW_SOURCE");
  const first = join(root, "g6-continuation");
  return source.continued ? join(first, "reviews", source.outputSha256) : first;
}
/** Recover inputs for review, never a review decision or render authorization.
 * Keep the initial draft separate from the last G6 contracts (which may include a repair). */
export function recoverCurrentCards(input: CurrentCardsInput) {
  const { tenantId, workspaceId, projectId, runId, attempt, workDir, manifest } = input;
  const output = row(JSON.parse(pin(input.outputBytes, input.outputSha256, "OUTPUT_SHA256")));
  const evidence = row(output.productionEvidence);
  check(output.success === false && evidence.schemaVersion === "workloom.preproduction-authority/v1"
    && evidence.issuer === "workloom.studio-worker" && evidence.pipelineKind === "narrative"
    && evidence.tenantId === tenantId && evidence.workspaceId === workspaceId && evidence.projectId === projectId
    && evidence.runId === runId && evidence.attempt === attempt, "SCOPE");
  const gates = rows(evidence.gates);
  check(same(gates.map(g => g.gate), ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT"]), "GATES");
  const { source } = input;
  check(source ? same(output.promptContinuation, { runId, stageRunId: source.stageRunId, attempt,
    sourceOutputSha256: source.outputSha256, sourceDecisionId: source.decisionId })
    && gates[3]!.supersedesDecisionId === source.decisionId
    : output.promptContinuation === undefined && gates[3]!.supersedesDecisionId === undefined, "LINEAGE");
  const { checkpoint, shots: originalShots } = readG6Checkpoint({ ...input, checkpoint: gates[3]!.promptCheckpoint });
  const root = join(workDir, "gates", projectId, "attempt-" + attempt);
  const review = source ? g6ReviewDirectory(root, source) : root;
  /** A gate may sit in the original attempt directory or in a same-attempt
   * continuation directory. Its own receipt names the report; stay inside
   * this attempt's gate tree and never accept another attempt's file. */
  const gateReport = (gate: Row, index: number) => {
    const auto = row(gate.autoApproval);
    const refs = Array.isArray(auto.evidenceRefs) ? auto.evidenceRefs.map(row) : [];
    if (refs.length === 1 && refs[0]?.kind === "file" && typeof refs[0]?.ref === "string") {
      const report = resolve(workDir, refs[0]!.ref as string);
      check(basename(report) === String(gate.gate) + ".md" && report.startsWith(root + "/"), "REPORT_PATH");
      return report;
    }
    return join(index < 3 ? root : review, String(gate.gate) + ".md");
  };
  const reports = gates.map((g, i) => {
    const auto = row(g.autoApproval);
    const expected = i < 3 ? g.status === "passed" && auto.outcome === "passed"
      : (g.status === "blocked" && auto.outcome === "blocked") || (g.status === "failed" && auto.outcome === "repair");
    check(g.approved === (i < 3) && expected && g.degraded === false && auto.gateKey === g.gate, "GATE_STATUS");
    return pinnedFile(gateReport(g, i), auto.artifactSha256).text;
  });
  const g6 = gates[3]!, quality = row(g6.promptQuality), proof = row(quality.evidence), hashes = row(proof.sha256);
  check(quality.mode === "enforce" && proof.mode === quality.mode && quality.g6Eligible === false
    && (quality.status === "rejected" || quality.status === "stalled") && proof.schemaVersion === SEMANTIC_QUALITY_POLICY_VERSION
    && proof.status === quality.status && quality.decisionId === g6.decisionId, "QUALITY");
  const qualityDir = join(dirname(gateReport(g6, 3)), "prompt-quality");
  const proofs = rows(g6.evidence);
  const artifact = (name: string, file: unknown, digest: unknown) => {
    const path = join(qualityDir, name);
    check(file === path && proofs.some(p => p.scope === "complete-text" && p.path === path && p.sha256 === digest), "PROOF_PATH");
    return pinnedFile(path, digest);
  };
  const decision = row(JSON.parse(artifact("prompt-quality-decision.json", proof.decisionPath, hashes.decision).text));
  check(decision.id === g6.decisionId && decision.runId === runId && decision.stageRunId === runId + ":g6"
    && decision.gateId === "G6_PROMPT" && decision.status === "rejected", "DECISION");
  const semantic = row(JSON.parse(artifact("semantic-quality-report.json", proof.semanticReportPath, hashes.semanticReport).text));
  const outcomes = rows(semantic.shotOutcomes);
  const action = new Map([["accepted", "continue"], ["repaired", "continue"], ["quarantined", "repair_shot"],
    ["needs_upstream", "fix_upstream"], ["blocked", "manual_fix"]]);
  check(semantic.schemaVersion === SEMANTIC_QUALITY_POLICY_VERSION && Array.isArray(semantic.reports)
    && outcomes.every(shot => typeof shot.status === "string" && action.has(shot.status) && action.get(shot.status) === shot.nextAction),
    "RECONCILE_REQUIRED");
  if (proof.repairPlanPath || hashes.repairPlan) artifact("prompt-semantic-repair-plan.json", proof.repairPlanPath, hashes.repairPlan);
  if (proof.repairAttemptPath || hashes.repairAttempt) artifact("prompt-semantic-repair-attempt.json", proof.repairAttemptPath, hashes.repairAttempt);
  const entries = rows(proof.contracts);
  check(same(legacyPromptOrder(g6), entries.map(e => e.shotId)), "CONTRACT_SET");
  check(same(entries.map(e => e.shotId), outcomes.map(o => o.shotId)), "OUTCOMES");
  const confirmations = row(output.vendorConfirmations);
  const report = row(confirmations.prompts).report;
  check(typeof report === "string" && report === reports[3] && row(confirmations.prompts).approved === false, "REPORT");
  const scenes = rows(row(row(row(confirmations.prd).prd).scenePlan).scenes);
  check(originalShots.length === entries.length && new Set(scenes.map(s => s.sceneId)).size === scenes.length, "CHECKPOINT");
  const copies = readCurrentPortraitArchiveCopies({ workDir, projectId, manifest });
  check(copies.realPersonConsent?.tenantId === tenantId && copies.realPersonConsent.workspaceId === workspaceId, "CONSENT");
  const archivePin = sceneManifest(process.env);
  check(g6.sceneArchiveSha256 === archivePin?.sha256, "SCENE_ARCHIVE_CHANGED");
  const scenesByShot = archivePin ? sceneBindings(archivePin, { tenantId, workspaceId, projectId },
    originalShots.map(s => ({ shotId: s.shotId })),
    String(row(row(row(entries[0]!.contract).request).parameters).aspect_ratio), "happywan") : undefined;
  const actor = copies.character;
  let elapsed = 0, previousScene = -1;
  const originals = structuredClone(originalShots).map((draft, i) => {
    const entry = entries[i]!, shotId = draft.shotId, marker = row(draft._workloomNarrativePortrait);
    check(typeof shotId === "string" && entry.shotId === shotId && draft.degraded !== true
      && draft.status !== "degraded" && typeof draft.sceneType === "string", "SHOT");
    const index = scenes.findIndex(s => s.sceneId === marker.sceneId);
    const scene = scenes[index];
    // A scene may span several cuts. Never infer a source scene from the shot ordinal.
    check(scene && typeof scene.sceneId === "string" && scene.sequence === index + 1
      && index >= previousScene && index <= previousScene + 1, "SCENE");
    previousScene = index;
    const actions = rows(scene.contractActions);
    const visible = actions.some(a => a.actorId === actor.id);
    const angles = visible ? actor.angles : [];
    const references = angles.map(a => "portrait-set://" + actor.id + "/v" + copies.selectionReceipt.selectedVersion + "/" + a);
    check(actions.every(a => [actor.id, "$scene", "$product"].includes(String(a.actorId))) && marker.visible === visible
      && (draft.characters == null || same(draft.characters, visible ? [actor.id] : []))
      && same(draft.portraits, visible ? references : "NONE") && same(row(draft.fields).portraits, draft.portraits)
      && (visible ? draft.noPeople !== true : !draft.portraitBindings && (draft.characterRef == null || draft.characterRef === "NONE")),
    "PLACEMENT");
    const [name, legacy] = contractFileNames(shotId);
    const fileName = !proof.orderedShotIds && legacy && entry.path === join(qualityDir, legacy) ? legacy : name;
    check(fileName, "CONTRACT_PATH");
    const file = artifact(fileName, entry.path, entry.sha256);
    check(typeof entry.sha256 === "string", "CONTRACT_HASH");
    const recovered = recoverContractFields({ contractBytes: file.bytes, expectedSha256: entry.sha256,
      verifiedScene: scenesByShot?.get(shotId), archivedFields: row(draft.fields), sceneMetadata: { sceneId: scene.sceneId, sceneType: draft.sceneType, noPeople: !visible } });
    const { sourceContract: contract, compileOptions, fields, duration, prompt } = recovered;
    check(contract.shotId === shotId && same(entry.contract, contract)
      && !recovered.unboundFields.length && same(fields.portraits, draft.portraits), "CONTRACT");
    check(duration === draft.duration && (draft.timing === undefined || (row(draft.timing).start === elapsed
      && row(draft.timing).duration === duration && row(draft.timing).end === elapsed + duration)), "TIMING");
    elapsed += duration;
    // Keep the scene projection inside fields. Only the host supplies a scene asset.
    const { sceneReferences: _projection, ...numbered } = fields;
    const source: PromptCompileShot = { ...draft, ...numbered, shotId, duration, fields, sceneId: scene.sceneId,
      sceneType: draft.sceneType, noPeople: !visible, prompt, promptCharCount: prompt.length,
      directorInstruction: fields.director_instruction };
    const assets = resolvePromptAssets({ source, workDir, charactersDir: join(workDir, "characters", projectId), archiveCopies: copies });
    check(same(assets, compileOptions.assets?.filter(asset => asset.field === "portraits")), "PORTRAIT_ASSETS");
    const compiled = compilePromptShot(source, compileOptions);
    check(!compiled.hardErrors.length && same(compiled.fieldValues, fields)
      && same(compiled.contract, contract) && source.prompt === contract.prompt, "RECOMPILE");
    return { source, compile: compileOptions, contract, contractBytes: file.bytes, placement: { shotId, marker, references } };
  });
  check(previousScene === scenes.length - 1, "SCENE");
  const sourceContracts = originals.map(item => item.contract);
  check(same(g6.promptContract, promptContractSummary(sourceContracts))
    && decision.artifactManifestHash === promptContractManifestHash(sourceContracts), "G6_SUMMARY");
  verifyRealPortraitPromptShots(copies, originals.map(({ source, compile }) => ({ source,
    compile: { ...compile, assets: compile.assets?.filter(asset => asset.field === "portraits") },
  })), workDir);
  return { shots: originals.map(item => item.source), sourceContracts, sourceContractBytes: originals.map(item => item.contractBytes),
    compileOptions: originals.map(item => item.compile), placements: originals.map(item => item.placement), copies,
    originalShots, checkpoint, changes: [] as never[] };
}
