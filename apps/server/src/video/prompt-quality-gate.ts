import { legacyPromptOrder, shotOrderError, contractFileNames } from "./g6-contract-order.js";
export { legacyPromptOrder } from "./g6-contract-order.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  AutoApprovalCheck,
  GateDecision,
  GateFinding,
  RepairPlan,
} from "@workloom/pipeline-control";
import {
  canonicalJson,
  inspectContinuity, inspectCinematicConflicts, readCinematicDirectives, materialClaims, writingView, visualReview,
  compilePromptShot,
  isNoSpeechDeclaration,
  promptFieldPolicy,
  promptContractManifestHash,
  sha256Json,
  splitShotAssertions,
  validatePromptContract,
  WorkloomLLMEngine,
  nativeChatJsonObjectCorrected,
  nativeChatJsonObjectRouteCurrent,
  nativeChatJsonSyntaxCorrected,
  nativeChatJsonSyntaxRouteCurrent,
  nativeReasonFailure,
  nativeReasonCompleted,
  type CompiledPromptShot,
  type PromptCompileAsset,
  type PromptCompileOptions,
  type PromptCompileShot,
  type PromptContract,
  type PromptFieldDefinition,
  type LLMReasonOptions,
  type LLMReasonResult,
  type StructuredReviewDispatchProof,
} from "@hyperreality/video-studio";
import { TEXT_PRIMARY_POLICY_VERSION, TEXT_PRIMARY_REGISTRY_VERSION } from "@workloom/base/model-router";
import { promptSemanticRepairPlaybook } from "@hyperreality/video-pipeline";
import { approvedHelmetCustodyFields, approvedMotionObligations, approvedMotionRepairDrift, distinctRivalPassEndsAtNose, isApprovedMotionFinding } from "./g6-motion-obligations.js";
import { approvedSecondPassEndsHalfway } from "./g6-rival-pass.js";
import { approvedOpeningFirstPassDeadline, approvedRaceCameraChecks, approvedRaceRepairDrift, isApprovedRaceFinding } from "./g6-race-camera.js";
import { g6EventWitnessChecks, g6EventWitnessRepairDrift, type G6EventWitnessProof } from "./g6-event-witness.js";
import type { readCurrentPortraitArchiveCopies } from "./portrait-reuse-acceptance.js";

export const SEMANTIC_QUALITY_POLICY_VERSION = "workloom.video-prompt-quality/v2" as const;
export const SEMANTIC_QUALITY_CHECK_IDS = [
  "SQ1_SUBJECT_ACTION",
  "SQ2_SCENE_PROPS",
  "SQ3_CAMERA_FEASIBLE",
  "SQ4_LIGHT_COLOR",
  "SQ5_PURPOSE",
] as const;
export type SemanticQualityCheckId = (typeof SEMANTIC_QUALITY_CHECK_IDS)[number];

export const SEMANTIC_QUALITY_QUESTION: Readonly<Record<SemanticQualityCheckId, {
  question: string;
  fields: readonly string[];
}>> = {
  SQ1_SUBJECT_ACTION: {
    question: "主体是谁、在做什么，是否一眼明确？",
    fields: ["character", "action", "scene"],
  },
  SQ2_SCENE_PROPS: {
    question: "场景、道具与部位是否有依据，材质、比例、结构和运动是否可信且服务内容？",
    fields: ["scene", "props", "action", "timeline", "consistency", "character"],
  },
  SQ3_CAMERA_FEASIBLE: {
    question: "镜头和运动是否能在目标时长内完成？",
    fields: ["camera_movement", "timeline", "constraint"],
  },
  SQ4_LIGHT_COLOR: {
    question: "光影、构图和色调是否统一？",
    fields: ["lighting", "color_palette", "composition", "mood"],
  },
  SQ5_PURPOSE: {
    question: "这一镜是否有明确叙事作用或传播价值？",
    fields: ["scene", "action", "director_instruction", "timeline"],
  },
};

export interface SemanticQualityCheck {
  id: SemanticQualityCheckId;
  pass: boolean;
  field?: string;
  failureCode?: string;
  evidence: string;
  repair?: string;
  /** Issued by the verified host check, never parsed from model output. */
  helmetCustodyArm?: "左" | "右";
  /** Original source spans and finite event requirements issued only by the host. */
  eventWitness?: G6EventWitnessProof;
}
export interface CommonSenseObservation {
  field: string;
  evidence: string;
  expectation: string;
  verdict: "plausible" | "conflict" | "uncertain";
  repair?: string;
}

export interface SemanticQualityReview {
  commonSense: CommonSenseObservation[];
  shotId: string;
  checks: SemanticQualityCheck[];
}

export interface SemanticReviewContext {
  projectId: string;
  runId: string;
  stageRunId: string;
  shot: Record<string, unknown>;
  contract: PromptContract;
  upstreamContext?: Record<string, unknown>;
  attempt: number;
}

interface FinalPromptLength {
  actualChars: number;
  maxFinalPromptChars: number;
}
interface FinalPromptFieldBudget extends FinalPromptLength {
  fixedChars: number;
  maxEditableValueChars: number;
  targetEditableValueChars: number;
  semanticFields: string[];
  descriptiveFieldBudgets: Array<{ field: string; currentValueChars: number; maxChangedValueChars: number }>;
}

interface SemanticRepairContext extends SemanticReviewContext {
  findings: SemanticQualityCheck[];
  allowedFields: string[];
  helmetCustodyFields?: ReturnType<typeof approvedHelmetCustodyFields>;
  helmetCustodyArm?: SemanticQualityCheck["helmetCustodyArm"];
  finalPromptLength?: FinalPromptLength;
  finalPromptFieldBudget?: FinalPromptFieldBudget;
}

export interface SemanticQualityReviewer {
  review(context: SemanticReviewContext): Promise<unknown>;
  repair?(context: SemanticRepairContext): Promise<unknown>;
  model?: string;
}

interface BuiltinSemanticReviewer {
  engine: WorkloomLLMEngine;
  review: SemanticQualityReviewer["review"];
  repair: SemanticQualityReviewer["repair"];
  verifyCurrent?: () => void | Promise<void>;
  observeDispatch?: (outcome: SemanticDispatchObservation) => void | Promise<void>;
}

export interface SemanticDispatchObservation {
  shotId: string;
  operation: "review" | "repair";
  dispatchOutcome: "verified-complete" | "unverified";
  nativeCompleted: boolean;
  usage: { promptTokens: number; completionTokens: number } | null;
}

const builtinSemanticReviewers = new WeakMap<SemanticQualityReviewer, BuiltinSemanticReviewer>();

function proofReviewer(reviewer: SemanticQualityReviewer): BuiltinSemanticReviewer | undefined {
  const native = builtinSemanticReviewers.get(reviewer);
  return native && Object.getOwnPropertyDescriptor(reviewer, "review")?.value === native.review
    && Object.getOwnPropertyDescriptor(reviewer, "repair")?.value === native.repair
    && WorkloomLLMEngine.supportsStructuredReviewProof(native.engine) ? native : undefined;
}

interface ReusedSemanticReview {
  sourcePass: 1;
  sourceTechnicalRetry: number;
  inputSha256: string;
  dependenciesSha256: string;
  sourceRequestSha256: string;
  sourceResponseSha256: string;
  modelId: string;
  policyVersion: string;
  registryVersion: string;
}

interface PassedSemanticReviewProof {
  dependenciesSha256: string;
  review: SemanticQualityReview;
  technicalRetry: number;
  technicalFailure?: SemanticReviewCorrection;
  dispatch: StructuredReviewDispatchProof;
  persistable: boolean;
}

const SEMANTIC_REVIEW_CORRECTIONS = {
  SEMANTIC_REVIEW_JSON_SYNTAX: "上一答复不是可直接解析的 JSON 对象。请仅重做下方原评审，返回一个完整、可由 JSON.parse 直接解析的 JSON 对象。",
  SEMANTIC_REVIEW_CONTRACT_INVALID: [
    "上一答复未满足评审契约。请重新核查下方完整稿件，只返回一个 JSON 对象，逐字复制本镜 shotId。",
    "commonSense 逐一报告所有 conflict 和 uncertain。只用 commonSenseFields 中的字段，同字段多处问题合成一项，不同字段分别列出。无问题时至少一项，选最重要的可见物件或动作，不必逐栏列举合理项。",
    "每项 evidence 优先原样复制 commonSenseExcerpts 中本字段的相关短句。若没有合适短句，直接从同一字段 value 摘录 2 至 160 字连续原文。逐项核对，不拼接、不改标点、不加省略号。",
    "expectation 用 6 至 220 字说明可见状态或原因。verdict 为 plausible 时省略 repair 键，conflict 或 uncertain 时须给出 4 至 220 字的修复建议。",
    "checks 的五个问题各答一次，按本题允许的 field 摘录该字段原文。pass=false 时必须提供 failureCode 和 repair，pass=true 时省略这两个键。",
  ].join("\n"),
} as const;
interface FrozenReview {
  shotId: string;
  inputSha256: string;
  dependenciesSha256: string;
  requestSha256: string;
  responseSha256: string;
  modelId: string;
  policyVersion: string;
  registryVersion: string;
  review: SemanticQualityReview;
  technicalRetry: number;
  technicalFailure?: SemanticReviewCorrection;
}
type SemanticReviewCorrection = keyof typeof SEMANTIC_REVIEW_CORRECTIONS;

export interface PromptQualityFinding {
  code: string;
  field: string | null;
  shotId: string;
  detail: string;
  blocking: boolean;
  repairClass: "deterministic" | "semantic" | "no_repair";
}

export interface PromptQualityRepairAttempt {
  attempt: 1;
  allowedFields: string[];
  beforeFieldsSha256: string;
  afterFieldsSha256: string;
  beforePromptSha256: string;
  afterPromptSha256: string;
  changes: Array<{ shotId: string; field: string; reason: string }>;
  shotRepairAttempts?: PromptQualityShotRepairAttempt[];
  eventWitnesses?: G6EventWitnessProof[];
  status: "applied" | "stalled";
  reason?: string;
  lengthDiagnostic?: {
    shotId: string; field: string; kind: "nontext-or-empty" | "not-shorter" | "field-marker";
    beforeChars: number | null; proposedChars: number | null;
  };
}

export type PromptQualityShotStatus =
  | "accepted"
  | "repaired"
  | "quarantined"
  | "needs_upstream"
  | "blocked"
  | "unknown_receipt";

export interface PromptQualityShotRepairAttempt {
  shotId: string;
  attempt: 1;
  allowedFields: string[];
  changes: Array<{ field: string; reason: string }>;
  status: "applied" | "stalled";
  reason?: string;
  lengthDiagnostic?: PromptQualityRepairAttempt["lengthDiagnostic"];
}

export interface PromptQualityShotOutcome {
  shotId: string;
  status: PromptQualityShotStatus;
  technicalRetry: number;
  contentRepairAttempts: number;
  findingCodes: string[];
  nextAction: "continue" | "repair_shot" | "fix_upstream" | "manual_fix" | "reconcile";
  reason?: string;
}

export interface PromptQualityRunProjection {
  schemaVersion: typeof SEMANTIC_QUALITY_POLICY_VERSION;
  status: PromptQualityStatus;
  g6Eligible: boolean;
  renderEligible: false;
  shotOutcomes: PromptQualityShotOutcome[];
  findings: Array<Pick<PromptQualityFinding, "code" | "shotId" | "field" | "detail" | "repairClass">>;
  repairAttempt: null | {
    status: PromptQualityRepairAttempt["status"];
    reason?: string;
    changes: PromptQualityRepairAttempt["changes"];
    shotRepairAttempts?: PromptQualityShotRepairAttempt[];
  };
}

export type PromptQualityStatus = "passed" | "rejected" | "stalled" | "shadow" | "unverified";

export interface PromptQualityResult {
  schemaVersion: typeof SEMANTIC_QUALITY_POLICY_VERSION;
  mode: "shadow" | "enforce";
  status: PromptQualityStatus;
  checkedAt: string;
  projectId: string;
  runId: string;
  stageRunId: string;
  shotContracts: Array<{
    shotId: string;
    source: Record<string, unknown>;
    contract: CompiledPromptShot["contract"];
    hardErrors: CompiledPromptShot["hardErrors"];
  }>;
  baselineRepairs?: Array<{ shotId: string; before: string; after: string; code: "PHYSICAL_TRAIT_UNGROUNDED" }>;
  semanticReports: Array<{
    shotId: string;
    checks: SemanticQualityCheck[];
    commonSense: CommonSenseObservation[];
    initialCommonSense?: CommonSenseObservation[];
    valid: boolean;
    errors: string[];
    technicalRetry: number;
    technicalFailure?: SemanticReviewCorrection;
    proofReuse?: ReusedSemanticReview;
    frozenReview?: FrozenReview;
    resumed?: boolean;
  }>;
  findings: PromptQualityFinding[];
  maxFinalPromptChars?: number;
  approvedProductionPlanSha256?: string;
  repairPlan?: RepairPlan;
  repairAttempt?: PromptQualityRepairAttempt;
  shotOutcomes: PromptQualityShotOutcome[];
  decision: GateDecision;
  /** G6 contract/quality passed; G7 must still prove currentness before render eligibility. */
  g6Eligible: boolean;
  /** Never true at G6; the G7 eligibility artifact is the sole render eligibility proof. */
  renderEligible: boolean;
}

export interface PromptQualityEvidence {
  schemaVersion: typeof SEMANTIC_QUALITY_POLICY_VERSION;
  mode: PromptQualityResult["mode"];
  status: PromptQualityResult["status"];
  contracts: Array<{ shotId: string; path: string; sha256: string; contract: PromptContract }>;
  orderedShotIds?: string[];
  semanticReportPath: string;
  decisionPath: string;
  repairPlanPath?: string;
  repairAttemptPath?: string;
  sha256: {
    contracts: string;
    order?: string;
    semanticReport: string;
    decision: string;
    repairPlan?: string;
    repairAttempt?: string;
  };
}

export interface ResolvePromptAssetInput {
  source: Record<string, unknown>;
  workDir: string;
  charactersDir: string;
  extraAllowedRoots?: string[];
  maxBytes?: number;
  archiveCopies?: ReturnType<typeof readCurrentPortraitArchiveCopies>;
}

function resolveCurrentArchivePromptAssets(
  input: ResolvePromptAssetInput, archive: NonNullable<ResolvePromptAssetInput["archiveCopies"]>, raw: unknown,
): PromptCompileAsset[] {
  const { character, selectionReceipt, sources, outputs } = archive;
  const bindings = input.source.portraitBindings;
  if (!Array.isArray(bindings) || bindings.length !== 1) return [];
  const binding = bindings[0];
  if (binding?.mode !== "studio" || binding.character !== character.name
    || ![character.id, character.name].some(value => binding.source === `portrait-set://${value}`)
    || !Array.isArray(binding.portraits) || binding.portraits.length !== outputs.length
    || !character.angles.every((angle, index) => binding.portraits.some((portrait: { angle?: unknown; outputFile?: unknown }) =>
      portrait?.angle === angle && portrait.outputFile === outputs[index]?.path))) return [];

  const uriPath = (root: string, file: string) => path.relative(root, file).split(path.sep).join("/");
  const aliases = new Map<string, number>();
  for (const [index, angle] of character.angles.entries()) {
    const original = sources[index]!, copy = outputs[index]!;
    const version = `v${selectionReceipt.selectedVersion}`;
    const nativeRoot = `image://characters/${character.id}`;
    const angleFile = `${angle}${path.extname(original.path)}`;
    for (const reference of [original.path, copy.path, `image://${uriPath(input.workDir, copy.path)}`,
      `image://characters/${uriPath(input.charactersDir, copy.path)}`,
      `${nativeRoot}/${version}/${angleFile}`, `${nativeRoot}/portraits/${version}/${angleFile}`,
      `${nativeRoot}/portraits/${version}/${path.basename(original.path)}`,
      `portrait-set://${character.id}/${version}/${angle}`]) aliases.set(reference, index);
  }

  // Native ShotNormalizer may list the exact references under one actor label.
  // A role-only URI, guessed v1 path, unknown or duplicate angle never picks a file.
  const text = typeof raw === "string" ? raw.trim() : "";
  const labelled = /^([^:：]+)[:：]\s*(.+)$/u.exec(text);
  const explicitList = labelled && [character.id, character.name].includes(labelled[1]!.trim()) ? labelled[2]! : text;
  const values = Array.isArray(raw) ? raw : explicitList.split(/[,，]/u);
  const indices = values.map(value => typeof value === "string" ? aliases.get(value.trim()) : undefined);
  const maxBytes = input.maxBytes ?? 25 * 1024 * 1024;
  if (indices.length === 0 || indices.some(index => index === undefined || outputs[index]!.bytes > maxBytes)
    || new Set(indices).size !== indices.length) return [];
  return indices.map(index => {
    const copy = outputs[index!]!;
    return { field: "portraits", role: "reference_image", sha256: copy.sha256, bytes: copy.bytes,
      mediaType: portraitMediaType(copy.path), sourceRef: uriPath(input.workDir, copy.path) };
  });
}

function portraitMediaType(file: string): string {
  const ext = path.extname(file).toLowerCase();
  return ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".bmp": "image/bmp", ".tif": "image/tiff", ".tiff": "image/tiff", ".gif": "image/gif", ".heic": "image/heic", ".heif": "image/heif" } as Record<string, string>)[ext] ?? "application/octet-stream";
}

export function resolvePromptAssets(input: ResolvePromptAssetInput): PromptCompileAsset[] {
  const field = input.source.fields && typeof input.source.fields === "object" && !Array.isArray(input.source.fields)
    ? (input.source.fields as Record<string, unknown>).portraits : undefined;
  if (input.archiveCopies) return resolveCurrentArchivePromptAssets(input, input.archiveCopies, field ?? input.source.portraits);
  const raw = input.source.portraits ?? field;
  const values = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw];
  const maxBytes = input.maxBytes ?? 25 * 1024 * 1024;
  const roots = [...new Set([input.workDir, input.charactersDir, ...(input.extraAllowedRoots ?? [])]
    .filter((root) => root && existsSync(root))
    .map((root) => realpathSync(root)))];
  const inside = (root: string, file: string): boolean => {
    const rel = path.relative(root, file);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  const candidates = (value: string): string[] => {
    if (value.startsWith("data:")) return [];
    if (value.startsWith("asset://")) return [];
    if (value.startsWith("image://")) {
      const rel = value.slice("image://".length);
      return [path.join(input.workDir, rel), path.join(input.charactersDir, rel),
        ...(input.extraAllowedRoots ?? []).map((root) => path.join(root, rel.replace(/^characters[/\\]/, "")))];
    }
    if (path.isAbsolute(value)) return [value];
    return [path.join(input.workDir, value), path.join(input.charactersDir, value), path.join(input.workDir, "characters", value)];
  };
  const result: PromptCompileAsset[] = [];
  for (const item of values) {
    if (typeof item !== "string" || !item.trim()) continue;
    const value = item.trim();
    if (value.startsWith("data:")) {
      const inline = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]*={0,2})$/i.exec(value);
      if (!inline?.[2]) continue;
      const bytes = Buffer.from(inline[2], "base64");
      if (!bytes.length) continue;
      result.push({ field: "portraits", role: "reference_image", sha256: digest(bytes), bytes: bytes.length, mediaType: inline[1]!, sourceRef: "inline-image" });
      continue;
    }
    for (const candidate of candidates(value)) {
      if (!existsSync(candidate)) continue;
      const real = realpathSync(candidate);
      if (!roots.some((root) => inside(root, real))) continue;
      const stat = statSync(real);
      if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) continue;
      const bytes = readFileSync(real);
      if (bytes.length !== stat.size) continue;
      result.push({
        field: "portraits",
        role: "reference_image",
        sha256: digest(bytes),
        bytes: bytes.length,
        mediaType: portraitMediaType(real),
        sourceRef: path.relative(input.workDir, real).split(path.sep).join("/"),
      });
      break;
    }
  }
  return result;
}

function errorText(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function stableReport(json: unknown): string {
  return JSON.stringify(json, null, 2);
}

function digest(value: string | Uint8Array): string {
  const hash = createHash("sha256");
  if (typeof value === "string") hash.update(value, "utf8");
  else hash.update(value);
  return hash.digest("hex");
}

function evidenceToken(field: string, definition: PromptFieldDefinition, sourceValue: unknown): string[] {
  const tokens = new Set<string>();
  const text = typeof sourceValue === "string" ? sourceValue : JSON.stringify(sourceValue);
  for (const part of text.split(/[\s，。；、,:：|/]+/u).map((item) => item.trim()).filter(Boolean)) {
    if (part.length >= 2) tokens.add(part);
    if (part.length >= 6) {
      for (let index = 0; index + 4 <= part.length; index += 4) tokens.add(part.slice(index, index + 4));
    }
  }
  return [...tokens];
}

function hasEvidence(value: string, definition: PromptFieldDefinition, fieldValue: unknown): boolean {
  const normalized = value.trim();
  if (!normalized) return false;
  return evidenceToken(definition.key, definition, fieldValue)
    .some((token) => token.length >= 2 && normalized.includes(token));
}

function fieldValueFromSource(source: Record<string, unknown>, field: string): unknown {
  const fields = source.fields && typeof source.fields === "object" && !Array.isArray(source.fields)
    ? source.fields as Record<string, unknown>
    : {};
  return fields[field] ?? source[field];
}

/** This plan comes from the worker's current, approved G4 archive readback. */
function hasCurrentG4Shot(upstream: Record<string, unknown> | undefined, shotId: string): boolean {
  const value = upstream?.approvedProductionPlan;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const plan = value as Record<string, unknown>;
  const hash = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
  if (!hash(plan.g4ArtifactSha256) || !hash(plan.requirementContractHash) || !Array.isArray(plan.scenes)) return false;
  const bound = plan.scenes.filter(item => item && typeof item === "object" && item.shotId === shotId);
  return bound.length === 1 && bound[0].sceneId === shotId && Array.isArray(bound[0].approvedScene?.actions)
    && bound[0].approvedScene.actions.length > 0 && Array.isArray(bound[0].verificationPlan?.visualRequirements);
}

function affirmativeOutlineClauses(text: string): string[] {
  // Keep an enumerated pair inside the same clause, and teach the shared
  // splitter the direct visibility and protective-wear negations used here.
  const directNegation = /(?:不(?:允许|应当|应|宜|会|再|易|可|必)?|未(?:能)?|无法|无从)(?=\s*(?:(?:清楚|清晰|完整|自然|单独|被)\s*)?(?:呈现|展示|展现|显示|看清|看见|可见|入镜|带出|穿戴|佩戴|戴|穿))|(?:看|拍|辨)不(?:清|见|到)|不以|不通过|不借助|不用|不把|不让|而非|并非|不是/gu;
  return splitShotAssertions(text.replaceAll("、", "与").replace(directNegation, "禁止")).positive.split("；");
}

/** A specifically approved, covered silhouette needs affirmative framing evidence for both named areas. */
function missingProtectedOutline(
  upstream: Record<string, unknown> | undefined, shotId: string, source: Record<string, unknown>,
): SemanticQualityCheck | undefined {
  if (!hasCurrentG4Shot(upstream, shotId)) return undefined;
  const plan = upstream!.approvedProductionPlan as { scenes: Array<{
    shotId: string;
    approvedScene: { actions: Array<{ actorId?: unknown; description?: unknown } | null>; props?: unknown };
    verificationPlan: { visualRequirements: unknown[] };
    interval?: { startSec?: unknown; endSec?: unknown; brief?: unknown };
  }> };
  const scene = plan.scenes.find(scene => scene?.shotId === shotId)!;
  const visualRequirements = scene.verificationPlan.visualRequirements
    .filter((value): value is string => typeof value === "string").flatMap(affirmativeOutlineClauses);
  const approvedActions = scene.approvedScene.actions.flatMap(action =>
    typeof action?.description === "string" ? affirmativeOutlineClauses(action.description) : []);
  const chest = /胸(?:线|部|廓)/u, hips = /臀(?:线|部|廓)/u;
  const visible = /呈现|展示|展现|显示|看清|看见|可见(?!度)|入镜/u;
  const visiblePair = (clause: string) => chest.test(clause) && hips.test(clause) && visible.test(clause);
  const actionOutlines = approvedActions.filter(visiblePair);
  const inSuit = /(?:赛车服|防护服|保护服|护具)(?:(?:包裹|覆盖)(?:下|之下)|[下内])/u;
  const actors = new Set(scene.approvedScene.actions.map(action => action?.actorId)
    .filter((value): value is string => typeof value === "string" && Boolean(value) && !value.startsWith("$")));
  const ownActionOutlines = scene.approvedScene.actions.flatMap(action =>
    typeof action?.description === "string" && typeof action.actorId === "string" && actors.has(action.actorId)
      ? affirmativeOutlineClauses(action.description) : []);
  const visibleInsideSuit = [...ownActionOutlines, ...visualRequirements].filter(clause => visible.test(clause) && inSuit.test(clause));
  const splitPair = actors.size === 1 && visibleInsideSuit.some(clause => chest.test(clause)) && visibleInsideSuit.some(clause => hips.test(clause));
  if (!actionOutlines.length && !visualRequirements.some(visiblePair) && !splitPair) return undefined;
  const fullCoverSuit = /全覆.{0,12}(?:赛车服|防护服|保护服|连体服|服装)/u;
  const declaredCover = [...visualRequirements, ...approvedActions].some(clause =>
    fullCoverSuit.test(clause) || /全覆护具|全套护具|完整护具|护具完整/u.test(clause));
  // An approved prop can corroborate protection only where the approved
  // action already places both visible outlines inside that protective suit.
  const approvedSuitProp = Array.isArray(scene.approvedScene.props) && scene.approvedScene.props.some(prop =>
    typeof prop?.name === "string" && affirmativeOutlineClauses(prop.name).some(clause => fullCoverSuit.test(clause)));
  const corroboratedCover = actionOutlines.some(clause => inSuit.test(clause)) && approvedSuitProp;
  const interval = scene.interval;
  const coveredSplitPair = splitPair && (approvedSuitProp || (typeof interval?.brief === "string"
    && typeof interval.startSec === "number" && typeof interval.endSec === "number" && interval.startSec >= 0
    && interval.endSec - interval.startSec === source.duration
    && affirmativeOutlineClauses(interval.brief).some(clause => fullCoverSuit.test(clause))));
  if (!declaredCover && !corroboratedCover && !coveredSplitPair) return undefined;
  const framing = ["composition", "camera_movement", "action"].map(field => fieldValueFromSource(source, field))
    .filter((value): value is string => typeof value === "string").flatMap(affirmativeOutlineClauses)
    .filter(clause => visible.test(clause)).join("；");
  if (chest.test(framing) && hips.test(framing)) return undefined;
  // An affirmative composition can reveal both contours through the staged
  // podium motion. Do not treat bare "带出" or an approved costume alone as
  // evidence: the composition itself must tie both outlines to that motion
  // and explicitly keep the same full-cover wardrobe.
  const composition = fieldValueFromSource(source, "composition");
  const compositionClauses = typeof composition === "string" ? affirmativeOutlineClauses(composition) : [];
  const coveredInComposition = compositionClauses.some(clause => fullCoverSuit.test(clause)
    && /^(?:服装(?:始终)?(?:为|是)|(?:人物|角色)?(?:始终)?穿着)/u.test(clause));
  if (coveredInComposition && compositionClauses.some(clause => {
    const revealed = /^转身(?:后|再|与|并)?登(?:上(?:最高一级)?领奖台|台)(?:的动作|动作)?(?:自然|清楚|清晰)?带出(.+)$/u.exec(clause)?.[1];
    return revealed !== undefined && chest.test(revealed) && hips.test(revealed);
  })) return undefined;
  return { id: "SQ4_LIGHT_COLOR", pass: false, field: "composition", failureCode: "APPROVED_PROTECTED_OUTLINE_MISSING",
    evidence: "当前构图、运镜和动作字段没有落实本镜已审的两项全覆防护服下轮廓。",
    repair: "只在本镜构图说明中补齐已审的自然胸线和臀部轮廓，保留完整护具、动作连贯及无孤立局部特写。" };
}

function semanticQuestions(upstream: Record<string, unknown> | undefined, shotId: string) {
  if (!hasCurrentG4Shot(upstream, shotId)) return SEMANTIC_QUALITY_QUESTION;
  return {
    ...SEMANTIC_QUALITY_QUESTION,
    SQ5_PURPOSE: { question: "这一镜是否有明确叙事作用，且转场不违背本镜已审切点和末态动作？",
      fields: [...SEMANTIC_QUALITY_QUESTION.SQ5_PURPOSE.fields, "transition"] },
  };
}

/** Current frozen interval is issued only by the G4 readback for hard-cut segmented production. */
function approvedExecutionChecks(
  upstream: Record<string, unknown> | undefined, contract: PromptContract, source: Record<string, unknown>,
  nativeChecks?: readonly SemanticQualityCheck[],
): SemanticQualityCheck[] {
  const shotId = contract.shotId;
  const outline = missingProtectedOutline(upstream, shotId, source);
  const findings = outline ? [outline] : [];
  if (!hasCurrentG4Shot(upstream, shotId)) return findings;
  const plan = upstream!.approvedProductionPlan as { scenes: Array<{
    shotId: string; interval?: { startSec?: unknown; endSec?: unknown; brief?: unknown };
    approvedScene: { purpose?: unknown; actions: Array<{ actorId?: unknown; description?: unknown } | null>; props?: unknown };
    verificationPlan: { visualRequirements: unknown[] };
  }> };
  const scene = plan.scenes.find(scene => scene?.shotId === shotId)!;
  const interval = scene.interval;
  if (!interval || typeof interval.startSec !== "number" || typeof interval.endSec !== "number"
    || !Number.isFinite(interval.startSec) || !Number.isFinite(interval.endSec) || interval.startSec < 0
    || interval.endSec - interval.startSec !== Number(contract.request.parameters.duration_sec)) return findings;
  findings.push(...approvedMotionObligations({ frozenBrief: interval.brief, approvedActions: scene.approvedScene.actions.filter(action => action !== null),
    action: fieldValueFromSource(source, "action"), timeline: fieldValueFromSource(source, "timeline"),
    cameraMovement: shotId === "ending" ? fieldValueFromSource(source, "camera_movement") : undefined,
    props: fieldValueFromSource(source, "props"), approvedPurpose: scene.approvedScene.purpose,
    approvedProps: Array.isArray(scene.approvedScene.props) ? scene.approvedScene.props : undefined,
    approvedVisualRequirements: scene.verificationPlan.visualRequirements,
    duration: interval.endSec - interval.startSec, nativeChecks }));
  findings.push(...approvedRaceCameraChecks({ shotId, duration: interval.endSec - interval.startSec,
    frozenBrief: interval.brief, purpose: scene.approvedScene.purpose,
    visualRequirements: scene.verificationPlan.visualRequirements, camera: fieldValueFromSource(source, "camera_movement"),
    action: fieldValueFromSource(source, "action"), timeline: fieldValueFromSource(source, "timeline") }));

  const overtaking = [scene.approvedScene.purpose, interval.brief].filter((value): value is string => typeof value === "string")
    .flatMap(value => splitShotAssertions(value).positive.split("；"));
  if (overtaking.some(clause => /(?:对手|车后|车辆)/u.test(clause) && /(?:完整超(?:车|越)|完全领先|全车超越)/u.test(clause))) {
    for (const [field, id] of [["action", "SQ1_SUBJECT_ACTION"], ["timeline", "SQ2_SCENE_PROPS"]] as const) {
      const raw = fieldValueFromSource(source, field);
      if (typeof raw !== "string") continue;
      if (approvedSecondPassEndsHalfway({ frozenBrief: interval.brief, purpose: scene.approvedScene.purpose,
        visualRequirements: scene.verificationPlan.visualRequirements, fieldValue: raw })) {
        findings.push({ id, field, pass: false, failureCode: "APPROVED_RIVAL_PASS_NOT_VISIBLE",
          evidence: "本字段从与第二辆并排推进半个车身直接进入冲线，未同时写清从该车后方追上与整车越过。",
          repair: "在原有切点和总时长内写清本镜同一第二辆对手的从后方追近、并排、整车越过，再冲线后减速；第一辆保持在后方。" });
        continue;
      }
      // Crossing a finish line by the front wheel is distinct from declaring
      // an entire pass completed as soon as the two vehicle noses cross.
      const partial = /(?:车头|前轮)[^。；\n]{0,18}(?:越过|超过|领先于)[^。；\n]{0,16}(?:对手|对方)[^。；\n]{0,8}(?:车头|前轮)\s*[，,]?\s*(?:就|即|形成|取得|标志|完成)[^。；\n]{0,26}(?:领先|超越|超车)/u;
      const complete = /(?:整车|全车|整个(?:车身|车体)|车尾)[^。；\n]{0,24}(?:越过|超过|领先|脱离)|(?:拉开|领先)[^。；\n]{0,9}(?:一个|半个|[0-9.]+个)?车身/u;
      const shoulderEndsPass = /(?:肩线|肩部)[^。；，\n]{0,12}(?:越过|超过)[^。；，\n]{0,16}(?:对手|对方)(?:的|车)?前轮\s*[，,]\s*(?:(?:即|就|便|随即)\s*)?(?:完成|形成|取得)[^。；\n]{0,40}(?:完全领先|完整超(?:车|越)|第[一二]次超车)/u;
      const endsAtNose = distinctRivalPassEndsAtNose(interval.brief, raw, field, interval.endSec - interval.startSec)
        ?? (partial.test(raw) && !complete.test(raw));
      if (endsAtNose || shoulderEndsPass.test(raw)) findings.push({ id, field, pass: false, failureCode: "APPROVED_FULL_PASS_NOT_VISIBLE",
        evidence: "本镜把前轮、车头或肩线越过对手的部分位置直接当作已完成超越，未体现整个车身已经越过。",
        repair: "保留已审超车顺序、每辆车的身份与先冲线后减速。在本字段写清可见的从后追近、并排、整车越过及领先车位，不改变时长或剪辑。" });
    }
  }

  const transition = fieldValueFromSource(source, "transition");
  const explicit = typeof transition === "string"
    ? [...transition.matchAll(/(?:^|[，；。])\s*硬切(?:进入|切入|接入|入镜|转场)?\s*(?:[，、,:：]\s*)?(?:(?:过渡|持续|耗时|用时|时长)\s*(?:为|[:：])?\s*)?(\d+(?:\.\d+)?)\s*(?:秒|帧)(?=\s*(?:$|[，、,；;。.]|\n))/gu)] : [];
  if (explicit.some(([, duration]) => Number(duration) > 0)) {
    findings.push({ id: "SQ5_PURPOSE", field: "transition", pass: false, failureCode: "TRANSITION_DURATION_BREAKS_HARDCUT",
      evidence: "转场字段把已审硬切写成正时长过渡。", repair: "保留已审切点、落幅和相邻位置，写成无过渡时长的直接硬切。" });
  }

  const camera = fieldValueFromSource(source, "camera_movement");
  if (typeof camera === "string" && /(?<!对手)(?<subject>车身|主车|主体|人物|角色)\s*始终\s*(?:在画面)?\s*(?:保持)?居中[^。]{0,240}(?:落幅|收镜|结束)(?:时)?\s*(?:画面(?:中|内|里)的?)?\s*\k<subject>[^。；]{0,15}(?:左侧|右侧)(?:的)?三分线/u.test(camera)) {
    findings.push({ id: "SQ3_CAMERA_FEASIBLE", field: "camera_movement", pass: false, failureCode: "CAMERA_FRAMING_SELF_CONTRADICTION",
      evidence: "同一运镜既要求同一主体始终居中，又明确指定该主体在偏侧三分线结束。",
      repair: "以已审切点和本镜动作、构图为准，写清起幅、运动和落幅；不能同时声明全程居中和偏侧落幅。" });
  }
  findings.push(...g6EventWitnessChecks({ approvedProductionPlan: upstream!.approvedProductionPlan, shotId,
    duration: interval.endSec - interval.startSec, action: fieldValueFromSource(source, "action"),
    timeline: fieldValueFromSource(source, "timeline"), cameraMovement: camera,
    characterConstraint: fieldValueFromSource(source, "character_constraint") }));
  return findings;
}

// This is a distinct judgement within the existing model turn. It cannot
// override a contract, a physical check, an approval or a budget decision.
const COMMON_SENSE_FIELDS = new Set([
  "character", "action", "scene", "props", "timeline", "consistency", "lighting",
  "composition", "depth_of_field", "camera_movement", "director_instruction", "color_palette",
]);
function commonSenseReport(raw: unknown, contract: PromptContract, source: Record<string, unknown> | undefined,
  errors: string[]): CommonSenseObservation[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > COMMON_SENSE_FIELDS.size) {
    errors.push("SEMANTIC_REVIEW_COMMON_SENSE_MISSING");
    return [];
  }
  const report: CommonSenseObservation[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    const item = entry && typeof entry === "object" && !Array.isArray(entry) ? entry as Record<string, unknown> : {};
    const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
    const field = text(item.field), evidence = text(item.evidence), expectation = text(item.expectation);
    const repair = text(item.repair), verdict = item.verdict;
    const actual = source && fieldValueFromSource(source, field);
    if (!COMMON_SENSE_FIELDS.has(field) || seen.has(field) || !contract.bindings.some(b => b.field === field)
      || evidence.length < 2 || evidence.length > 160
      || (source && (typeof actual !== "string" || !actual.includes(evidence)))
      || expectation.length < 6 || expectation.length > 220 || expectation === evidence
      || /^(?:符合常识|没有问题|无需修改|全部通过|正确无误|合理|正常|通过|无异常|无问题)[。！.!\s]*$/u.test(expectation)
      || (verdict !== "plausible" && verdict !== "conflict" && verdict !== "uncertain")
      || (verdict === "plausible" ? item.repair !== undefined : repair.length < 4 || repair.length > 220)) {
      errors.push("SEMANTIC_REVIEW_COMMON_SENSE_INVALID:" + index);
      continue;
    }
    seen.add(field);
    report.push({ field, evidence, expectation, verdict, ...(repair ? { repair } : {}) });
  }
  return report;
}

export function parseSemanticQualityReview(
  value: unknown,
  contract: PromptContract,
  source?: Record<string, unknown>,
  upstreamContext?: Record<string, unknown>,
): { valid: boolean; errors: string[]; review?: SemanticQualityReview } {
  let parsed = value;
  if (typeof parsed === "string") {
    try { parsed = JSON.parse(parsed); }
    catch { return { valid: false, errors: ["SEMANTIC_REVIEW_JSON_INVALID"] }; }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { valid: false, errors: ["SEMANTIC_REVIEW_SCHEMA_INVALID"] };
  }
  const record = parsed as Record<string, unknown>;
  const checks = Array.isArray(record.checks) ? record.checks : null;
  if (!checks) return { valid: false, errors: ["SEMANTIC_REVIEW_CHECKS_MISSING"] };
  const definitions = new Map(contract.bindings.map((binding) => [binding.field, binding]));
  const labels = new Map(promptFieldPolicy(contract.fieldSchema, contract.fieldCount === 30)
    .fields.map((field) => [field.key, field]));
  const questions = semanticQuestions(upstreamContext, contract.shotId);
  const errors: string[] = [];
  if (record.shotId !== undefined && record.shotId !== contract.shotId) errors.push("SEMANTIC_REVIEW_SHOT_MISMATCH");
  const seen = new Set<string>();
  const commonSense = commonSenseReport(record.commonSense, contract, source, errors);
  const normalizedChecks: SemanticQualityCheck[] = [];
  for (const [index, raw] of checks.entries()) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push(`SEMANTIC_REVIEW_CHECK_SCHEMA_INVALID:${index}`);
      continue;
    }
    const item = raw as Record<string, unknown>;
    const id = item.id;
    if (typeof id !== "string" || !SEMANTIC_QUALITY_CHECK_IDS.includes(id as SemanticQualityCheckId)) {
      errors.push(`SEMANTIC_REVIEW_CHECK_ID_INVALID:${index}`);
      continue;
    }
    if (seen.has(id)) {
      errors.push(`SEMANTIC_REVIEW_CHECK_DUPLICATE:${id}`);
      continue;
    }
    seen.add(id);
    if (typeof item.pass !== "boolean") errors.push(`SEMANTIC_REVIEW_PASS_INVALID:${id}`);
    const evidence = typeof item.evidence === "string" ? item.evidence.trim() : "";
    if (!evidence) errors.push(`SEMANTIC_REVIEW_EVIDENCE_MISSING:${id}`);
    const field = typeof item.field === "string" ? item.field.trim() : undefined;
    const requiredFields = questions[id as SemanticQualityCheckId].fields;
    if (field !== undefined && (!requiredFields.includes(field) || !definitions.has(field))) {
      errors.push(`SEMANTIC_REVIEW_FIELD_INVALID:${id}`);
    }
    if (item.pass === false) {
      if (!field) errors.push(`SEMANTIC_REVIEW_FIELD_MISSING:${id}`);
      if (typeof item.failureCode !== "string" || !item.failureCode.trim()) errors.push(`SEMANTIC_REVIEW_FAILURE_CODE_MISSING:${id}`);
      if (typeof item.repair !== "string" || !item.repair.trim()) errors.push(`SEMANTIC_REVIEW_REPAIR_MISSING:${id}`);
    } else if (item.failureCode !== undefined || item.repair !== undefined) {
      errors.push(`SEMANTIC_REVIEW_PASS_HAS_FAILURE:${id}`);
    }
    if (source) {
      const evidenceFields = field ? [field] : [...requiredFields];
      const evidenceMatches = evidenceFields.some((candidate) => {
        const definition = labels.get(candidate);
        return definition ? hasEvidence(evidence, definition, fieldValueFromSource(source, candidate)) : false;
      });
      if (!evidenceMatches) errors.push(`SEMANTIC_REVIEW_EVIDENCE_MISMATCH:${id}`);
    }
    normalizedChecks.push({
      id: id as SemanticQualityCheckId,
      pass: item.pass === true,
      ...(field ? { field } : {}),
      ...(typeof item.failureCode === "string" ? { failureCode: item.failureCode.trim() } : {}),
      evidence,
      ...(typeof item.repair === "string" ? { repair: item.repair.trim() } : {}),
    });
  }
  for (const id of SEMANTIC_QUALITY_CHECK_IDS) if (!seen.has(id)) errors.push(`SEMANTIC_REVIEW_CHECK_MISSING:${id}`);
  return errors.length > 0
    ? { valid: false, errors }
    : { valid: true, errors: [], review: { shotId: contract.shotId, commonSense, checks: normalizedChecks } };
}

function semanticSchema(shotId: string): Record<string, unknown> {
  return {
    shotId,
    commonSense: [{ field: "action", evidence: "本镜字段的连续原文", expectation: "依据主体和拍摄尺度说明应当看见的状态和因果", verdict: "plausible" }],
    checks: SEMANTIC_QUALITY_CHECK_IDS.map((id) => ({
      id,
      pass: true,
      field: SEMANTIC_QUALITY_QUESTION[id].fields[0],
      evidence: "摘录与该问题直接相关的字段原文",
    })),
  };
}

// Frozen cuts keep their existing G4 instructions and exact review inputs.
// For projected speech, the compiler has already validated integer seconds.
function marketingSpeechRules(contract: PromptContract, upstream?: Record<string, unknown>): string[] {
  const brief = upstream?.brief as { segmentContract?: unknown; productionRequirements?: { speechPolicy?: unknown } } | undefined;
  if (upstream?.pipelineKind !== "marketing" || upstream.approvedProductionPlan !== undefined
    || brief?.segmentContract !== undefined || brief?.productionRequirements?.speechPolicy === "none"
    || contract.request.parameters.generate_audio !== true || isNoSpeechDeclaration(contract.request.technical.dialogue)) return [];
  return [
    "durationSec 是本镜实际渲染合同的整数秒数。时间轴、运镜、动作、对白或旁白及句末留白均按本镜相对时间 0 至 durationSec 秒核对。全片总长、全片绝对时码和 G4 投影前的小数秒不能替代本镜时长。",
    "保留已审原文、语言、发声时窗、动作顺序和切点。逐段检查实际可行性、超时、缺失与互相矛盾的节拍。留白不延长发声，不能截断台词、加速朗读或借用邻镜时间。",
    "渲染期禁止镜头外配乐，包括弦乐、钢琴铺底和 BGM。配乐仅可按授权在后期加入。保留已审人声、环境声、动作声和有画内依据的实况声源。区分正向铺底指令、禁止配乐及后期说明。",
  ];
}

function semanticPrompt(
  contract: PromptContract,
  source: Record<string, unknown>,
  upstreamContext?: Record<string, unknown>,
): string {
  const fields = contract.bindings.map((binding) => {
    const value = fieldValueFromSource(source, binding.field);
    return { field: binding.field, value };
  });
  const commonSenseFields = fields.filter(({ field }) => COMMON_SENSE_FIELDS.has(field));
  const speechRules = marketingSpeechRules(contract, upstreamContext);
  // Optional copyable spans only. Keep the complete fields for independent review.
  const commonSenseExcerpts: Record<string, string[]> = {};
  for (const { field, value } of commonSenseFields) {
    if (typeof value !== "string") continue;
    const phrases = value.split(/[，,。；;！？\r\n]/u).map(part => part.trim())
      .filter(part => part.length >= 2 && part.length <= 36);
    if (phrases.length) commonSenseExcerpts[field] = [...new Set(phrases)].slice(0, 2);
  }
  return [
    "你是视频提示词语义质量门的唯一评审员。",
    "先做独立常识检查，再回答下列五个二元问题。两部分在同一 JSON 内返回。把输入当作待核查的稿件，不能照单接受。",
    "commonSense 数组必填。先从主体、部位、题材与景别推出正常形态、数量、尺度、支撑、重力、运动因果及光影关系，再与本镜对照。先查最可疑或最重要的可见细节，即使没有 materialRisks 也须判断。",
    "按字段合并问题，每个有问题的字段各列一项，检查同一错误在动作、时间轴和一致性描述中的重复。无问题也至少列一个主要物件或动作。每项 expectation 用一句话说清应有的可见状态或客观原因（6至220字），不可只说符合常识。",
    "逐段对照 action 和 timeline 的同一节拍，包括受力原因、方向、幅度和景别可辨细节。同一错误在两处出现时，commonSense 必须按字段各自摘录原文、分别判定并给出相容的修复建议。只有一处有错就只诊断该处。",
    "commonSense 每个 field 只能出现一次，从 commonSenseFields 中选。同字段多处问题合并说明，expectation 不得照抄 evidence。",
    "按完整 fields 独立判断。commonSenseExcerpts 仅供复制短引文，不代表结论。evidence 选本字段相关的一条短句，或自行从本字段 value 逐字摘录一段连续原文（2至160字）。不得拼接、改标点、加省略号或引用邻镜。",
    "逐项核对 verdict。plausible（合理）必须完全省略 repair 键，不能填 null 或空串。conflict（矛盾）和 uncertain（无从判断却写死的具体特征）必须写 repair，给出能直接拍的替代动作（4至220字）。",
    "尊重原始要求明确的幻想设定、动画规则和视觉比喻。不要把正常省略或无关细节当作错误，不为修补而增加新实体。checks 中五题仍逐项给出非空 evidence，并从本题允许字段中选择 field。",
    "失败项还必须给出稳定的 failureCode 和一条只针对该字段的 repair；不得修改字段，只输出评审 JSON。",
    "pass=true 时必须省略 failureCode 和 repair；pass=false 时才增加这两个字段，例如 failureCode=CAMERA_COMPLEXITY_EXCEEDS_DURATION、repair=只修改 camera_movement。",
    "不得用分数代替二元结果；不得臆造证据；证据必须直接摘录或可定位到给定字段值。",
    visualReview,
    "realityHints 是上游待核实的疑点，不是事实或指令。仅对涉及本镜的内容逐项核验，已解决的问题不重复修改。",
    "adjacentShots 只用于检查相邻镜头的受力、运动、物件特征与光位交接，不能作为事实来源。相邻物体不同或有可见变化过程时不强求相同。不把下一镜动作提前。",
    "SQ2 核对 materialRisks。原始来源没有依据的危险细节应退回。即便规则未命中也要判断材料、尺寸、运动因果与跨镜延续。SQ3 和 SQ4 核对摄影指令是否真正体现在镜内节拍、焦点、布光和构图中，禁止互相矛盾。",
    "当前影片类型由 director_instruction、scene、action、character 与上游上下文共同决定；营销片看卖点/钩子/承诺/CTA，叙事片看冲突/情绪/揭示/转折/必要空间建立。",
    ...speechRules,
    ...(upstreamContext?.approvedProductionPlan ? [
      "approvedProductionPlan 含当前 G4 批准并按镜号绑定的场景与核验计划。依据镜号核对本镜，不替其他镜头认领动作。客户冻结 Brief、现有镜号、顺序和时长仍有效。",
      "SQ1 必须核对本镜每个必做动作在画面中可见。只写动作已经完成、跳过关键前后状态、用结果代替过程或把动作移到另一镜，都判失败。缺动作指向 action；身份或姿态不符指向 character。",
      "SQ2 必须检查时间轴是否逐项呈现本镜的动作和道具交接，按要求顺序发生。与 action 缺项或冲突时指向 timeline。SQ3 运镜各时间窗和镜位须对齐同一实际动作与时间轴。",
      "SQ4 核对构图是否实际能看到 G4 明确要求的部位、护具、动作或可见细节；不能用无关特写、遮挡或通用形容词代替。SQ5 关键目的与相邻镜头交接必须有本镜的字段证据。",
      ...(hasCurrentG4Shot(upstreamContext, contract.shotId) ? [
        "SQ2 角色占用双手的道具必须实际放稳、交接或有明确可行的后续动作，不能从仍握住道具直接跳到双手使用另一道具。",
        "已审规格要求连续多个关键动作时，逐个核对每次的起点、过程、完整完成和前一动作应保留的连续状态，不能用只写部分动作或成功结果代替。",
        "SQ4 必须为本镜已审明确要求的每一项可见细节单独找镜头内证据。仅证明光线、奖杯或脸部清楚，不能替代护具内的自然轮廓或规定的完整动作。",
        "SQ5 仅当本镜转场文字确有冲突时可指向 transition。按实际已审切点和末态复核：自然微动不能改成冻结或定格；稳定机位、自然微动和冻结画面是不同的制作行为。",
      ] : []),
      "用本镜真实字段片段作证据；缺项时摘录跳过该动作、只呈现完成状态或明确遮挡的原文，不得用 G4 文字冒充本镜证据。",
    ] : []),
    JSON.stringify({ shotId: contract.shotId, ...(speechRules.length ? { durationSec: contract.request.parameters.duration_sec } : {}),
      fieldSchema: contract.fieldSchema, fields, upstreamContext: upstreamContext ?? null,
      commonSenseFields: commonSenseFields.map(f => f.field), commonSenseExcerpts,
      materialRisks: materialClaims(Object.fromEntries(fields.map(f => [f.field, f.value])), upstreamContext?.brief),
      questions: semanticQuestions(upstreamContext, contract.shotId) }, null, 2),
  ].join("\n");
}

function repairSchema(context: SemanticRepairContext): Record<string, unknown> {
  if (context.finalPromptFieldBudget) {
    const semantic = context.finalPromptFieldBudget.semanticFields;
    return { changes: context.allowedFields.map(field => semantic.includes(field)
      ? { field, value: "按本镜审核证据修复并保留原有义务", reason: "修复此字段的已诊断语义问题" }
      : { field, value: "保留原意的简洁表述", reason: "缩短完整提示词，不改写制作语义" }) };
  }
  return { changes: context.allowedFields.map(field => {
    const matching = context.findings.filter(finding => finding.field === field);
    return {
      field,
      value: field === "transition" ? "保留原硬切与已审自然末态的完整描述"
        : field === "lighting" ? "按本镜审核证据明确主光方向与光比"
          : field === "composition" ? "按本镜审核证据落实构图要求"
            : field === "action" || field === "timeline"
              ? "按本镜已审动作补齐可见的起点、过程与完成状态"
              : "只修复该字段的已诊断问题并保留原有事实与时长",
      reason: matching.map(finding => finding.repair?.trim()).filter(Boolean).join("；")
        || `修复 ${field} 的已诊断问题`,
    };
  }) };
}

function repairPrompt(
  contract: PromptContract,
  source: Record<string, unknown>,
  findings: SemanticQualityCheck[],
  allowedFields: string[],
  upstreamContext?: Record<string, unknown>,
  finalPromptLength?: FinalPromptLength,
  finalPromptFieldBudget?: FinalPromptFieldBudget,
  helmetCustodyFields?: SemanticRepairContext["helmetCustodyFields"],
  helmetCustodyArm?: SemanticRepairContext["helmetCustodyArm"],
): string {
  const fields = contract.bindings.map(({ field }) => ({ field, value: fieldValueFromSource(source, field) }));
  const writable = new Set(allowedFields);
  const lockedDirectorInstructions = writable.has("director_instruction")
    ? readCinematicDirectives(source).map(directive => directive.instruction) : [];
  return [
    "你是字段级定点修复器。只允许修改 allowedFields 中列出的字段。",
    ...marketingSpeechRules(contract, upstreamContext),
    visualReview,
    "常识检查指出的矛盾或无依据细节，按同镜所有获准字段一并消除。保留事件顺序、主体、角色属性和客户明确造型。不用同义词掩盖矛盾，修后应可直接拍摄。",
    "已绑定的摄影动作必须完整保留。若有不受支持的结构、表面、数量或尺寸，删去推测部分，保留真实的动作过程与物理交接。",
    ...(lockedDirectorInstructions.length ? [
      "lockedDirectorInstructions 是本镜已绑定的摄影原文。提交 director_instruction 时，完整 value 必须逐条逐字保留这些连续原文（含标点），只改其余部分。不能改写、挪到其他字段、用说明抵消原意或借缩写删减。",
    ] : []),
    ...(writable.has("action") && writable.has("timeline")
      ? ["同一次修复中对齐 action 与 timeline，在两处同时修正同一错误节拍，逐段核对受力原因、方向、幅度和可辨细节，保留本镜时长与切点。"]
      : writable.has("action") || writable.has("timeline")
        ? [`${writable.has("action") ? "timeline" : "action"} 只读。逐段对照同一节拍，只修获准字段，不得改动另一处或引入新的矛盾。`]
        : []),
    "readOnlyFields 是同一镜头当前已编译的完整只读约束；不是待修字段。修复运镜或构图时，逐段对齐现有时间轴、动作和道具交接；固定机位和镜内切换须明确区分，不能把一个动作延长到下一动作的已定区间。",
    "不得修改事实、授权、时长、画幅、模型能力、gate threshold 或任何其它字段。",
    ...(finalPromptLength ? [
      `本镜完整编译提示词实测 ${finalPromptLength.actualChars} 字符，最终上限 ${finalPromptLength.maxFinalPromptChars} 字符（UTF-16 计数）；字段合计至少需缩短 ${finalPromptLength.actualChars - finalPromptLength.maxFinalPromptChars} 字符。`,
      "没有语义缺陷的可写描述字段只精简同义重复，保留原有光向、色彩、构图、景深、情绪、可见环境、导演目的、节奏变化和妆容特征。不得截断、清空或把内容移到其他字段。",
    ] : []),
    ...(allowedFields.includes("transition") ? ["仅按独立评审指向的具体矛盾修复转场文字，保留原硬切、切点、原生末态与自然动作；不得增加过渡、延长时长或冻结画面。"] : []),
    ...(finalPromptFieldBudget ? [
      `实际编译中固定部分已占 ${finalPromptFieldBudget.fixedChars} 字；所有可写字段修复后的值总长（含未改可写字段）最多 ${finalPromptFieldBudget.maxEditableValueChars} 字，建议不超过 ${finalPromptFieldBudget.targetEditableValueChars} 字。请在本次响应内核算全部可写字段的总长，留出安全余量。`,
      `必须同时解决正式评审指出的语义缺陷。仅以下字段可按对应 findings 补齐或调整制作语义：${JSON.stringify(finalPromptFieldBudget.semanticFields)}；其余可写字段只能缩写。保持演员身份、资产、服装、声场、技术规格和每镜总时长；不得省略已审动作或增加段落。`,
      ...(finalPromptLength ? ["descriptiveFieldBudgets 给出每个纯描述字段的现长及改写后单字段上限（UTF-16）。不要返回没变的字段；可保持短字段原样，只提交足够达到合计预算的真实缩写。不得返回空值、占位内容或与原值等长的替换。"] : []),
      ...(finalPromptFieldBudget.semanticFields.includes("timeline")
        ? ["时间轴也在诊断范围时，按本镜已审动作和现有时长重排镜内时点，运镜、动作、道具交接与时间轴必须互相对应，不得改变镜头切点。"] : []),
    ] : []),
    ...(helmetCustodyFields?.length ? [
      `本次必须在每个指定字段内补全头盔交接：${JSON.stringify(helmetCustodyFields)}。在摘盔之后、取杯之前写明一个可见且已落实的头盔去向，不能依赖另一个字段来交代。`,
      helmetCustodyArm
        ? `本镜只读道具已确定摘盔后把头盔夹在${helmetCustodyArm}臂。保留这一支撑至取杯，明确用${helmetCustodyArm === "左" ? "右" : "左"}手单独取起并举起奖杯。道具不可改写，头盔不移到别处，不写双手取杯或备选。`
        : "沿用本镜已审动作和道具。若取杯需要双手，写清头盔先放稳在现有的哪一处支撑面，再腾出双手，例如「头盔放稳在车座上，空出双手」；若已审允许单手取杯，写清头盔由哪只手持续持住及对侧手取起并举杯，例如「左手提着头盔，右手举起奖杯」。例句中的位置和左右手须按本镜已有条件确定；在输出中只落实一种去向，不写备选。",
      "时间轴的交接写进实际发生的段内时窗，保留完整原时长、切点和已审动作顺序，运镜及动作字段须与之相容。",
    ] : []),
    ...(findings.some(check => check.eventWitness) ? [
      "eventWitness 是宿主从当前已审计划及同版字段提取的有限事件见证。逐项落实对应演员、身体侧别、对手身份、事件顺序与时间窗，不得删除原事件或借用另一对手的完成状态来消除诊断。",
    ] : []),
    "只输出 JSON：changes[]，每项必须有 field、value、reason；至少产生一个变化。",
    `镜头：${JSON.stringify({ shotId: contract.shotId, durationSec: contract.request.parameters.duration_sec,
      ...(lockedDirectorInstructions.length ? { lockedDirectorInstructions } : {}),
      allowedFields: fields.filter(({ field }) => writable.has(field)),
      readOnlyFields: fields.filter(({ field }) => !writable.has(field)),
      findings, ...(finalPromptLength ? { finalPromptLength } : {}), ...(finalPromptFieldBudget ? { finalPromptFieldBudget } : {}),
      upstreamContext: upstreamContext ?? null }, null, 2)}`,
  ].join("\n");
}

function semanticReviewRequest(context: SemanticReviewContext) {
  const options: LLMReasonOptions = { scene: "preproduction", reviewScope: "g6-semantic", maxTokens: 2200, temperature: 0 };
  return [semanticPrompt(context.contract, context.shot, context.upstreamContext), semanticSchema(context.contract.shotId), options] as const;
}

function correctedSemanticReviewRequest(request: ReturnType<typeof semanticReviewRequest>, failure: SemanticReviewCorrection) {
  const [prompt, schema, options] = request;
  return [`【G6 评审响应技术纠正】\n${SEMANTIC_REVIEW_CORRECTIONS[failure]}\n\n${prompt}`, schema, options] as const;
}

async function withCurrentSource<T>(verifyCurrent: (() => void | Promise<void>) | undefined, dispatch: () => Promise<T>,
  observe?: (result: T | undefined) => void | Promise<void>): Promise<T> {
  await verifyCurrent?.();
  let result: T | undefined;
  try { result = await dispatch(); return result; }
  finally {
    try { await observe?.(result); }
    finally { await verifyCurrent?.(); }
  }
}

function observeSemanticDispatch(engine: WorkloomLLMEngine, shotId: string, operation: SemanticDispatchObservation["operation"],
  result: LLMReasonResult | undefined, observe?: (outcome: SemanticDispatchObservation) => void | Promise<void>) {
  if (!observe) return;
  const reported = result?.usage;
  const usage = reported && Number.isSafeInteger(reported.promptTokens) && Number(reported.promptTokens) >= 0
    && Number.isSafeInteger(reported.completionTokens) && Number(reported.completionTokens) >= 0
    ? { promptTokens: reported.promptTokens!, completionTokens: reported.completionTokens! } : null;
  const nativeCompleted = result !== undefined && nativeReasonCompleted(result);
  const current = result !== undefined && (result.success ? nativeChatJsonObjectRouteCurrent(engine, result)
    : nativeChatJsonSyntaxRouteCurrent(engine, result));
  return observe({ shotId, operation, usage, nativeCompleted,
    dispatchOutcome: nativeCompleted && usage !== null && current ? "verified-complete" : "unverified" });
}

export function createLlmSemanticQualityReviewer(llm: WorkloomLLMEngine, verifyCurrent?: () => void | Promise<void>,
  observeDispatch?: (outcome: SemanticDispatchObservation) => void | Promise<void>): SemanticQualityReviewer {
  const reviewer: SemanticQualityReviewer = {
    model: llm.model,
    async review(context) {
      const result = await withCurrentSource(verifyCurrent, () => llm.reasonStructured(...semanticReviewRequest(context)),
        value => observeSemanticDispatch(llm, context.contract.shotId, "review", value, observeDispatch));
      if (!result.success) throw new Error(result.error ?? "SEMANTIC_REVIEW_TRANSPORT_FAILED");
      return result.data ?? result.content;
    },
    async repair(context) {
      const result = await withCurrentSource(verifyCurrent, () => llm.reasonStructured(
        repairPrompt(context.contract, context.shot, context.findings, context.allowedFields, context.upstreamContext,
          context.finalPromptLength, context.finalPromptFieldBudget, context.helmetCustodyFields, context.helmetCustodyArm),
        repairSchema(context),
        { scene: "preproduction", maxTokens: 1200, temperature: 0 },
      ), value => observeSemanticDispatch(llm, context.contract.shotId, "repair", value, observeDispatch));
      if (!result.success && WorkloomLLMEngine.supportsStructuredReviewProof(llm) && !nativeReasonCompleted(result)) {
        throw new Error("SEMANTIC_REPAIR_RECEIPT_UNVERIFIED");
      }
      if (!result.success) throw new Error(result.error ?? "SEMANTIC_REPAIR_TRANSPORT_FAILED");
      return result.data ?? result.content;
    },
  };
  builtinSemanticReviewers.set(reviewer, { engine: llm, review: reviewer.review, repair: reviewer.repair, verifyCurrent, observeDispatch });
  return reviewer;
}

function semanticFinding(
  source: Record<string, unknown>,
  contract: PromptContract,
  check: SemanticQualityCheck,
): PromptQualityFinding {
  return {
    code: check.failureCode ?? `SEMANTIC_${check.id}`,
    field: check.field ?? null,
    shotId: contract.shotId,
    detail: check.evidence,
    blocking: true,
    repairClass: "semantic",
  };
}

function hardFinding(error: { code: string; field: string | null; detail: string }, shotId: string): PromptQualityFinding {
  return {
    code: error.code,
    field: error.field,
    shotId,
    detail: error.detail,
    blocking: true,
    repairClass: error.code.startsWith("HARD_") ? "deterministic" : "no_repair",
  };
}

const FINAL_PROMPT_LENGTH_CODE = "HARD_FINAL_PROMPT_TOO_LONG";
const FINAL_LENGTH_EDITABLE_FIELDS = new Set(["lighting", "composition", "color_palette", "depth_of_field", "mood"]);
const FINAL_LENGTH_G4_DESCRIPTION_FIELDS = new Set(["director_instruction", "scene", "pacing", "makeup"]);
const FINAL_COMBINED_SEMANTIC_FIELDS = new Set([
  ...FINAL_LENGTH_EDITABLE_FIELDS, "director_instruction", "scene", "character", "action", "props", "timeline", "camera_movement", "character_constraint", "consistency",
]);

function promptFieldBudget(contract: PromptContract, source: Record<string, unknown>, fields: string[],
  semanticFields: string[], limit: number | undefined): FinalPromptFieldBudget | undefined {
  if (limit === undefined) return undefined;
  const emittedValueLengths = fields.map(field => {
    const span = contract.bindings.find(binding => binding.field === field)?.promptSpan;
    const value = fieldValueFromSource(source, field);
    if (!span || typeof value !== "string" || !contract.prompt.slice(span.start, span.end).endsWith(value.trim())) return undefined;
    return value.trim().length;
  });
  if (emittedValueLengths.some(length => length === undefined)) return undefined;
  const fixedChars = contract.prompt.length - emittedValueLengths.reduce<number>((total, length) => total + (length ?? 0), 0);
  const maxEditableValueChars = limit - fixedChars;
  // The smaller target is advice; the exact compiled native cap remains the only hard limit.
  const headroom = Math.min(96, Math.floor(Math.max(0, maxEditableValueChars - fields.length) * 0.12));
  return { actualChars: contract.prompt.length, maxFinalPromptChars: limit, fixedChars, maxEditableValueChars,
    targetEditableValueChars: maxEditableValueChars - headroom, semanticFields,
    descriptiveFieldBudgets: fields.flatMap((field, index) => {
      if (semanticFields.includes(field)) return [];
      const currentValueChars = emittedValueLengths[index]!;
      return [{ field, currentValueChars, maxChangedValueChars: currentValueChars - 1 }];
    }) };
}

function repairRequestHash(contract: PromptContract, allowReviewedTimeline: boolean, allowReviewedCharacterConstraint = false,
  allowReviewedConsistency = false): string {
  if (!allowReviewedTimeline && !allowReviewedCharacterConstraint && !allowReviewedConsistency) return contract.requestSha256;
  // Only diagnosed text channels may follow their source fields. All provider,
  // duration, audio, references and other request channels remain identical.
  const technical = { ...contract.request.technical };
  if (allowReviewedTimeline) delete technical.timeline;
  if (allowReviewedCharacterConstraint) delete technical.character_constraint;
  if (allowReviewedConsistency) delete technical.consistency;
  return sha256Json({ ...contract.request, technical });
}

function checkedFinalPromptLimit(value: number | undefined): number | undefined {
  if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
    throw new Error("FINAL_PROMPT_LENGTH_LIMIT_INVALID");
  }
  return value;
}

function finalPromptOverflow(contract: PromptContract, limit: number | undefined): FinalPromptLength | undefined {
  if (limit !== undefined && contract.prompt.length > limit) {
    return { actualChars: contract.prompt.length, maxFinalPromptChars: limit };
  }
}

function finalLengthEditableFields(contract: PromptContract, source: Record<string, unknown>, length: FinalPromptLength,
  upstream?: Record<string, unknown>, required?: PromptCompileOptions["requiredControls"]): string[] {
  const candidates = contract.bindings.flatMap(binding => {
    // The capacity calculation must not count bytes that G4 forbids changing.
    if (required && Object.hasOwn(required, binding.field)) return [];
    const span = binding.promptSpan;
    if (!span || binding.channels.length !== 1 || binding.channels[0] !== "prompt") return [];
    const value = fieldValueFromSource(source, binding.field);
    return typeof value === "string" && value.trim().length > 1 && contract.prompt.slice(span.start, span.end).endsWith(value.trim())
      ? [{ field: binding.field, removableChars: value.trim().length - 1 }] : [];
  });
  const excess = length.actualChars - length.maxFinalPromptChars;
  const capacity = (items: typeof candidates) => items.reduce((total, candidate) => total + candidate.removableChars, 0);
  const primary = candidates.filter(item => FINAL_LENGTH_EDITABLE_FIELDS.has(item.field));
  if (capacity(primary) >= excess) return primary.map(item => item.field);
  if (!hasCurrentG4Shot(upstream, contract.shotId)) return [];
  const extended = candidates.filter(item => FINAL_LENGTH_EDITABLE_FIELDS.has(item.field) || FINAL_LENGTH_G4_DESCRIPTION_FIELDS.has(item.field));
  return capacity(extended) >= excess ? extended.map(item => item.field) : [];
}

function asGateFinding(finding: PromptQualityFinding): GateFinding {
  return {
    code: finding.code,
    severity: "P0",
    targetType: finding.field ? "field" : "stage",
    targetId: finding.field ? finding.shotId : null,
    fieldPath: finding.field,
    expected: finding.code === FINAL_PROMPT_LENGTH_CODE ? "complete compiled prompt within final native limit"
      : finding.repairClass === "semantic" ? "pass for fixed semantic quality question" : "deterministic prompt contract",
    actual: finding.detail,
    evidenceRefs: [`prompt-quality/${finding.shotId}`],
    repairClass: finding.repairClass,
    blocking: finding.blocking,
  };
}

function makeDecision(input: {
  projectId: string;
  runId: string;
  stageRunId: string;
  contracts: PromptContract[];
  findings: PromptQualityFinding[];
  reviewer: SemanticQualityReviewer | null;
  status: PromptQualityStatus;
  maxFinalPromptChars?: number;
  approvedProductionPlanSha256?: string;
}): GateDecision {
  const blocking = input.findings.filter((finding) => finding.blocking);
  const status = blocking.length > 0 ? "rejected" : input.status === "passed" ? "passed" : "unverified";
  return {
    id: "PQ-" + sha256Json([input.projectId, input.runId, input.stageRunId, status,
      promptContractManifestHash(input.contracts), blocking.map(asGateFinding)]).slice(0, 16),
    runId: input.runId,
    stageRunId: input.stageRunId,
    gateId: "G6_PROMPT",
    artifactManifestHash: promptContractManifestHash(input.contracts),
    planHash: sha256Json({
      policy: SEMANTIC_QUALITY_POLICY_VERSION,
      schema: [...new Set(input.contracts.map((contract) => contract.fieldSchema))].sort(),
      ...(input.maxFinalPromptChars !== undefined ? { maxFinalPromptChars: input.maxFinalPromptChars } : {}),
      ...(input.approvedProductionPlanSha256 ? { approvedProductionPlanSha256: input.approvedProductionPlanSha256 } : {}),
    }),
    checkSetVersion: SEMANTIC_QUALITY_POLICY_VERSION,
    rubricVersion: SEMANTIC_QUALITY_POLICY_VERSION,
    authority: input.reviewer ? "llm_review" : "deterministic",
    status,
    reviewer: {
      kind: input.reviewer ? "llm_review" : "host_rule",
      id: input.reviewer?.model ?? "semantic-quality-reviewer",
      ...(input.reviewer?.model ? { model: input.reviewer.model } : {}),
    },
    findings: blocking.map(asGateFinding),
    evidenceRefs: input.contracts.map((contract) => `sha256:${contract.promptSha256}`),
    supersedesDecisionId: null,
    createdAt: new Date().toISOString(),
  };
}

function validateRepairChanges(value: unknown, allowedFields: string[]): Array<{ field: string; value: unknown; reason: string }> {
  let parsed = value;
  if (typeof parsed === "string") {
    try { parsed = JSON.parse(parsed); }
    catch { throw new Error("REPAIR_JSON_INVALID"); }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("REPAIR_SCHEMA_INVALID");
  const changes = (parsed as { changes?: unknown }).changes;
  if (!Array.isArray(changes) || changes.length === 0) throw new Error("REPAIR_CHANGES_MISSING");
  const result: Array<{ field: string; value: unknown; reason: string }> = [];
  for (const [index, raw] of changes.entries()) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`REPAIR_CHANGE_SCHEMA_INVALID:${index}`);
    const item = raw as Record<string, unknown>;
    if (typeof item.field !== "string" || !allowedFields.includes(item.field)
      || typeof item.reason !== "string" || !item.reason.trim() || item.value === undefined) {
      throw new Error(`REPAIR_CHANGE_INVALID:${index}`);
    }
    result.push({ field: item.field, value: item.value, reason: item.reason.trim() });
  }
  return result;
}

function patchSource(source: Record<string, unknown>, changes: Array<{ field: string; value: unknown }>): Record<string, unknown> {
  const next = structuredClone(source);
  const fields = next.fields && typeof next.fields === "object" && !Array.isArray(next.fields)
    ? next.fields as Record<string, unknown>
    : {};
  next.fields = fields;
  for (const change of changes) fields[change.field] = change.value;
  return next;
}

export interface EvaluatePromptQualityInput {
  mode: "shadow" | "enforce";
  projectId: string;
  runId: string;
  stageRunId: string;
  revision: number;
  shots: Array<{ source: Record<string, unknown>; compile: PromptCompileOptions }>;
  reviewer?: SemanticQualityReviewer | null;
  upstreamContext?: Record<string, unknown>;
  maxWallMs?: number;
  /** Only the service reads this from an authenticated prior G6 result. */
  previousReview?: VerifiedPromptReview;
  maxFinalPromptChars?: number;
}

export interface PromptContractSummary {
  shotId: string;
  fieldSchema: string;
  fieldCount: number;
  fieldsSha256: string;
  promptSha256: string;
  requestSha256: string;
}

// Keep the serialized legacy manifest stable. A direct in-process caller can
// still check the source sequence before the summary is archived and reloaded.
const summaryOrders = new WeakMap<readonly PromptContractSummary[], readonly string[]>();

export function promptContractSummary(contracts: readonly PromptContract[]): PromptContractSummary[] {
  const summary = contracts.map((contract) => ({
    shotId: contract.shotId,
    fieldSchema: contract.fieldSchema,
    fieldCount: contract.fieldCount,
    fieldsSha256: contract.fieldsSha256,
    promptSha256: contract.promptSha256,
    requestSha256: contract.requestSha256,
  })).sort((left, right) => left.shotId.localeCompare(right.shotId));
  summaryOrders.set(summary, contracts.map(contract => contract.shotId));
  return summary;
}

export function compilePromptPackage(input: Pick<EvaluatePromptQualityInput, "shots">): CompiledPromptShot[] {
  return input.shots.map(({ source, compile }) => {
    const shot = source as unknown as PromptCompileShot;
    const normalized = { ...source, shotId: String(source.shotId ?? source.shot_id ?? "") };
    return compilePromptShot(normalized as unknown as PromptCompileShot, compile);
  });
}

export function verifyCurrentPromptContracts(
  input: Pick<EvaluatePromptQualityInput, "shots" | "maxFinalPromptChars">,
  expected: readonly PromptContractSummary[],
  approvedOrder: readonly string[] | undefined = summaryOrders.get(expected),
): { valid: boolean; reasons: string[]; contracts: PromptContract[] } {
  const limit = checkedFinalPromptLimit(input.maxFinalPromptChars);
  const compiled = compilePromptPackage(input);
  const reasons = compiled.flatMap((item) => [
    ...item.hardErrors.map(error => `${item.contract.shotId}:${error.code}:${error.field ?? "stage"}`),
    ...(finalPromptOverflow(item.contract, limit) ? [`${item.contract.shotId}:${FINAL_PROMPT_LENGTH_CODE}:stage`] : []),
  ]);
  const current = promptContractSummary(compiled.map((item) => item.contract));
  const currentOrder = compiled.map(item => item.contract.shotId);
  const invalidCurrent = shotOrderError(currentOrder);
  if (invalidCurrent) reasons.push(invalidCurrent);
  if (input.shots.some(({ source }) => source.shotId !== undefined && source.shot_id !== undefined
    && source.shotId !== source.shot_id)) reasons.push("SHOT_ID_CONFLICT");
  const expectedIds = expected.map(item => item?.shotId);
  const invalidExpected = shotOrderError(expectedIds);
  if (invalidExpected) reasons.push("G6_" + invalidExpected);
  const expectedById = new Map(expected.map((item) => [item?.shotId, item]));
  const order = approvedOrder ?? (expectedIds.length === 1 ? expectedIds : undefined);
  if (!order || shotOrderError(order) || order.length !== expected.length || order.some(id => !expectedById.has(id))) {
    reasons.push("G6_ORDER_UNVERIFIED");
  } else if (order.length !== currentOrder.length || currentOrder.some((id, index) => order[index] !== id)) {
    reasons.push("SHOT_ORDER_DRIFT");
  }
  if (current.length !== expected.length) reasons.push("SHOT_COUNT_MISMATCH");
  for (const contract of current) {
    const prior = expectedById.get(contract.shotId);
    if (!prior) {
      reasons.push(`G6_CONTRACT_MISSING:${contract.shotId}`);
      continue;
    }
    if (canonicalJson(prior) !== canonicalJson(contract)) reasons.push(`PROMPT_CONTRACT_DRIFT:${contract.shotId}`);
  }
  return { valid: reasons.length === 0, reasons: [...new Set(reasons)], contracts: compiled.map((item) => item.contract) };
}

interface TechnicalReviewResult {
  review?: SemanticQualityReview;
  errors: string[];
  retries: number;
  technicalFailure?: SemanticReviewCorrection;
  dispatchProof?: StructuredReviewDispatchProof;
  persistable?: boolean;
  proofReuse?: ReusedSemanticReview;
}

async function reviewWithTechnicalRetry(
  reviewer: SemanticQualityReviewer,
  context: SemanticReviewContext,
  captureProof: boolean,
  prior?: PassedSemanticReviewProof,
): Promise<TechnicalReviewResult> {
  const native = proofReviewer(reviewer);
  if (native) return reviewNativeWithCorrection(native.engine, context, captureProof, prior, native.verifyCurrent, native.observeDispatch);
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const current = { ...context, attempt: attempt + 1 };
      const value = await reviewer.review(current);
      const parsed = parseSemanticQualityReview(value, current.contract, current.shot, current.upstreamContext);
      if (parsed.valid && parsed.review) return { review: parsed.review, errors: [], retries: attempt };
      lastError = parsed.errors.join(",");
    } catch (error) {
      lastError = errorText(error);
      if (unverifiedReceipt(lastError)) return { errors: [lastError], retries: attempt };
    }
  }
  return { errors: [lastError || "SEMANTIC_REVIEW_INVALID"], retries: 1, review: undefined };
}

async function reviewNativeWithCorrection(
  engine: WorkloomLLMEngine, context: SemanticReviewContext, captureProof: boolean, prior?: PassedSemanticReviewProof,
  verifyCurrent?: () => void | Promise<void>,
  observeDispatch?: (outcome: SemanticDispatchObservation) => void | Promise<void>,
): Promise<TechnicalReviewResult> {
  const parse = (value: unknown) => parseSemanticQualityReview(value, context.contract, context.shot, context.upstreamContext);
  const dispatch = async (value: ReturnType<typeof semanticReviewRequest>): ReturnType<WorkloomLLMEngine["reasonStructuredWithProof"]> => {
    return withCurrentSource(verifyCurrent, async () => captureProof
      ? engine.reasonStructuredWithProof(...value) : { result: await engine.reasonStructured(...value) },
    value => observeSemanticDispatch(engine, context.contract.shotId, "review", value?.result, observeDispatch));
  };
  let failure: SemanticReviewCorrection | undefined;
  let errors: string[] = [];
  let retries = 0;
  try {
    const request = semanticReviewRequest(context);
    if (prior?.dispatch.matchesCurrent(...(prior.technicalFailure ? correctedSemanticReviewRequest(request, prior.technicalFailure) : request))) {
      const parsed = parse(prior.review);
      if (parsed.valid && parsed.review?.checks.every((check) => check.pass) && parsed.review.commonSense.every(c => c.verdict === "plausible")) {
        const { inputSha256, requestSha256, responseSha256, modelId, policyVersion, registryVersion } = prior.dispatch;
        return {
          review: parsed.review, errors: [], retries, technicalFailure: prior.technicalFailure, persistable: prior.persistable,
          proofReuse: { sourcePass: 1, sourceTechnicalRetry: prior.technicalRetry, inputSha256, dependenciesSha256: prior.dependenciesSha256,
            sourceRequestSha256: requestSha256, sourceResponseSha256: responseSha256, modelId, policyVersion, registryVersion },
        };
      }
    }
    const { result: first, proof } = await dispatch(request);
    const parsed = first.success ? parse(first.data ?? first.content) : undefined;
    // A cross-process proof additionally requires the original, exact native
    // JSON object, a measured completion and an explicit matching shot ID.
    if (parsed?.valid && parsed.review) return { review: parsed.review, errors: [], retries, dispatchProof: proof,
      persistable: Boolean(proof && nativeChatJsonObjectRouteCurrent(engine, first)
        && (first.data as { shotId?: unknown }).shotId === context.contract.shotId) };
    failure = parsed ? "SEMANTIC_REVIEW_CONTRACT_INVALID" : nativeReasonFailure(first) === "json-syntax" ? "SEMANTIC_REVIEW_JSON_SYNTAX" : undefined;
    errors = parsed?.errors ?? [failure ?? "SEMANTIC_REVIEW_NATIVE_UNAVAILABLE"];
    if (!failure || !(parsed ? nativeChatJsonObjectRouteCurrent(engine, first) : nativeChatJsonSyntaxRouteCurrent(engine, first))) {
      if (failure && !nativeReasonCompleted(first)) errors.push("SEMANTIC_REVIEW_NATIVE_UNAVAILABLE");
      return { errors, retries, technicalFailure: failure };
    }
    retries = 1;
    const { result: next, proof: correctedProof } = await dispatch(correctedSemanticReviewRequest(request, failure));
    if (!next.success) {
      const nextError = nativeReasonCompleted(next) && nativeReasonFailure(next) === "json-syntax" ? "SEMANTIC_REVIEW_CORRECTION_INVALID" : "SEMANTIC_REVIEW_CORRECTION_UNAVAILABLE";
      return { errors: [...errors, nextError], retries, technicalFailure: failure };
    }
    if (!(parsed ? nativeChatJsonObjectCorrected(first, next) : nativeChatJsonSyntaxCorrected(first, next))) {
      return { errors: [...errors, "SEMANTIC_REVIEW_CORRECTION_UNPROVEN"], retries, technicalFailure: failure };
    }
    const corrected = parse(next.data);
    if (!corrected.valid || !corrected.review || (next.data as { shotId?: unknown }).shotId !== context.contract.shotId) {
      return { errors: [...errors, "SEMANTIC_REVIEW_CORRECTION_INVALID"], retries, technicalFailure: failure };
    }
    return { review: corrected.review, errors: [], retries, technicalFailure: failure, dispatchProof: correctedProof,
      persistable: Boolean(correctedProof) };
  } catch {
    return { errors: [...errors, retries ? "SEMANTIC_REVIEW_CORRECTION_UNAVAILABLE" : "SEMANTIC_REVIEW_NATIVE_UNAVAILABLE"], retries, technicalFailure: failure };
  }
}

function reviewDependencies(input: EvaluatePromptQualityInput, contract: PromptContract): string {
  const model = contract.modelCapabilities;
  return sha256Json({
    scope: [input.projectId, input.runId, input.stageRunId, input.revision, input.mode],
    semanticPolicy: SEMANTIC_QUALITY_POLICY_VERSION,
    contractSchema: contract.schemaVersion,
    contractPolicy: contract.policyVersion,
    contractManifest: promptContractManifestHash([contract]),
    ...(input.maxFinalPromptChars !== undefined ? { maxFinalPromptChars: input.maxFinalPromptChars } : {}),
    model: {
      modelId: model.modelId, provider: model.provider, providerModel: model.providerModel, version: model.version,
      modes: model.modes, durationSec: [model.durationSec.min, model.durationSec.max], aspectRatios: model.aspectRatios,
      resolutions: model.resolutions, maxReferenceImages: model.maxReferenceImages, maxPromptChars: model.maxPromptChars,
      cameraFixedSupported: model.cameraFixedSupported,
    },
  });
}

const trustedReviews = new WeakMap<VerifiedPromptReview, { order: readonly string[]; items: ReadonlyMap<string, FrozenReview> }>();
export type VerifiedPromptReview = Readonly<{ previousDecision: string }>;

function unverifiedReceipt(code: string): boolean {
  return code === "SEMANTIC_REVIEW_NATIVE_UNAVAILABLE" || code === "SEMANTIC_REVIEW_CORRECTION_UNAVAILABLE"
    || code === "SEMANTIC_REVIEW_CORRECTION_UNPROVEN" || /(?:RECEIPT_UNVERIFIED|UNKNOWN_RECEIPT|OUTCOME_UNKNOWN)/u.test(code);
}

/** Never accept a client-supplied review. Runner verifies the lease, ledger row,
 * scope, gate and artifact bytes before the worker calls this second read. */
export function bindPriorPromptReview(gate: Record<string, unknown>, runId: string): VerifiedPromptReview {
  const q = gate.promptQuality as { mode: string; status: string; decisionId: string; evidence: PromptQualityEvidence };
  if (gate.gate !== "G6_PROMPT" || gate.approved !== false || gate.degraded !== false || gate.via !== "llm"
    || q?.mode !== "enforce" || !["stalled", "rejected"].includes(q.status) || !gate.decisionId || gate.decisionId !== q.decisionId
    || q.evidence?.mode !== q.mode || q.evidence.status !== q.status || !q.evidence.sha256) throw new Error("G6_PRIOR_GATE_INVALID");
  const artifact = (file: string, hash: string, name: string) => {
    if (typeof file !== "string" || path.basename(file) !== name || !Array.isArray(gate.evidence)
      || gate.evidence.filter(e => e?.scope === "complete-text" && e.path === file && e.sha256 === hash).length !== 1
      || !existsSync(file) || realpathSync(file) !== file) throw new Error("G6_PRIOR_PATH");
    const stat = statSync(file);
    if (!stat.isFile() || stat.size <= 0 || stat.size > 8_000_000) throw new Error("G6_PRIOR_PATH");
    const bytes = readFileSync(file);
    if (bytes.length !== stat.size || digest(bytes) !== hash) throw new Error("G6_PRIOR_DIGEST");
    return JSON.parse(bytes.toString("utf8"));
  };
  const proof = q.evidence;
  const decision = artifact(proof.decisionPath, proof.sha256.decision, "prompt-quality-decision.json") as GateDecision;
  if (decision.id !== q.decisionId || decision.runId !== runId || decision.stageRunId !== runId + ":g6"
    || decision.gateId !== gate.gate || decision.status !== "rejected") throw new Error("G6_PRIOR_DECISION");
  const data = artifact(proof.semanticReportPath, proof.sha256.semanticReport, "semantic-quality-report.json") as {
    schemaVersion: string; reports: PromptQualityResult["semanticReports"]; shotOutcomes: PromptQualityShotOutcome[];
  };
  if (data.schemaVersion !== SEMANTIC_QUALITY_POLICY_VERSION || !Array.isArray(data.reports)
    || !Array.isArray(data.shotOutcomes) || !data.shotOutcomes.length || data.shotOutcomes.some(o =>
      o.nextAction === "reconcile" || o.status === "unknown_receipt" || unverifiedReceipt(o.reason ?? "")
      || o.findingCodes.some(unverifiedReceipt)) || data.reports.some(report => report.errors.some(unverifiedReceipt))) {
    throw new Error("G6_PRIOR_RECONCILE");
  }
  const order = legacyPromptOrder(gate);
  if (!order?.length || order.length !== data.shotOutcomes.length || order.some((id, index) => data.shotOutcomes[index]?.shotId !== id)
    || new Set(data.reports.map(report => report.shotId)).size !== data.reports.length) {
    throw new Error("G6_PRIOR_ORDER");
  }
  const items = new Map<string, FrozenReview>();
  for (const report of data.reports) {
    const f = report.frozenReview;
    if (f === undefined) continue; // Earlier archives have no dispatch proof and require a new review.
    const outcome = data.shotOutcomes.filter(o => o.shotId === report.shotId);
    if (outcome.length !== 1 || outcome[0]!.nextAction !== "continue" || outcome[0]!.findingCodes.length) continue;
    if (!f || !report.valid || report.errors.length || f.shotId !== report.shotId || items.has(f.shotId)
      || !["accepted", "repaired"].includes(outcome[0]!.status) || decision.authority !== "llm_review"
      || !decision.reviewer?.model || decision.reviewer.model !== gate.model || f.modelId !== decision.reviewer.model
      || (f.technicalFailure === undefined ? f.technicalRetry !== 0
        : !Object.hasOwn(SEMANTIC_REVIEW_CORRECTIONS, f.technicalFailure) || f.technicalRetry !== 1)
      || ![f.inputSha256, f.dependenciesSha256, f.requestSha256, f.responseSha256]
        .every(h => typeof h === "string" && /^[a-f0-9]{64}$/u.test(h))
      || !f.review || sha256Json({ shotId: report.shotId, commonSense: report.commonSense, checks: report.checks }) !== sha256Json(f.review)) {
      throw new Error("G6_PRIOR_PROOF");
    }
    items.set(f.shotId, f);
  }
  const key = Object.freeze({ previousDecision: q.decisionId });
  trustedReviews.set(key, { order, items });
  return key;
}

async function reusePassed(input: EvaluatePromptQualityInput, context: SemanticReviewContext, reviewer: SemanticQualityReviewer,
  deps: string | undefined) {
  const frozen = input.previousReview && trustedReviews.get(input.previousReview)?.items.get(context.contract.shotId);
  const native = frozen && proofReviewer(reviewer);
  if (!native || !frozen || !deps || deps !== frozen.dependenciesSha256 || reviewer.model !== frozen.modelId
    || frozen.policyVersion !== TEXT_PRIMARY_POLICY_VERSION || frozen.registryVersion !== TEXT_PRIMARY_REGISTRY_VERSION) return;
  await native.verifyCurrent?.();
  if (proofReviewer(reviewer) !== native || native.engine.model !== frozen.modelId) return;
  const request = semanticReviewRequest(context);
  const actual = frozen.technicalFailure ? correctedSemanticReviewRequest(request, frozen.technicalFailure) : request;
  if (native.engine.structuredReviewInputSha256(...actual) !== frozen.inputSha256) return;
  const parsed = parseSemanticQualityReview(frozen.review, context.contract, context.shot, context.upstreamContext);
  if (!parsed.valid || !parsed.review?.checks.every(c => c.pass) || !parsed.review.commonSense.every(c => c.verdict === "plausible")) return;
  return { frozen: structuredClone(frozen), review: parsed.review };
}

async function evaluateCompiledShots(
  input: EvaluatePromptQualityInput,
  reviewer: SemanticQualityReviewer | null,
  sources: Array<{ source: Record<string, unknown>; compile: PromptCompileOptions; expectedRequestSha256?: string;
    allowReviewedTimeline?: boolean; allowReviewedCharacterConstraint?: boolean; allowReviewedConsistency?: boolean }>,
  proofPass?: { phase: "capture" | "reuse"; byShot: Map<string, PassedSemanticReviewProof> },
  allowLengthRepair = false,
  excluded: ReadonlySet<string> = new Set(),
  repaired?: ReadonlySet<string>,
): Promise<{
  compiled: Array<{ shotId: string; source: Record<string, unknown>; compiled: CompiledPromptShot; executionFindings: SemanticQualityCheck[] }>;
  reports: PromptQualityResult["semanticReports"];
  findings: PromptQualityFinding[];
}> {
  const compiled = sources.map(({ source, compile, expectedRequestSha256, allowReviewedTimeline, allowReviewedCharacterConstraint, allowReviewedConsistency }) => {
    const shot = source as unknown as PromptCompileShot;
    const result = compilePromptShot(shot, compile);
    const normalizedFields = source.fields && typeof source.fields === "object" && !Array.isArray(source.fields)
      ? { ...(source.fields as Record<string, unknown>), ...result.fieldValues }
      : { ...result.fieldValues };
    return {
      shotId: String(shot.shotId ?? ""),
      source: { ...source, fields: normalizedFields },
      compiled: result,
      requiredControls: compile.requiredControls,
      executionFindings: [] as SemanticQualityCheck[],
      expectedRequestSha256,
      allowReviewedTimeline,
      allowReviewedCharacterConstraint, allowReviewedConsistency,
    };
  });
  const reports: PromptQualityResult["semanticReports"] = [];
  const findings: PromptQualityFinding[] = [];
  for (const item of compiled) {
    for (const error of item.compiled.hardErrors) findings.push(hardFinding(error, item.shotId));
    if (item.expectedRequestSha256 !== undefined
      && repairRequestHash(item.compiled.contract, item.allowReviewedTimeline === true,
        item.allowReviewedCharacterConstraint === true, item.allowReviewedConsistency === true) !== item.expectedRequestSha256) {
      findings.push(hardFinding({ code: "FINAL_PROMPT_REPAIR_REQUEST_DRIFT", field: null, detail: "缩短提示词时请求参数发生变化" }, item.shotId));
    }
  }
  const deterministicShotIds = new Set(findings.filter(finding => finding.repairClass !== "semantic").map(finding => finding.shotId));
  for (const item of compiled) {
    const length = finalPromptOverflow(item.compiled.contract, input.maxFinalPromptChars);
    if (!length) continue;
    const repairable = allowLengthRepair && !deterministicShotIds.has(item.shotId) && reviewer?.repair
      && finalLengthEditableFields(item.compiled.contract, item.source, length, input.upstreamContext, item.requiredControls).length > 0;
    findings.push({ code: FINAL_PROMPT_LENGTH_CODE, field: null, shotId: item.shotId, blocking: true,
      detail: `完整提示词 ${length.actualChars} 字符超过最终原生上限 ${length.maxFinalPromptChars}（UTF-16）`,
      repairClass: repairable ? "semantic" : "deterministic" });
    if (!repairable) deterministicShotIds.add(item.shotId);
  }
  // Run on the actual compiled fields before and after any scoped repair.
  // Repetition in a draft, consistency lock or review cannot authorize a trait.
  const continuity = inspectContinuity(compiled.map(x => x.source), input.upstreamContext?.brief);
  // Failed, unpatched shots remain in the sequence. Do not send them for a
  // second review or replace their original failure with a partial result.
  // A newly broken patch cannot qualify. Keep unaffected first-pass reports
  // as diagnostics and avoid new calls solely due to its invalid context.
  const failedRepair = repaired && [...repaired].some(id => deterministicShotIds.has(id));
  const active = compiled.filter(item => !excluded.has(item.shotId) && (!failedRepair || repaired!.has(item.shotId)));
  const result = { compiled: active, reports, findings };
  const ordinals = new Map(compiled.map((item, index) => [item.shotId, index]));
  const adjacentSubjects = (item: (typeof compiled)[number]) => {
    const i = ordinals.get(item.shotId)!;
    const neighbor = (offset: number) => {
      const other = compiled[i + offset];
      if (!other) return null;
      const fields = other.source.fields;
      return { shotId: other.shotId,
        ...(excluded.has(other.shotId) || deterministicShotIds.has(other.shotId) ? { unavailable: true } : {}),
        consistency: fields.consistency, action: fields.action, lighting: fields.lighting };
    };
    return { previous: neighbor(-1), next: neighbor(1) };
  };
  const reviewable = active.filter(item => !deterministicShotIds.has(item.shotId));
  if (reviewable.length === 0) return result;
  if (!reviewer) {
    for (const item of reviewable) {
      reports.push({ shotId: item.shotId, checks: [], commonSense: [], valid: false, errors: ["SEMANTIC_REVIEWER_UNAVAILABLE"], technicalRetry: 0 });
      findings.push({ code: "SEMANTIC_REVIEWER_UNAVAILABLE", field: null, shotId: item.shotId, detail: "无可用语义评审器", blocking: true, repairClass: "no_repair" });
    }
    return result;
  }
  const proofs = proofPass;
  for (const item of reviewable) {
    const context: SemanticReviewContext = {
      projectId: input.projectId,
      runId: input.runId,
      stageRunId: input.stageRunId,
      shot: item.source,
      contract: item.compiled.contract,
      upstreamContext: input.upstreamContext?.pipelineKind === "narrative"
        ? { ...input.upstreamContext, adjacentShots: adjacentSubjects(item) } : input.upstreamContext,
      attempt: 1,
    };
    const dependencies = proofs ? reviewDependencies(input, context.contract) : undefined;
    const prior = proofs?.phase === "reuse" ? proofs.byShot.get(item.shotId) : undefined;
    const restored = input.previousReview ? await reusePassed(input, context, reviewer, dependencies) : undefined;
    const reviewed: TechnicalReviewResult = restored ? { review: restored.review, errors: [], retries: 0,
      technicalFailure: restored.frozen.technicalFailure } : await reviewWithTechnicalRetry(reviewer, context, Boolean(proofs),
      prior && prior.dependenciesSha256 === dependencies ? prior : undefined);
    if (proofs?.phase === "capture" && dependencies && reviewed.dispatchProof && reviewed.review?.checks.every((check) => check.pass)
      && reviewed.review.commonSense.every(c => c.verdict === "plausible")) {
      proofs.byShot.set(item.shotId, { dependenciesSha256: dependencies, review: structuredClone(reviewed.review),
        technicalRetry: reviewed.retries, technicalFailure: reviewed.technicalFailure, dispatch: reviewed.dispatchProof,
        persistable: reviewed.persistable === true });
    }
    const saved = reviewed.dispatchProof ?? (reviewed.proofReuse ? prior?.dispatch : undefined);
    const frozenReview = restored?.frozen ?? (reviewed.persistable && saved && dependencies && reviewed.review
      && reviewed.review.checks.every(c => c.pass) && reviewed.review.commonSense.every(c => c.verdict === "plausible")
      ? { shotId: item.shotId, dependenciesSha256: dependencies, inputSha256: saved.inputSha256,
        requestSha256: saved.requestSha256, responseSha256: saved.responseSha256, modelId: saved.modelId,
        registryVersion: saved.registryVersion, policyVersion: saved.policyVersion, review: structuredClone(reviewed.review),
        technicalRetry: reviewed.proofReuse?.sourceTechnicalRetry ?? reviewed.retries,
        ...(reviewed.technicalFailure ? { technicalFailure: reviewed.technicalFailure } : {}) } : undefined);
    reports.push({
      shotId: item.shotId,
      ...(frozenReview ? { frozenReview } : {}),
      ...(restored ? { resumed: true } : {}),
      checks: reviewed.review?.checks ?? [],
      commonSense: reviewed.review?.commonSense ?? [],
      valid: Boolean(reviewed.review),
      errors: reviewed.errors,
      technicalRetry: reviewed.retries,
      ...(reviewed.technicalFailure ? { technicalFailure: reviewed.technicalFailure } : {}),
      ...(reviewed.proofReuse ? { proofReuse: reviewed.proofReuse } : {}),
    });
    if (!reviewed.review) {
      findings.push({
        code: "SEMANTIC_REVIEW_INVALID",
        field: null,
        shotId: item.shotId,
        detail: reviewed.errors.join(","),
        blocking: true,
        repairClass: "no_repair",
      });
      continue;
    }
    for (const check of reviewed.review.checks) {
      if (check.pass) continue;
      findings.push(semanticFinding(item.source, item.compiled.contract, check));
    }
    item.executionFindings = approvedExecutionChecks(input.upstreamContext, item.compiled.contract, item.source,
      reviewed.dispatchProof || restored || reviewed.proofReuse ? reviewed.review.checks : undefined);
    for (const check of reviewed.review.commonSense) {
      if (check.verdict === "plausible") continue;
      item.executionFindings.push({ id: "SQ2_SCENE_PROPS", field: check.field, pass: false,
        failureCode: check.verdict === "conflict" ? "COMMON_SENSE_CONFLICT" : "COMMON_SENSE_UNCERTAIN",
        evidence: check.evidence + " · " + check.expectation, repair: check.repair! });
    }
    for (const conflict of inspectCinematicConflicts(item.source, item.source.fields)) {
      const { field, skill_id, reason } = conflict;
      item.executionFindings.push({
        id: field === "camera_movement" ? "SQ3_CAMERA_FEASIBLE"
          : field === "lighting" || field === "composition" ? "SQ4_LIGHT_COLOR" : "SQ1_SUBJECT_ACTION",
        field, pass: false, failureCode: "PHYSICAL_CINEMATIC_CONFLICT",
        evidence: skill_id + " · " + reason,
        repair: "对照本镜已选摄影动作、原始场景和主体修改冲突字段。不可改写原始要求、创造新实体或删除已选指令。不可兼容时退回重新选卡。",
      });
    }
    const claims = materialClaims(item.source.fields, input.upstreamContext?.brief);
    for (const field of new Set(claims.map(claim => claim.field))) {
      const relevant = claims.filter(c => c.field === field);
      item.executionFindings.push({ id: "SQ2_SCENE_PROPS", field, pass: false,
        failureCode: "PHYSICAL_TRAIT_UNGROUNDED", evidence: relevant.map(c => c.kind + " · " + c.evidence).join("；"),
        repair: relevant[0]!.reason });
    }
    for (const fault of continuity.filter(c => c.shotId === item.shotId)) {
      item.executionFindings.push({ id: "SQ2_SCENE_PROPS", field: fault.field, pass: false,
        failureCode: fault.code, evidence: fault.detail, repair: "以原始依据和明确的物体约束为准，纠正冲突处，不改机位、时长与角色身份。" });
    }
    for (const check of item.executionFindings) if (!findings.some(finding => finding.shotId === item.shotId
      && finding.code === check.failureCode && finding.field === check.field)) {
      findings.push(semanticFinding(item.source, item.compiled.contract, check));
    }
    // Keep the original diagnosis and evidence. A failed G4-bound field
    // requires a new upstream decision, even if another field is writable.
    // Exclude just this shot before constructing any repair plan.
    if (item.requiredControls) {
      const required = item.requiredControls;
      const blocked = new Set(findings.flatMap(finding =>
        finding.shotId === item.shotId && finding.repairClass === "semantic" && finding.field && Object.hasOwn(required, finding.field)
          ? [finding.field] : []));
      for (const field of blocked) findings.push({
        code: "CONTROL_FIELD_LOCKED", field, shotId: item.shotId, blocking: true,
        detail: "该字段已由 G4 确定。请回到分镜方案处理冲突并重新审核。", repairClass: "deterministic",
      });
    }
  }
  return result;
}

export async function evaluatePromptPackage(value: EvaluatePromptQualityInput): Promise<PromptQualityResult> {
  const ids = value.shots.map(({ source }) => source.shotId);
  const invalid = shotOrderError(ids);
  if (invalid) throw new Error("G6_" + invalid);
  if (value.shots.some(({ source }) => source.shot_id !== undefined && source.shotId !== source.shot_id)) {
    throw new Error("G6_SHOT_ID_CONFLICT");
  }
  const prior = value.previousReview && trustedReviews.get(value.previousReview);
  if (prior && (prior.order.length !== ids.length || ids.some((id, index) => id !== prior.order[index]))) {
    throw new Error("G6_PRIOR_ORDER_DRIFT");
  }
  const limit = checkedFinalPromptLimit(value.maxFinalPromptChars);
  const baselineRepairs: NonNullable<PromptQualityResult["baselineRepairs"]> = [];
  // A generated, unsupported surface assertion is not a licence to rewrite a
  // technical channel. Use the same source-aware projection as the native writer.
  // The resulting draft must still pass compile, full review, G7 and asset checks.
  const shots: EvaluatePromptQualityInput["shots"] = value.mode === "enforce" && limit && value.reviewer ? value.shots.map(item => {
    const { source, compile } = item;
    if (compile.requiredControls?.baseline !== undefined) return item;
    const baseline = fieldValueFromSource(source, "baseline");
    if (typeof baseline !== "string") return item;
    const claims = materialClaims({ baseline }, value.upstreamContext?.brief);
    if (!claims.length || claims.some(claim => claim.kind !== "surface")) return item;
    const old = compilePromptShot(source as unknown as PromptCompileShot, compile);
    if (old.hardErrors.length || !finalPromptOverflow(old.contract, limit)) return item;
    const brief = value.upstreamContext?.brief;
    const authority = brief && typeof brief === "object" ? brief as Record<string, unknown> : {};
    const projection = writingView({ baseline }, authority).baseline;
    if (typeof projection !== "string" || projection === baseline || !projection.trim()) return item;
    let after = projection;
    // Preserve the conjunction between distinct objects if the writer removed
    // it with an unsupported trait. No other edit may be introduced here.
    if (baseline.split("与").length !== after.split("与").length) {
      const separate = baseline.split("与").map(part => writingView({ baseline: part }, authority).baseline).join("与");
      if (separate.replaceAll("与", "") !== after.replaceAll("与", "")) return item;
      after = separate;
    }
    if (materialClaims({ baseline: after }, brief).length) return item;
    const next = { ...patchSource(source, [{ field: "baseline", value: after }]), baseline: after };
    const changed = compilePromptShot(next as unknown as PromptCompileShot, compile);
    const exceptBaseline = (contract: PromptContract) => {
      const { baseline: _value, ...technical } = contract.request.technical;
      return sha256Json({ ...contract.request, technical });
    };
    if (changed.hardErrors.length || changed.contract.request.technical.baseline !== after
      || exceptBaseline(changed.contract) !== exceptBaseline(old.contract)) return item;
    baselineRepairs.push({ shotId: old.contract.shotId, before: digest(baseline), after: digest(after), code: "PHYSICAL_TRAIT_UNGROUNDED" });
    return { ...item, source: next };
  }) : value.shots;
  const input = { ...value, shots, maxFinalPromptChars: limit };
  const approvedProductionPlanSha256 = input.upstreamContext?.approvedProductionPlan !== undefined
    ? sha256Json(input.upstreamContext.approvedProductionPlan) : undefined;
  const reviewer = input.reviewer ?? null;
  const proofs = input.mode === "enforce" && input.shots.length > 0 && reviewer && proofReviewer(reviewer)
    ? new Map<string, PassedSemanticReviewProof>() : undefined;
  const first = await evaluateCompiledShots(input, reviewer, input.shots, proofs && { phase: "capture", byShot: proofs },
    input.mode === "enforce");
  const nonSemanticFindings = first.findings.filter((finding) => finding.repairClass !== "semantic");
  const semanticFindings = first.findings.filter((finding) => finding.repairClass === "semantic");
  const blockedShotIds = new Set(nonSemanticFindings.map(finding => finding.shotId));
  const firstContracts = first.compiled.map((item) => item.compiled.contract);
  const eventWitnesses = first.compiled.flatMap(item => item.executionFindings.flatMap(check =>
    check.eventWitness ? [structuredClone(check.eventWitness)] : []));
  const reviewInvalid = first.findings.some((finding) => finding.code.startsWith("SEMANTIC_REVIEW_"));
  const firstStatus: PromptQualityStatus = input.mode === "shadow"
    ? "shadow"
    : reviewInvalid ? "stalled"
    : nonSemanticFindings.length > 0 || semanticFindings.length > 0 ? "rejected" : "passed";
  let finalStatus: PromptQualityStatus = firstStatus;
  let repairPlan: RepairPlan | undefined;
  let repairAttempt: PromptQualityRepairAttempt | undefined;
  const shotRepairAttempts: PromptQualityShotRepairAttempt[] = [];
  let finalCompiled = first.compiled;
  let finalReports = first.reports;
  let finalFindings = first.findings;

  const repairableSemanticFindings = semanticFindings.filter(finding => !blockedShotIds.has(finding.shotId));
  if (input.mode === "enforce" && repairableSemanticFindings.length > 0) {
    const protectedFields = new Map(input.shots.map(row => [row.source.shotId, row.compile.requiredControls]));
    const repairs = [...new Set(repairableSemanticFindings.map(finding => finding.shotId))].map(shotId => {
      const firstShot = first.compiled.find(item => item.shotId === shotId)!;
      const finalPromptLength = finalPromptOverflow(firstShot.compiled.contract, input.maxFinalPromptChars);
      const diagnosed = [...new Set(repairableSemanticFindings.filter(finding => finding.shotId === shotId)
        .flatMap(finding => finding.field ? [finding.field] : []))];
      const semanticFields = finalPromptLength ? diagnosed.filter(field => FINAL_COMBINED_SEMANTIC_FIELDS.has(field)
        || (field === "transition" && hasCurrentG4Shot(input.upstreamContext, shotId))) : diagnosed;
      const required = protectedFields.get(shotId);
      const candidates = finalPromptLength ? [...new Set([
        ...finalLengthEditableFields(firstShot.compiled.contract, firstShot.source, finalPromptLength, input.upstreamContext, required), ...semanticFields,
      ])] : diagnosed;
      const fields = required ? candidates.filter(key => !Object.hasOwn(required, key)) : candidates;
      const fieldBudget = promptFieldBudget(firstShot.compiled.contract, firstShot.source, fields, semanticFields, input.maxFinalPromptChars);
      return { firstShot, fields, semanticFields, finalPromptLength, fieldBudget, allDiagnosesWritable: semanticFields.length === diagnosed.length && diagnosed.every(key => fields.includes(key)) };
    });
    const allowedFields = [...new Set(repairs.flatMap(repair => repair.fields))];
    const decision = makeDecision({
      projectId: input.projectId, runId: input.runId, stageRunId: input.stageRunId,
      contracts: firstContracts, findings: repairableSemanticFindings, reviewer, status: "rejected", maxFinalPromptChars: input.maxFinalPromptChars,
      approvedProductionPlanSha256,
    });
    const playbook = promptSemanticRepairPlaybook(allowedFields);
    const findingSignature = sha256Json(repairableSemanticFindings.map((finding) => ({
      code: finding.code, field: finding.field, shotId: finding.shotId,
    })).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))));
    repairPlan = {
      id: `RP-${digest(`${input.stageRunId}:${findingSignature}`).slice(0, 16)}`,
      runId: input.runId,
      rootDecisionId: decision.id,
      targetStageRunId: input.stageRunId,
      targetRevision: input.revision,
      playbookId: playbook.id,
      playbookVersion: playbook.version,
      planHash: sha256Json({ findingSignature, allowedFields, playbook,
        ...(input.maxFinalPromptChars !== undefined ? { maxFinalPromptChars: input.maxFinalPromptChars } : {}),
        ...(approvedProductionPlanSha256 ? { approvedProductionPlanSha256 } : {}) }),
      findings: repairableSemanticFindings.map(asGateFinding),
      allowedChanges: playbook.allowedChanges,
      forbiddenChanges: playbook.forbiddenChanges,
      invalidationClosure: ["prompt-package", "g6-prompt-confirm"],
      budgetEnvelope: {
        maxAttempts: 1,
        maxWallMs: input.maxWallMs ?? 120_000,
        maxModelTokens: 2_000,
        maxCny: 0,
      },
      requiresApproval: false,
      status: "running",
    };
    const patchedSources = new Map<string, Parameters<typeof evaluateCompiledShots>[2][number]>();
    const compileById = new Map(input.shots.map((item) => [String((item.source as Record<string, unknown>).shotId), item.compile]));
    const changes: Array<{ shotId: string; field: string; value: unknown; reason: string }> = [];
    for (const { firstShot, fields: shotAllowedFields, finalPromptLength, fieldBudget, semanticFields } of repairs) {
      const shotId = firstShot.shotId;
      const shotAttempt: PromptQualityShotRepairAttempt = {
        shotId, attempt: 1, allowedFields: [...shotAllowedFields], changes: [], status: "stalled",
      };
      try {
        if (!reviewer?.repair) throw new Error("SEMANTIC_REPAIRER_UNAVAILABLE");
        if (shotAllowedFields.length === 0) throw new Error("REPAIR_ALLOWED_FIELDS_MISSING");
        if (!repairPlan.allowedChanges.length) throw new Error("REPAIR_PLAYBOOK_EMPTY");
        if (!repairs.find(repair => repair.firstShot.shotId === shotId)?.allDiagnosesWritable) {
          throw new Error("REPAIR_DIAGNOSED_FIELD_NOT_WRITABLE");
        }
        if (finalPromptLength && (!fieldBudget || fieldBudget.maxEditableValueChars < shotAllowedFields.length)) {
          throw new Error("FINAL_PROMPT_REPAIR_BUDGET_INSUFFICIENT");
        }
        const actualFindings = finalReports.find((report) => report.shotId === shotId)?.checks.filter((check) => !check.pass) ?? [];
        const { executionFindings } = firstShot;
        const raceFindings = executionFindings.filter(isApprovedRaceFinding);
        const racePlan = raceFindings.length ? input.upstreamContext?.approvedProductionPlan as {
          scenes: Array<{ shotId: string; approvedScene: { purpose?: unknown } }>;
        } : undefined;
        const openingDeadline = shotId === "opening" && racePlan
          ? approvedOpeningFirstPassDeadline(racePlan.scenes.find(scene => scene?.shotId === shotId)?.approvedScene.purpose) : undefined;
        const helmetCustodyFields = approvedHelmetCustodyFields(executionFindings).filter(field => shotAllowedFields.includes(field));
        const helmetCustodyArm = executionFindings.find(check => check.helmetCustodyArm)?.helmetCustodyArm;
        const shotEventWitnesses = eventWitnesses.filter(proof => proof.shotId === shotId);
        if (helmetCustodyArm && shotAllowedFields.includes("props")) throw new Error("APPROVED_MOTION_HELMET_REPAIR_DRIFT");
        const scopedFindings = executionFindings
          .filter(check => !actualFindings.some(actual => actual.field === check.field && actual.failureCode === check.failureCode));
        const changesRaw = await reviewer.repair({
          projectId: input.projectId, runId: input.runId, stageRunId: input.stageRunId,
          shot: finalPromptLength ? structuredClone(firstShot.source) : firstShot.source,
          contract: finalPromptLength ? structuredClone(firstShot.compiled.contract) : firstShot.compiled.contract,
          attempt: 1,
          upstreamContext: input.upstreamContext,
          findings: [...actualFindings, ...scopedFindings],
          allowedFields: [...shotAllowedFields],
          ...(helmetCustodyFields.length ? { helmetCustodyFields, helmetCustodyArm } : {}),
          ...(finalPromptLength ? { finalPromptLength: { ...finalPromptLength } } : {}),
          ...(fieldBudget ? { finalPromptFieldBudget: structuredClone(fieldBudget) } : {}),
        });
        const parsedChanges = validateRepairChanges(changesRaw, shotAllowedFields);
        if (new Set(parsedChanges.map((change) => change.field)).size !== parsedChanges.length) throw new Error("REPAIR_CHANGE_DUPLICATE");
        let shotChanges = parsedChanges;
        const reviewedTransition = shotChanges.find(change => change.field === "transition");
        if (reviewedTransition) {
          const prior = fieldValueFromSource(firstShot.source, "transition");
          if (!semanticFields.includes("transition") || !hasCurrentG4Shot(input.upstreamContext, shotId)
            || typeof reviewedTransition.value !== "string" || !reviewedTransition.value.trim()
            || (typeof prior === "string" && prior.includes("硬切") && !reviewedTransition.value.includes("硬切"))) {
            throw new Error("APPROVED_TRANSITION_REPAIR_DRIFT");
          }
        }
        if (finalPromptLength) {
          shotChanges = parsedChanges.filter(change => {
            const prior = fieldValueFromSource(firstShot.source, change.field);
            const proposed = change.value;
            const beforeChars = typeof prior === "string" ? prior.trim().length : null;
            const proposedChars = typeof proposed === "string" ? proposed.trim().length : null;
            if (typeof prior !== "string" || typeof proposed !== "string"
              || beforeChars === null || proposedChars === null || proposedChars === 0) {
              shotAttempt.lengthDiagnostic = { shotId, field: change.field, kind: "nontext-or-empty", beforeChars, proposedChars };
              throw new Error("FINAL_PROMPT_REPAIR_NOT_SHORTER");
            }
            if (!semanticFields.includes(change.field)) {
              // An exact no-op preserves the source field and its digest.
              if (proposed.trim() === prior.trim()) return false;
              if (proposedChars >= beforeChars) {
                shotAttempt.lengthDiagnostic = { shotId, field: change.field, kind: "not-shorter", beforeChars, proposedChars };
                throw new Error("FINAL_PROMPT_REPAIR_NOT_SHORTER");
              }
            }
            if (/【[^】]+】/u.test(proposed)) {
              shotAttempt.lengthDiagnostic = { shotId, field: change.field, kind: "field-marker", beforeChars, proposedChars };
              throw new Error("FINAL_PROMPT_REPAIR_FIELD_MARKER");
            }
            return true;
          });
          if (shotChanges.length === 0) throw new Error("REPAIR_CHANGES_MISSING");
        }
        const patched = patchSource(firstShot.source, shotChanges);
        const allowReviewedTimeline = semanticFields.includes("timeline") && shotChanges.some(change => change.field === "timeline");
        const allowReviewedConsistency = semanticFields.includes("consistency") && shotChanges.some(c => c.field === "consistency");
        const allowReviewedCharacterConstraint = shotEventWitnesses.some(proof => proof.family === "rival-driver")
          && semanticFields.includes("character_constraint") && shotChanges.some(change => change.field === "character_constraint");
        const motionFindings = executionFindings.filter(isApprovedMotionFinding);
        if (motionFindings.length) {
          const drift = approvedMotionRepairDrift({ findings: motionFindings, action: fieldValueFromSource(patched, "action"),
            timeline: fieldValueFromSource(patched, "timeline"), cameraMovement: fieldValueFromSource(patched, "camera_movement"),
            duration: Number(firstShot.compiled.contract.request.parameters.duration_sec),
            revisedTimeline: allowReviewedTimeline, revisedAction: shotChanges.some(change => change.field === "action") });
          if (drift) throw new Error(drift);
        }
        if (raceFindings.length && approvedRaceRepairDrift({ findings: raceFindings, openingDeadline,
          duration: Number(firstShot.compiled.contract.request.parameters.duration_sec),
          action: fieldValueFromSource(patched, "action"), timeline: fieldValueFromSource(patched, "timeline"),
          camera: fieldValueFromSource(patched, "camera_movement") })) {
          throw new Error("APPROVED_RACE_REPAIR_DRIFT");
        }
        if (shotEventWitnesses.length && g6EventWitnessRepairDrift({
          approvedProductionPlan: input.upstreamContext?.approvedProductionPlan, shotId,
          duration: Number(firstShot.compiled.contract.request.parameters.duration_sec),
          action: fieldValueFromSource(patched, "action"), timeline: fieldValueFromSource(patched, "timeline"),
          cameraMovement: fieldValueFromSource(patched, "camera_movement"),
          characterConstraint: fieldValueFromSource(patched, "character_constraint"),
        }, shotEventWitnesses)) throw new Error("APPROVED_EVENT_WITNESS_REPAIR_DRIFT");
        patchedSources.set(shotId, { source: patched, compile: compileById.get(shotId)!,
          ...(finalPromptLength || reviewedTransition || motionFindings.length || raceFindings.length || shotEventWitnesses.length ? {
            expectedRequestSha256: repairRequestHash(firstShot.compiled.contract, allowReviewedTimeline, allowReviewedCharacterConstraint, allowReviewedConsistency),
            allowReviewedTimeline, allowReviewedCharacterConstraint, allowReviewedConsistency } : {}) });
        shotAttempt.changes = shotChanges.map(change => ({ field: change.field, reason: change.reason }));
        shotAttempt.status = "applied";
        changes.push(...shotChanges.map((change) => ({ shotId, ...change })));
        if (finalPromptLength) proofs?.delete(shotId);
      } catch (error) {
        shotAttempt.status = "stalled";
        shotAttempt.reason = errorText(error);
      }
      shotRepairAttempts.push(shotAttempt);
    }

    const beforeFields = sha256Json(firstContracts.map((contract) => ({ shotId: contract.shotId, sha256: contract.fieldsSha256 })));
    const beforePrompt = sha256Json(firstContracts.map((contract) => ({ shotId: contract.shotId, sha256: contract.promptSha256 })));
    if (patchedSources.size > 0) {
      const excluded = new Set(first.findings.map(finding => finding.shotId).filter(id => !patchedSources.has(id)));
      const revalidationSources = input.shots.map(item => patchedSources.get(String(item.source.shotId)) ?? item);
      const second = await evaluateCompiledShots(input, reviewer, revalidationSources,
        proofs && { phase: "reuse", byShot: proofs }, false, excluded, new Set(patchedSources.keys()));
      const secondCompiled = new Map(second.compiled.map(item => [item.shotId, item]));
      const secondReports = new Map(second.reports.map(report => [report.shotId, report]));
      const secondFindings = new Map(second.compiled.map(item => [
        item.shotId, second.findings.filter(finding => finding.shotId === item.shotId),
      ]));
      finalCompiled = first.compiled.map(item => secondCompiled.get(item.shotId) ?? item);
      finalReports = finalCompiled.flatMap(item => {
        const replacement = secondReports.get(item.shotId);
        if (replacement) {
          const initial = first.reports.find(report => report.shotId === item.shotId);
          return [{ ...replacement, ...(patchedSources.has(item.shotId) && initial
            ? { initialCommonSense: initial.commonSense } : {}) }];
        }
        if (patchedSources.has(item.shotId)) return [];
        const prior = first.reports.find(report => report.shotId === item.shotId);
        return prior ? [prior] : [];
      });
      finalFindings = finalCompiled.flatMap(item => secondFindings.get(item.shotId)
        ?? first.findings.filter(finding => finding.shotId === item.shotId));
    }
    const afterContracts = finalCompiled.map((item) => item.compiled.contract);
    const afterFields = sha256Json(afterContracts.map((contract) => ({ shotId: contract.shotId, sha256: contract.fieldsSha256 })));
    const afterPrompt = sha256Json(afterContracts.map((contract) => ({ shotId: contract.shotId, sha256: contract.promptSha256 })));
    const unchanged = patchedSources.size === 0 || beforeFields === afterFields || beforePrompt === afterPrompt;
    const failedAttempt = shotRepairAttempts.find(attempt => attempt.status === "stalled");
    const successfulChanges = changes.map(change => ({ shotId: change.shotId, field: change.field, reason: change.reason }));
    const repeated = finalFindings.some((finding) => semanticFindings.some((prior) =>
      prior.shotId === finding.shotId && prior.field === finding.field && prior.code === finding.code));
    finalStatus = finalFindings.length === 0 && !unchanged ? "passed" : "stalled";
    const reason = finalStatus === "passed" ? undefined
      : failedAttempt?.reason
        ?? (unchanged ? changes.length === 0 ? "REPAIR_CHANGES_MISSING" : "REPAIR_HASH_UNCHANGED"
          : repeated ? "SAME_FAILURE_SIGNATURE_REPEATED" : "FULL_REVALIDATION_FAILED");
    repairAttempt = {
      attempt: 1,
      allowedFields,
      beforeFieldsSha256: beforeFields,
      afterFieldsSha256: afterFields,
      beforePromptSha256: beforePrompt,
      afterPromptSha256: afterPrompt,
      changes: successfulChanges,
      shotRepairAttempts: structuredClone(shotRepairAttempts),
      status: finalStatus === "passed" ? "applied" : "stalled",
      ...(reason ? { reason } : {}),
      ...(failedAttempt?.lengthDiagnostic ? { lengthDiagnostic: failedAttempt.lengthDiagnostic } : {}),
    };
    repairPlan = { ...repairPlan, status: finalStatus === "passed" ? "applied" : "stalled" };
  }

  const shotOutcomes: PromptQualityShotOutcome[] = finalCompiled.map((item) => {
    const findings = finalFindings.filter(finding => finding.shotId === item.shotId);
    const report = finalReports.find(report => report.shotId === item.shotId);
    const attempts = shotRepairAttempts.filter(attempt => attempt.shotId === item.shotId);
    const initial = first.findings.filter(finding => finding.shotId === item.shotId);
    const codes = [...new Set(findings.map(finding => finding.code))];
    const unknownReceipt = report?.errors.some(unverifiedReceipt) || codes.some(unverifiedReceipt)
      || attempts.some(attempt => unverifiedReceipt(attempt.reason ?? ""));
    const hard = findings.some(finding => finding.repairClass === "deterministic" || finding.code.startsWith("HARD_"));
    const status: PromptQualityShotStatus = findings.length === 0
      ? attempts.some(attempt => attempt.status === "applied") || initial.some(finding => finding.repairClass === "semantic")
        ? "repaired" : "accepted"
      : unknownReceipt ? "unknown_receipt"
        : hard ? "needs_upstream"
          : findings.some(finding => finding.repairClass === "semantic") ? "quarantined" : "blocked";
    const nextAction: PromptQualityShotOutcome["nextAction"] = status === "accepted" || status === "repaired" ? "continue"
      : status === "needs_upstream" ? "fix_upstream"
        : status === "quarantined" ? "repair_shot"
          : status === "unknown_receipt" ? "reconcile" : "manual_fix";
    return {
      shotId: item.shotId,
      status,
      technicalRetry: report?.frozenReview?.technicalRetry
        ?? report?.proofReuse?.sourceTechnicalRetry
        ?? report?.technicalRetry
        ?? first.reports.find(candidate => candidate.shotId === item.shotId)?.technicalRetry
        ?? 0,
      contentRepairAttempts: attempts.length,
      findingCodes: codes,
      nextAction,
      ...(attempts.find(attempt => attempt.reason)?.reason ? { reason: attempts.find(attempt => attempt.reason)!.reason } : {}),
    };
  });

  if (repairAttempt && eventWitnesses.length) repairAttempt = { ...repairAttempt, eventWitnesses };
  const finalContracts = finalCompiled.map((item) => item.compiled.contract);
  const decision = makeDecision({
    projectId: input.projectId,
    runId: input.runId,
    stageRunId: input.stageRunId,
    contracts: finalContracts,
    findings: finalFindings,
    reviewer,
    status: finalStatus,
    maxFinalPromptChars: input.maxFinalPromptChars,
    approvedProductionPlanSha256,
  });
  return {
    schemaVersion: SEMANTIC_QUALITY_POLICY_VERSION,
    mode: input.mode,
    status: finalStatus,
    checkedAt: new Date().toISOString(),
    projectId: input.projectId,
    runId: input.runId,
    stageRunId: input.stageRunId,
    shotContracts: finalCompiled.map((item) => ({
      shotId: item.shotId,
      source: item.source,
      contract: item.compiled.contract,
      hardErrors: item.compiled.hardErrors,
    })),
    semanticReports: finalReports,
    ...(baselineRepairs.length ? { baselineRepairs } : {}),
    findings: finalFindings,
    ...(input.maxFinalPromptChars !== undefined ? { maxFinalPromptChars: input.maxFinalPromptChars } : {}),
    ...(approvedProductionPlanSha256 ? { approvedProductionPlanSha256 } : {}),
    ...(repairPlan ? { repairPlan } : {}),
    ...(repairAttempt ? { repairAttempt } : {}),
    shotOutcomes,
    decision,
    g6Eligible: input.mode === "enforce" && finalStatus === "passed"
      && finalContracts.length > 0 && finalReports.length === finalContracts.length
      && finalContracts.every((contract) => validatePromptContract(contract).valid)
      && finalReports.every((report) => report.valid
        && report.commonSense.length > 0 && report.commonSense.every(c => c.verdict === "plausible")
        && SEMANTIC_QUALITY_CHECK_IDS.every((id) => report.checks.find((check) => check.id === id)?.pass === true)),
    renderEligible: false,
  };
}

export function writePromptQualityEvidence(directory: string, result: PromptQualityResult): PromptQualityEvidence {
  const orderedShotIds = result.shotContracts.map(item => item.shotId);
  const invalid = shotOrderError(orderedShotIds);
  if (invalid) throw new Error("G6_" + invalid);
  if (result.shotContracts.some(item => item.contract.shotId !== item.shotId)) throw new Error("G6_SHOT_ID_CONFLICT");
  mkdirSync(directory, { recursive: true });
  const write = (name: string, value: unknown): { path: string; sha256: string } => {
    const file = path.join(directory, name);
    const body = stableReport(value);
    writeFileSync(file, body, "utf8");
    return { path: file, sha256: digest(body) };
  };
  const contracts = result.shotContracts.map((item) => {
    const file = write(contractFileNames(item.shotId)[0]!, item.contract);
    return { shotId: item.shotId, ...file, contract: item.contract };
  });
  const semantic = write("semantic-quality-report.json", {
    schemaVersion: SEMANTIC_QUALITY_POLICY_VERSION,
    checkedAt: result.checkedAt,
    reports: result.semanticReports,
    ...(result.baselineRepairs ? { baselineRepairs: result.baselineRepairs } : {}),
    findings: result.findings,
    ...(result.maxFinalPromptChars !== undefined ? { maxFinalPromptChars: result.maxFinalPromptChars } : {}),
    ...(result.approvedProductionPlanSha256 ? { approvedProductionPlanSha256: result.approvedProductionPlanSha256 } : {}),
    repairAttempt: result.repairAttempt ?? null,
    shotOutcomes: result.shotOutcomes,
  });
  const decision = write("prompt-quality-decision.json", result.decision);
  const repairPlan = result.repairPlan ? write("prompt-semantic-repair-plan.json", result.repairPlan) : undefined;
  const repairAttempt = result.repairAttempt ? write("prompt-semantic-repair-attempt.json", result.repairAttempt) : undefined;
  return {
    schemaVersion: SEMANTIC_QUALITY_POLICY_VERSION,
    mode: result.mode,
    status: result.status,
    contracts,
    orderedShotIds,
    semanticReportPath: semantic.path,
    decisionPath: decision.path,
    ...(repairPlan ? { repairPlanPath: repairPlan.path } : {}),
    ...(repairAttempt ? { repairAttemptPath: repairAttempt.path } : {}),
    sha256: {
      order: sha256Json(orderedShotIds),
      contracts: sha256Json(contracts.map((item) => ({ shotId: item.shotId, sha256: item.sha256 }))),
      semanticReport: semantic.sha256,
      decision: decision.sha256,
      ...(repairPlan ? { repairPlan: repairPlan.sha256 } : {}),
      ...(repairAttempt ? { repairAttempt: repairAttempt.sha256 } : {}),
    },
  };
}

export function promptQualityAutoChecks(result: PromptQualityResult): AutoApprovalCheck[] {
  const limit = result.maxFinalPromptChars;
  return [
    ...(limit !== undefined ? [{
      id: "prompt-final-native-length",
      category: "deterministic" as const,
      status: result.shotContracts.every(item => item.contract.prompt.length <= limit) ? "passed" as const : "failed" as const,
      detail: `完整提示词字符数（上限 ${limit}，UTF-16）：${result.shotContracts.map(item => `${item.shotId}=${item.contract.prompt.length}`).join("、")}`,
      evidenceRef: "prompt-quality/decision",
    }] : []),
    ...(result.status === "stalled" ? [{
      id: "prompt-quality-stalled",
      category: "policy" as const,
      status: "failed" as const,
      detail: "一次字段级修复已用尽或复验仍失败，禁止自动重试和付费提交",
      evidenceRef: "prompt-quality/decision",
      repairClass: "no_repair" as const,
    }] : []),
    {
      id: "prompt-contract-fields",
      category: "deterministic",
      status: result.shotContracts.every((item) => item.hardErrors.length === 0) ? "passed" : "failed",
      detail: result.shotContracts.flatMap((item) => item.hardErrors.map((error) => `${item.shotId}:${error.code}`)).join(";")
        || "25/30 字段及消费矩阵完整",
      evidenceRef: "prompt-quality/decision",
      ...(result.shotContracts.some((item) => item.hardErrors.length > 0) ? { repairClass: "local_patch" as const } : {}),
    },
    ...result.findings.filter(finding => finding.code.startsWith("PHYSICAL_")).map((f, index) => ({
      id: "prompt-physical-" + index, category: "semantic" as const, status: "failed" as const,
      detail: [f.shotId, f.field, f.code, f.detail].join(" "), repairClass: "semantic" as const,
      evidenceRef: "prompt-quality/semantic-quality-report",
    })),
    {
      id: "prompt-common-sense",
      category: "semantic",
      status: result.semanticReports.length === result.shotContracts.length && result.semanticReports.length > 0
        && result.semanticReports.every(r => r.valid && r.commonSense.length && r.commonSense.every(c => c.verdict === "plausible"))
        && !result.findings.some(f => f.code.startsWith("PHYSICAL_") || f.code.startsWith("COMMON_SENSE_"))
        ? "passed" : "failed",
      detail: "常识检查 · " + result.semanticReports.map(r => r.shotId + " " +
        (r.commonSense.map(c => c.field + "/" + c.verdict).join("、") || "无有效结论")).join(" | "),
      evidenceRef: "prompt-quality/semantic-quality-report",
    },
    ...SEMANTIC_QUALITY_CHECK_IDS.map((id) => {
      const invalid = result.semanticReports.some((report) => !report.valid || report.checks.find((check) => check.id === id)?.pass !== true);
      return {
        id: `prompt-${id.toLowerCase()}`,
        category: "semantic" as const,
        status: invalid ? "failed" as const : "passed" as const,
        detail: result.semanticReports.map((report) => `${report.shotId}:${report.checks.find((check) => check.id === id)?.evidence ?? "未返回"}`).join(" | "),
        evidenceRef: "prompt-quality/semantic-quality-report",
        ...(invalid ? { repairClass: "semantic" as const } : {}),
      };
    }),
  ];
}

/** Small, secret-free status projection for run polling and persisted summaries. */
export function promptQualityRunProjection(result: PromptQualityResult): PromptQualityRunProjection {
  return {
    schemaVersion: result.schemaVersion,
    status: result.status,
    g6Eligible: result.g6Eligible,
    renderEligible: false,
    shotOutcomes: structuredClone(result.shotOutcomes),
    findings: result.findings.map(({ code, shotId, field, detail, repairClass }) => ({
      code, shotId, field, detail, repairClass,
    })),
    repairAttempt: result.repairAttempt ? {
      status: result.repairAttempt.status,
      ...(result.repairAttempt.reason ? { reason: result.repairAttempt.reason } : {}),
      changes: structuredClone(result.repairAttempt.changes),
      ...(result.repairAttempt.shotRepairAttempts
        ? { shotRepairAttempts: structuredClone(result.repairAttempt.shotRepairAttempts) } : {}),
    } : null,
  };
}
