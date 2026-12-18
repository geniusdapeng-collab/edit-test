import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { openNarrativeCache, type NarrativeOptions } from "./provider-budget-narrative.js";
import { INITIAL_TEXT_MICRO_CNY, readAssignment, type Assignment, type UnallocatedOptions } from "./provider-budget-unallocated.js";
import {
  approvedReservation, ARK_IMAGE_PATH, ARK_VIDEO_PATH, BudgetError, check, DEEPSEEK_CHAT_PATH, DEEPSEEK_MODEL, DEEPSEEK_RESPONSES_PATH,
  digest, exceededClaim, fullTextReservation, llmMicroCny, matchesSettlement, record, safeHash, safeInteger, safeTaskId, TASK_CAPS, WORKFLOW_TASK_CAPS_BY_PROFILE,
  type BudgetProfile, type BudgetScope, type Claim, type ImageProof, type Settlement, type TaskCaps,
  type WorkflowBudgetProfile, type WorkflowTaskCaps,
} from "./provider-budget-policy.js";

const JOURNAL_SCHEMA = "workloom.provider-budget-wal/v1";
// Previous gateways must not open a constrained journal and ignore the bound policy.
const BOUND_SCHEMA = "workloom.provider-budget-wal/v2";
type Approval = { approvedMicroCny: number | null; textOnly: boolean };
const MAX_JOURNAL_BYTES = 512 * 1024;
// Enough for a native text reservation, receipt and possible freeze record.
const ASSIGNED_REQUEST_BYTES = 2048;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,95}$/;

type BudgetLimits = { profile?: never; caps: TaskCaps }
  | { profile: WorkflowBudgetProfile; caps: WorkflowTaskCaps };
type Header = { schema: typeof JOURNAL_SCHEMA | typeof BOUND_SCHEMA; type: "open"; task: string; port: number; at: number;
  scope: BudgetScope; approval?: Approval } & BudgetLimits;
// Only individually reviewed pricing dates are allowed. Never infer future tariffs from the clock.
// https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
function reviewedWindow(day: "2026-12-13" | "2026-12-19") {
  const rate = Object.freeze({ day, model: "deepseek-flash",
    cnyPerMillionMiss: 1, cnyPerMillionHit: 0.02, cnyPerMillionOutput: 4 });
  const start = Date.parse(day + "T00:00:00+08:00");
  return Object.freeze({ rate, start, cutoff: start + 23 * 3_600_000 });
}
const originalWindow = reviewedWindow("2026-12-13");
const reviewedWindows = [originalWindow, reviewedWindow("2026-12-19")];
type WeekendWindow = ReturnType<typeof reviewedWindow>;
const WEEKEND_TIMEOUT_MS = 300_000;
// The old one-shot allocation and expired-ticket paths stay bound to their original date.
function weekendAdmission(at: number, window: WeekendWindow = originalWindow): boolean {
  const weekday = new Date(at + 8 * 3_600_000).getUTCDay();
  return safeInteger(at, window.start) && at < window.cutoff && (weekday === 0 || weekday === 6)
    && at + WEEKEND_TIMEOUT_MS < window.start + 86_400_000;
}

function weekendReceipt(begin: number, at: number): boolean {
  return reviewedWindows.some(window => weekendAdmission(begin, window))
    && safeInteger(at, begin) && at <= begin + WEEKEND_TIMEOUT_MS;
}

// Integer ceiling composes: ceil(ceil(peak micro-CNY) / 2) = ceil(peak / 2).
const costAtRate = (peak: number, weekend: boolean) => weekend ? Math.ceil(peak / 2) : peak;

type Reserve = { hash: string; wireSha256: string; at: number; claim: Claim } &
  ({ type: "reserve" } | { type: "reserve-weekend"; rate: WeekendWindow["rate"] });
type Ack = { type: "ack"; hash: string; at: number; taskId: string };
type Settle = { type: "settle" | "settle-weekend"; hash: string; at: number; usage: Settlement };
type Freeze = { type: "freeze"; hash: string; at: number; reason: string };
const RETAIN_SCHEMA = "workloom.retain-unknown-llm-cost/v1";
type RetentionDecision = { schema: typeof RETAIN_SCHEMA; task: string; hash: string; journalSha256: string;
  maxMicroCny: number; decisionSha256: string };
type Retain = RetentionDecision & { type: "retain"; at: number };
const INCREASE_SCHEMA = "workloom.increase-text-budget/v1";
const ORIGINAL_LIMIT = 11_000_000;
const ADDITIONAL_LIMIT = 2_000_000;
type IncreaseDecision = { schema: typeof INCREASE_SCHEMA; task: string; hash: string; journalSha256: string;
  operatorUid: number; fromMicroCny: number; addMicroCny: number; toMicroCny: number; approvalSha256: string; at: number };
type Increase = IncreaseDecision & { type: "increase-text-budget" };
export type IncreaseOptions = { decisionPath?: string; approvalPath?: string; sha256?: string };
const ALLOCATION_SCHEMA = "workloom.allocate-task-budget/v1";
type AllocationDecision = Omit<IncreaseDecision, "schema" | "addMicroCny" | "toMicroCny"> & {
  schema: typeof ALLOCATION_SCHEMA; totalMicroCny: number; textMicroCny: number; videoMicroCny: number;
};
type Allocation = AllocationDecision & { type: "allocate-task-budget" };
const REBALANCE_SCHEMA = "workloom.rebalance-task-budget/v1";
// The separate media service keeps this hard cap. Its headroom is not text credit.
const EXTERNAL_VIDEO_CAP = 9_000_000;
type RebalanceDecision = Omit<AllocationDecision, "schema"> & {
  schema: typeof REBALANCE_SCHEMA; allocationSha256: string; remainingMicroCny: number; videoCapMicroCny: number;
};
type Rebalance = RebalanceDecision & { type: "rebalance-task-budget" };
const FINAL_SCHEMA = "workloom.final-text-window/v1";
type FinalDecision = Omit<RebalanceDecision, "schema"> & { schema: typeof FINAL_SCHEMA; rebalanceSha256: string };
type FinalWindow = FinalDecision & { type: "final-text-window" };

function validFinal(value: unknown): value is FinalDecision {
  if (!record(value) || value.schema !== FINAL_SCHEMA || !safeHash(value.rebalanceSha256)) return false;
  const { rebalanceSha256, ...base } = value;
  return validRebalance({ ...base, schema: REBALANCE_SCHEMA });
}

const RENEWAL_SCHEMA = "workloom.expired-prompt-review/v1";
type ReviewTarget = { shotId: string; payloadHash: string; bodyJsonSha256: string; expiredAt: number; approvalId: string };
type ReviewDecision = Omit<FinalDecision, "schema"> & {
  schema: typeof RENEWAL_SCHEMA; finalSha256: string; consentSha256: string; projectId: string;
  sourceStageRunId: string; sourceOutputSha256: string; shots: ReviewTarget[];
};
type ReviewRenewal = ReviewDecision & { type: "expired-prompt-review" };
export type RenewalOptions = IncreaseOptions & { consentPath?: string };

function validReview(value: unknown): value is ReviewDecision {
  if (!record(value) || value.schema !== RENEWAL_SCHEMA || !safeInteger(value.at, 1)) return false;
  const { finalSha256, consentSha256, projectId, sourceStageRunId, sourceOutputSha256, shots, ...base } = value;
  const at = value.at;
  return safeHash(finalSha256) && safeHash(consentSha256) && consentSha256 !== base.approvalSha256
    && safeTaskId(projectId) && safeTaskId(sourceStageRunId) && safeHash(sourceOutputSha256)
    && validFinal({ ...base, schema: FINAL_SCHEMA }) && Array.isArray(shots) && shots.length > 0 && shots.length <= 10
    && shots.every(x => record(x) && Object.keys(x).length === 5 && safeTaskId(x.shotId)
      && safeHash(x.payloadHash) && safeHash(x.bodyJsonSha256) && safeInteger(x.expiredAt, 1) && x.expiredAt <= at
      && typeof x.approvalId === "string" && /^apr-[a-f0-9]{20}$/.test(x.approvalId))
    && ["shotId", "payloadHash", "approvalId"].every(k => new Set(shots.map(x => x[k])).size === shots.length);
}

function readRenewal(options: RenewalOptions): ReviewDecision | undefined {
  const decision = readChange(options, validReview, "BUDGET_REVIEW_INVALID");
  if (!decision) {
    check(options.consentPath === undefined, "BUDGET_REVIEW_INVALID", 503);
    return;
  }
  check(options.consentPath, "BUDGET_REVIEW_INVALID", 503);
  try {
    check(digest(readChangeFile(options.consentPath, 65536, "BUDGET_REVIEW_INVALID")) === decision.consentSha256,
      "BUDGET_REVIEW_INVALID", 503);
  } catch { throw new BudgetError("BUDGET_REVIEW_INVALID", 503); }
  return decision;
}

// A changed review artifact for a rejected shot is neither a media retry
// nor a new text allowance. Its original admission stays consumed.
const CORRECTION_SCHEMA = "workloom.camera-review-evidence/v1";
type CorrectionDecision = {
  schema: typeof CORRECTION_SCHEMA; task: string; journalSha256: string; reviewSha256: string;
  approvalSha256: string; failureSha256: string; promptSha256: string; verificationSha256: string;
  operatorUid: number; at: number; shotId: string; projectId: string; payloadHash: string;
  qualificationId: string; sourceStageRunId: string; hash: string;
};
type Correction = CorrectionDecision & { type: "camera-review-evidence" };
export type CorrectionOptions = IncreaseOptions & { failurePath?: string };

function validCorrection(x: unknown): x is CorrectionDecision {
  return record(x) && x.schema === CORRECTION_SCHEMA && Object.keys(x).length === 16
    && safeInteger(x.operatorUid) && x.operatorUid === process.getuid?.() && safeInteger(x.at, 1)
    && safeTaskId(x.task) && safeTaskId(x.shotId) && safeTaskId(x.projectId) && safeTaskId(x.sourceStageRunId)
    && typeof x.qualificationId === "string" && /^PQ-[0-9a-f]{8}$/.test(x.qualificationId)
    && [x.journalSha256, x.reviewSha256, x.approvalSha256, x.failureSha256, x.promptSha256,
      x.verificationSha256, x.payloadHash, x.hash].every(v => safeHash(v));
}

function readCorrection(options: CorrectionOptions): CorrectionDecision | undefined {
  const code = "BUDGET_CORRECTION_INVALID";
  const d = readChange(options, validCorrection, code);
  if (!d) {
    check(options.failurePath === undefined, code, 503);
    return;
  }
  try {
    check(options.failurePath, code, 503);
    const bytes = readChangeFile(options.failurePath, 65536, code);
    const summary: unknown = JSON.parse(bytes.toString("utf8"));
    check(digest(bytes) === d.failureSha256 && record(summary) && summary.mode === "service-production"
      && summary.projectId === d.projectId && summary.sourceStageRunId === d.sourceStageRunId && summary.status === "unverified"
      && summary.modelId === "happywan" && Array.isArray(summary.shots) && summary.shots.length === 1, code, 503);
    const row: unknown = summary.shots[0];
    check(record(row) && row.shotId === d.shotId && row.promptSha256 === d.promptSha256 && row.status === "unverified"
      && row.sourceStageRunId === d.sourceStageRunId && !row.approvalId && !row.taskId && !row.jobId && !row.assetId
      && typeof row.error === "string" && row.error.startsWith("SERVICE_REJECTED: PRODUCTION_REVIEW_REJECTED:")
      && row.error.includes("cameraFixed=false"), code, 503);
  } catch { throw new BudgetError(code, 503); }
  return d;
}

function validReviewBody(body: unknown, phase: ReviewDecision, target: ReviewTarget, correction?: Correction): boolean {
  if (!record(body) || !Array.isArray(body.messages) || body.messages.length !== 1
    || body.messages[0]?.role !== "user") return false;
  const parts = body.messages[0].content;
  if (!Array.isArray(parts) || parts.length !== 3 || !parts.every(x => x?.type === "text" && typeof x.text === "string")
    || parts[0].text !== "" || !parts[1].text.startsWith(`你是视频监制。项目 ${phase.projectId}，环节 prompt，证据批次 1/1。\n`)
    || !parts[2].text.startsWith("以下是产物正文（完整）：")) return false;
  const raw = parts[2].text.slice(parts[2].text.indexOf("\n") + 1);
  try {
    const lines = (parts[1].text as string).split("\n");
    const contextLines = lines.filter(line => line.startsWith('{"qualificationId":'));
    if (contextLines.length !== 1 || !lines.some(line => line.startsWith("source-current: passed "))
      || !lines.some(line => line.startsWith("request-complete: passed "))
      || !lines.at(-1)?.startsWith('只输出 JSON: {"approved":true|false,')) return false;
    const context: unknown = JSON.parse(contextLines[0]!);
    if (!record(context) || context.shotId !== target.shotId || context.sourceStageRunId !== phase.sourceStageRunId
      || context.payloadHash !== target.payloadHash || !safeHash(context.requestHash)
      || !safeTaskId(context.qualificationId)) return false;
    const view: unknown = JSON.parse(raw);
    if (!record(view) || JSON.stringify(view) !== raw || !record(view.script) || !record(view.compiledRequest)
      || !record(view.wireRequest)) return false;
    const compiled = view.compiledRequest;
    if (correction) {
      const camera = view.cameraControl;
      if (!record(camera) || camera.mode !== "prompt-only" || camera.wireParameter !== null
        || typeof camera.verification !== "string" || digest(camera.verification) !== correction.verificationSha256
        || !record(view.params) || view.params.cameraFixed !== false || context.qualificationId === correction.qualificationId
        || typeof view.script.md !== "string" || digest(view.script.md) !== correction.promptSha256) return false;
    }
    return view.shotId === target.shotId && view.script.shot_id === target.shotId && view.script.project_id === phase.projectId
      && view.sourceStageRunId === phase.sourceStageRunId && view.sourceOutputSha256 === phase.sourceOutputSha256
      && compiled.provider === "happywan" && compiled.providerModel === "happywan"
      && compiled.payloadHash === target.payloadHash && view.wireRequest.payloadHash === target.payloadHash
      && view.wireRequest.bodyJsonSha256 === target.bodyJsonSha256 && typeof compiled.bodyJson === "string"
      && digest(compiled.bodyJson) === target.bodyJsonSha256;
  } catch { return false; }
}

type Event = Assignment | Correction | ReviewRenewal | FinalWindow | Reserve | Ack | Settle | Freeze | Retain | Increase | Allocation | Rebalance;

function validRebalance(value: unknown): value is RebalanceDecision {
  return record(value) && Object.keys(value).length === 14 && value.schema === REBALANCE_SCHEMA
    && safeTaskId(value.task) && safeHash(value.hash) && safeHash(value.journalSha256)
    && safeHash(value.approvalSha256) && safeHash(value.allocationSha256)
    && safeInteger(value.operatorUid) && value.operatorUid === process.getuid?.() && safeInteger(value.at, 1)
    && safeInteger(value.fromMicroCny, 1) && safeInteger(value.remainingMicroCny) && safeInteger(value.totalMicroCny, 1)
    && safeInteger(value.textMicroCny, 1) && value.textMicroCny > value.fromMicroCny
    && value.videoCapMicroCny === EXTERNAL_VIDEO_CAP && safeInteger(value.videoMicroCny, EXTERNAL_VIDEO_CAP + 1)
    && value.videoMicroCny === value.totalMicroCny - value.textMicroCny;
}

function validAllocation(value: unknown): value is AllocationDecision {
  return record(value) && Object.keys(value).length === 11 && value.schema === ALLOCATION_SCHEMA
    && safeTaskId(value.task) && safeHash(value.hash) && safeHash(value.journalSha256) && safeHash(value.approvalSha256)
    && safeInteger(value.operatorUid) && value.operatorUid === process.getuid?.() && safeInteger(value.at, 1)
    && value.fromMicroCny === ORIGINAL_LIMIT + ADDITIONAL_LIMIT && value.totalMicroCny === 30_000_000
    && value.textMicroCny === 15_000_000 && value.videoMicroCny === value.totalMicroCny - value.textMicroCny;
}

function validIncrease(value: unknown): value is IncreaseDecision {
  return record(value) && Object.keys(value).length === 10 && value.schema === INCREASE_SCHEMA
    && safeTaskId(value.task) && safeHash(value.hash) && safeHash(value.journalSha256) && safeHash(value.approvalSha256)
    && safeInteger(value.operatorUid) && value.operatorUid === process.getuid?.() && safeInteger(value.at, 1)
    && value.fromMicroCny === ORIGINAL_LIMIT && value.addMicroCny === ADDITIONAL_LIMIT
    && value.toMicroCny === ORIGINAL_LIMIT + ADDITIONAL_LIMIT;
}

// Both artifacts are private, bounded, ordinary files. Only their digests and
// the fixed decision fields are retained. The operator verifies human consent.
function readChangeFile(path: string, maxBytes: number, code: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o600
      && stat.size > 0 && stat.size <= maxBytes, code, 503);
    const bytes = readFileSync(fd);
    const raw = bytes.toString("utf8");
    check(bytes.length === stat.size && bytes.equals(Buffer.from(raw)) && raw.trim(), code, 503);
    return bytes;
  } finally { closeSync(fd); }
}

function readChange<T extends IncreaseDecision | AllocationDecision | RebalanceDecision | FinalDecision | ReviewDecision | CorrectionDecision>(
  options: IncreaseOptions, validate: (value: unknown) => value is T, code: string,
): T | undefined {
  try {
    check(safeHash(options.sha256), code, 503);
    if (options.decisionPath === undefined && options.approvalPath === undefined) return undefined;
    check(options.decisionPath && options.approvalPath, code, 503);
    const bytes = readChangeFile(options.decisionPath, 4096, code);
    const raw = bytes.toString("utf8");
    const decision: unknown = JSON.parse(raw);
    check(validate(decision) && raw === JSON.stringify(decision) && digest(bytes) === options.sha256
      && digest(readChangeFile(options.approvalPath, 65_536, code)) === decision.approvalSha256,
    code, 503);
    return decision;
  } catch {
    throw new BudgetError(code, 503);
  }
}

function validDecision(value: unknown): value is RetentionDecision {
  return record(value) && value.schema === RETAIN_SCHEMA && safeTaskId(value.task) && safeHash(value.hash)
    && safeHash(value.journalSha256) && safeInteger(value.maxMicroCny, 1) && safeHash(value.decisionSha256);
}

// The named local operator supplies a digest of separate, explicit approval. No
// provider data, bearer credential or free-form text goes into the journal.
function readRetentionDecision(path: string): RetentionDecision {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      check(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o600
        && stat.size > 0 && stat.size <= 4096, "BUDGET_RETENTION_INVALID", 503);
      const bytes = readFileSync(fd);
      const raw = bytes.toString("utf8");
      const decision: unknown = JSON.parse(raw);
      check(bytes.length === stat.size && validDecision(decision) && Object.keys(decision).length === 6
        && (raw === JSON.stringify(decision) || raw === JSON.stringify(decision) + "\n"),
      "BUDGET_RETENTION_INVALID", 503);
      return decision;
    } finally { closeSync(fd); }
  } catch {
    throw new BudgetError("BUDGET_RETENTION_INVALID", 503);
  }
}

function matchesRequest(event: Reserve, profile: BudgetProfile, scope: BudgetScope): boolean {
  const matches = (path: string) => event.hash === digest(`${path}\n${event.wireSha256}`);
  const { claim } = event;
  if (claim.kind === "llm") return matches(DEEPSEEK_CHAT_PATH) || profile === "workflow-v2" && matches(DEEPSEEK_RESPONSES_PATH);
  if (claim.kind === "image") return matches(ARK_IMAGE_PATH);
  return matches(ARK_VIDEO_PATH)
    && (scope.video.seconds === null || claim.seconds === scope.video.seconds)
    && (scope.video.resolution === null || claim.resolution === scope.video.resolution)
    && (scope.video.ratio === null || claim.ratio === scope.video.ratio);
}

export interface Reservation {
  readonly hash: string;
  readonly wireSha256: string;
  readonly claim: Claim;
  readonly weekendAt?: number;
  taskId?: string;
  usage?: Settlement;
}

function validateClaim(claim: unknown, capped: boolean): claim is Claim {
  if (!record(claim) || !safeInteger(claim.microCny, 1)) return false;
  if (claim.kind === "llm") return safeInteger(claim.inputTokens, 1) && safeInteger(claim.maxOutputTokens, 1)
    && (capped || claim.microCny === llmMicroCny(claim.inputTokens, claim.maxOutputTokens));
  if (claim.kind === "image") return safeInteger(claim.inputImages) && claim.inputImages <= 4;
  return claim.kind === "video" && safeInteger(claim.seconds, TASK_CAPS.minVideoSeconds) && claim.seconds <= TASK_CAPS.maxVideoSeconds
    && (claim.resolution === "720p" || claim.resolution === "1080p") && typeof claim.ratio === "string";
}

function validateSettlement(usage: unknown, capped: boolean, weekend: boolean): usage is Settlement {
  if (!record(usage) || !safeInteger(usage.microCny)) return false;
  if (usage.kind === "llm") return safeInteger(usage.inputTokens, 1) && safeInteger(usage.outputTokens)
    && (usage.cachedInputTokens === undefined || (capped && safeInteger(usage.cachedInputTokens) && usage.cachedInputTokens <= usage.inputTokens))
    && usage.microCny === costAtRate(llmMicroCny(usage.inputTokens, usage.outputTokens, usage.cachedInputTokens), weekend);
  if (usage.kind === "image") return record(usage.image) && safeHash(usage.image.urlHash)
    && safeInteger(usage.image.width, 1) && safeInteger(usage.image.height, 1);
  return usage.kind === "video" && typeof usage.status === "string" && ["succeeded", "failed", "cancelled", "expired"].includes(usage.status);
}

function validCap(value: unknown): value is number | null {
  return value === null || safeInteger(value);
}

function existingCaps(value: unknown, profile: BudgetProfile | undefined): TaskCaps | WorkflowTaskCaps {
  check(record(value)
    && validCap(value.llmCalls) && validCap(value.llmGrossTokens)
    && validCap(value.imageCalls) && validCap(value.videoCalls)
    && safeInteger(value.minVideoSeconds, 1) && safeInteger(value.maxVideoSeconds, Number(value.minVideoSeconds))
    && validCap(value.totalVideoSeconds) && validCap(value.microCny) && validCap(value.windowMs),
  "BUDGET_JOURNAL_INVALID", 503);
  if (profile !== undefined) {
    check(validCap(value.llmEstimatedMaxMicroCny) && validCap(value.mediaMicroCny),
      "BUDGET_JOURNAL_INVALID", 503);
  }
  return value as TaskCaps | WorkflowTaskCaps;
}

function parseEvent(raw: string, capped: boolean, assignment?: Assignment): Event {
  const row: unknown = JSON.parse(raw);
  check(record(row) && safeHash(row.hash) && safeInteger(row.at, 1), "BUDGET_JOURNAL_INVALID", 503);
  if (row.type === "assign-unallocated") {
    check(assignment && raw === JSON.stringify(assignment), "BUDGET_UNALLOCATED_MISMATCH", 503);
    return assignment;
  }
  if (row.type === "reserve-weekend") {
    const at = row.at;
    const window = reviewedWindows.find(candidate => weekendAdmission(at, candidate));
    check(window && capped && safeHash(row.wireSha256) && validateClaim(row.claim, true) && row.claim.kind === "llm"
      && Object.keys(row.claim).length === 4 && JSON.stringify(row.rate) === JSON.stringify(window.rate)
      && Object.keys(row).length === 6 && JSON.stringify(row) === raw, "BUDGET_JOURNAL_INVALID", 503);
    return { type: row.type, hash: row.hash, wireSha256: row.wireSha256, at, claim: row.claim, rate: window.rate };
  }
  if (row.type === "reserve" && row.rate === undefined && safeHash(row.wireSha256) && validateClaim(row.claim, capped)) {
    return { type: row.type, hash: row.hash, wireSha256: row.wireSha256, at: row.at, claim: row.claim };
  }
  if (row.type === "ack" && safeTaskId(row.taskId)) return { type: row.type, hash: row.hash, at: row.at, taskId: row.taskId };
  if ((row.type === "settle" || row.type === "settle-weekend") && validateSettlement(row.usage, capped, row.type === "settle-weekend")) {
    if (row.type === "settle-weekend") check(capped && row.usage.kind === "llm" && Object.keys(row).length === 4
      && Object.keys(row.usage).length === (row.usage.cachedInputTokens === undefined ? 4 : 5)
      && JSON.stringify(row) === raw, "BUDGET_JOURNAL_INVALID", 503);
    return { type: row.type, hash: row.hash, at: row.at, usage: row.usage };
  }
  if (row.type === "camera-review-evidence") {
    const { type, ...decision } = row;
    check(validCorrection(decision) && JSON.stringify({ type, ...decision }) === raw, "BUDGET_CORRECTION_INVALID", 503);
    return { type, ...decision };
  }
  if (row.type === "expired-prompt-review") {
    const { type, ...decision } = row;
    check(validReview(decision) && JSON.stringify({ type, ...decision }) === raw, "BUDGET_REVIEW_INVALID", 503);
    return { type, ...decision };
  }
  if (row.type === "final-text-window") {
    const { type, ...decision } = row;
    check(validFinal(decision) && JSON.stringify({ type, ...decision }) === raw, "BUDGET_FINAL_WINDOW_INVALID", 503);
    return { type, ...decision };
  }
  if (row.type === "rebalance-task-budget") {
    const { type, ...decision } = row;
    check(validRebalance(decision) && JSON.stringify({ type, ...decision }) === raw, "BUDGET_REBALANCE_INVALID", 503);
    return { type, ...decision };
  }
  if (row.type === "allocate-task-budget") {
    const { type, ...decision } = row;
    check(validAllocation(decision) && JSON.stringify({ type, ...decision }) === raw, "BUDGET_ALLOCATION_INVALID", 503);
    return { type, ...decision };
  }
  if (row.type === "increase-text-budget") {
    const { type, ...decision } = row;
    check(validIncrease(decision) && JSON.stringify({ type, ...decision }) === raw, "BUDGET_INCREASE_INVALID", 503);
    return { type, ...decision };
  }
  if (row.type === "retain") {
    const { type, at, ...decision } = row;
    check(validDecision(decision) && Object.keys(decision).length === 6 && JSON.stringify(row) === raw,
      "BUDGET_JOURNAL_INVALID", 503);
    return { type, at, ...decision };
  }
  if (row.type === "freeze" && typeof row.reason === "string" && ERROR_CODE.test(row.reason)) return { type: row.type, hash: row.hash, at: row.at, reason: row.reason };
  throw new BudgetError("BUDGET_JOURNAL_INVALID", 503);
}

/**
 * Only the owner of the bound TCP listener may open a journal. Its header
 * permanently binds it to that port. Independent starts on different ports
 * cannot open the same journal, including simultaneous first creation.
 */
export class BudgetJournal {
  private readonly byHash = new Map<string, Reservation>();
  private readonly byTask = new Map<string, Reservation>();
  private readonly byImage = new Map<string, ImageProof>();
  private freezeEvent: Freeze | undefined;
  private retained: Retain | undefined;
  private increase: Increase | undefined;
  private allocation: Allocation | undefined;
  private rebalance: Rebalance | undefined;
  private finalWindow?: FinalWindow;
  private finalUsed = false;
  private review?: ReviewRenewal;
  private reviewed = 0;
  private correction?: Correction;
  private assignment?: Assignment;
  private corrected = false;
  private readonly reviewHashes: string[] = [];
  private writeFailed = false;

  private constructor(private readonly fd: number, private readonly header: Header, private readonly now: () => number,
    private readonly path: string, private journalSize: number, private readonly weekend?: WeekendWindow) {}

  static open(path: string, port: number, task: string, scope: BudgetScope, now: () => number, profile: BudgetProfile = "case",
    approvedMicroCny: number | null = null, textOnly = false, retainUnknownCostPath?: string, flashWeekendCst?: string,
    increase?: IncreaseOptions, allocation?: IncreaseOptions, rebalance?: IncreaseOptions,
    finalWindow?: IncreaseOptions, renewal?: RenewalOptions, correction?: CorrectionOptions,
    unallocated?: { options: UnallocatedOptions; narrative: NarrativeOptions; fixture: boolean }): BudgetJournal {
    if (unallocated !== undefined) check(unallocated && textOnly && profile === "workflow-v2"
      && approvedMicroCny === INITIAL_TEXT_MICRO_CNY && flashWeekendCst && !retainUnknownCostPath
      && !increase && !allocation && !rebalance && !finalWindow && !renewal && !correction
      && scope.video.seconds === 30 && scope.video.ratio === "9:16" && scope.video.resolution === "480p"
      && scope.inlineImageSha256.length === 0, "BUDGET_UNALLOCATED_INVALID", 503);
    const assignment = unallocated && readAssignment(unallocated.options, task, unallocated.narrative.scope);
    if (increase !== undefined) check(increase && retainUnknownCostPath === undefined && textOnly && profile === "workflow-v2"
      && approvedMicroCny === ORIGINAL_LIMIT, "BUDGET_INCREASE_INVALID", 503);
    if (allocation !== undefined) check(allocation && increase && increase.decisionPath === undefined
      && increase.approvalPath === undefined && allocation.sha256 !== increase.sha256,
    "BUDGET_ALLOCATION_INVALID", 503);
    if (rebalance !== undefined) check(rebalance && allocation && increase && allocation.decisionPath === undefined
      && allocation.approvalPath === undefined && rebalance.sha256 !== allocation.sha256 && rebalance.sha256 !== increase.sha256,
    "BUDGET_REBALANCE_INVALID", 503);
    if (finalWindow !== undefined) check(finalWindow && rebalance && !rebalance.decisionPath && !rebalance.approvalPath
      && ![rebalance.sha256, allocation?.sha256, increase?.sha256].includes(finalWindow.sha256),
    "BUDGET_FINAL_WINDOW_INVALID", 503);
    if (renewal !== undefined) check(renewal && finalWindow && finalWindow.decisionPath === undefined
      && finalWindow.approvalPath === undefined && renewal.sha256 !== finalWindow.sha256, "BUDGET_REVIEW_INVALID", 503);
    if (correction !== undefined) check(correction && renewal && renewal.decisionPath === undefined
      && renewal.approvalPath === undefined && renewal.consentPath === undefined && correction.sha256 !== renewal.sha256,
    "BUDGET_CORRECTION_INVALID", 503);
    const pendingCorrection = correction === undefined ? undefined : readCorrection(correction);
    const pendingReview = renewal === undefined ? undefined : readRenewal(renewal);
    const pendingFinal = finalWindow === undefined ? undefined : readChange(finalWindow, validFinal, "BUDGET_FINAL_WINDOW_INVALID");
    const pendingRebalance = rebalance === undefined ? undefined : readChange(rebalance, validRebalance, "BUDGET_REBALANCE_INVALID");
    const pendingIncrease = increase === undefined ? undefined : readChange(increase, validIncrease, "BUDGET_INCREASE_INVALID");
    const pendingAllocation = allocation === undefined ? undefined : readChange(allocation, validAllocation, "BUDGET_ALLOCATION_INVALID");
    const weekend = reviewedWindows.find(candidate => candidate.rate.day === flashWeekendCst);
    if (flashWeekendCst !== undefined) check(weekend && DEEPSEEK_MODEL === weekend.rate.model
      && profile === "workflow-v2" && textOnly && approvedMicroCny !== null && weekendAdmission(now(), weekend),
      "BUDGET_FLASH_WEEKEND_INVALID", 503);
    check(approvedMicroCny === null || safeInteger(approvedMicroCny, 1), "BUDGET_APPROVED_CNY_INVALID", 503);
    const approval = approvedMicroCny === null && !textOnly ? undefined : { approvedMicroCny, textOnly };
    const schema = approval ? BOUND_SCHEMA : JOURNAL_SCHEMA;
    // Keep existing case headers readable by earlier releases. The distinct
    // workflow headers pin each explicit profile and its exact limits.
    const limits: BudgetLimits = profile === "case" ? { caps: TASK_CAPS } : { profile, caps: WORKFLOW_TASK_CAPS_BY_PROFILE[profile] };
    const flags = constants.O_NOFOLLOW | constants.O_APPEND | constants.O_RDWR;
    const decision = retainUnknownCostPath === undefined ? undefined : readRetentionDecision(retainUnknownCostPath);
    let fd: number;
    let created = false;
    try {
      // No change decision may create a journal or replace its original header.
      const existingOnly = decision || increase || assignment;
      fd = openSync(path, existingOnly ? flags : flags | constants.O_CREAT | constants.O_EXCL, 0o600);
      created = !existingOnly;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new BudgetError("BUDGET_JOURNAL_UNAVAILABLE", 503);
      fd = openSync(path, flags);
    }
    try {
      const stat = fstatSync(fd);
      check(stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o077) && stat.uid === process.getuid?.()
        && stat.size <= MAX_JOURNAL_BYTES, "BUDGET_JOURNAL_UNSAFE", 503);
      if (created) {
        const header: Header = { schema, type: "open", task, port, at: now(), scope, ...limits, approval };
        check(safeInteger(header.at, 1), "BUDGET_CLOCK_INVALID", 503);
        const journal = new BudgetJournal(fd, header, now, path, 0, weekend);
        journal.append(header);
        const parent = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
        try { fsyncSync(parent); } finally { closeSync(parent); }
        return journal;
      }
      const bytes = readFileSync(fd);
      const contents = bytes.toString("utf8");
      check(bytes.equals(Buffer.from(contents)) && bytes.length === stat.size && contents.endsWith("\n"), "BUDGET_JOURNAL_INVALID", 503);
      const [first, ...rest] = contents.slice(0, -1).split("\n");
      const header: unknown = JSON.parse(first ?? "");
      check(record(header) && header.schema === schema && header.type === "open"
        && JSON.stringify(header.approval) === JSON.stringify(approval)
        && (!approval || JSON.stringify(header.caps) === JSON.stringify(limits.caps))
        && header.task === task && header.port === port && safeInteger(header.at, 1)
        && header.profile === limits.profile && JSON.stringify(header.scope) === JSON.stringify(scope),
      "BUDGET_JOURNAL_SCOPE_MISMATCH", 503);
      const caps = existingCaps(header.caps, header.profile as BudgetProfile | undefined);
      const journal = new BudgetJournal(fd, {
        schema, type: "open", task, port, at: header.at, scope, approval,
        ...(limits.profile === undefined ? { caps: caps as TaskCaps } : { profile: limits.profile, caps: caps as WorkflowTaskCaps }),
      }, now, path, stat.size, weekend);
      let prefixLength = Buffer.byteLength(first!) + 1;
      let latestAt = header.at;
      let last: Event | undefined;
      for (const line of rest) {
        const event = parseEvent(line, approvedMicroCny !== null, assignment);
        if (event.type === "assign-unallocated") {
          check(unallocated && !unallocated.options.apply, "BUDGET_UNALLOCATED_ALREADY_USED", 503);
          journal.verifyAssignment(event, bytes.subarray(0, prefixLength), latestAt, last);
        }
        if (event.type === "reserve-weekend") check(profile === "workflow-v2" && textOnly && event.at >= header.at,
          "BUDGET_JOURNAL_INVALID", 503);
        if (approval && (event.type === "reserve" || event.type === "reserve-weekend")) {
          check(!journal.frozen && (!textOnly || event.claim.kind === "llm") && matchesRequest(event, profile, scope),
            "BUDGET_JOURNAL_INVALID", 503);
          if (journal.review) journal.verifyReviewSlot(event.type === "reserve-weekend", event.at, event.hash, event.wireSha256);
          else if (journal.finalWindow) journal.verifyLastReservation(event.type === "reserve-weekend", event.at, event.claim.microCny);
          const limit = journal.currentLimit;
          if (limit !== null) check(event.claim.microCny === costAtRate(approvedReservation(event.claim), event.type === "reserve-weekend")
            && event.claim.microCny <= limit - journal.counters().usage.microCny, "BUDGET_JOURNAL_INVALID", 503);
        }
        if (approval && (event.type === "settle" || event.type === "settle-weekend")) {
          const entry = journal.find(event.hash);
          check(entry && matchesSettlement(entry.claim, event.usage)
            && (!exceededClaim(entry.claim, event.usage) || journal.frozen), "BUDGET_JOURNAL_INVALID", 503);
        }
        if (event.type === "retain") journal.verifyRetention(event, digest(bytes.subarray(0, prefixLength)));
        if (event.type === "increase-text-budget") {
          journal.verifyIncrease(event, digest(bytes.subarray(0, prefixLength)), increase?.sha256, latestAt);
        }
        if (event.type === "allocate-task-budget") {
          journal.verifyAllocation(event, digest(bytes.subarray(0, prefixLength)), allocation?.sha256, latestAt);
        }
        if (event.type === "rebalance-task-budget") {
          journal.verifyRebalance(event, digest(bytes.subarray(0, prefixLength)), rebalance?.sha256, allocation?.sha256, latestAt);
        }
        if (event.type === "final-text-window") {
          journal.verifyFinal(event, digest(bytes.subarray(0, prefixLength)), finalWindow?.sha256,
            rebalance?.sha256, allocation?.sha256, latestAt);
        }
        if (event.type === "expired-prompt-review") {
          journal.verifyReview(event, digest(bytes.subarray(0, prefixLength)), renewal?.sha256, finalWindow?.sha256, latestAt);
        }
        if (event.type === "camera-review-evidence") {
          journal.verifyCorrection(event, digest(bytes.subarray(0, prefixLength)), correction?.sha256, renewal?.sha256, latestAt);
        }
        latestAt = Math.max(latestAt, event.at);
        journal.apply(event);
        last = event;
        prefixLength += Buffer.byteLength(line) + 1;
      }
      if (assignment && unallocated) {
        if (unallocated.options.apply) {
          journal.verifyAssignment(assignment, bytes, latestAt, last);
          check(bytes.length + Buffer.byteLength(JSON.stringify(assignment)) + 1 + ASSIGNED_REQUEST_BYTES <= MAX_JOURNAL_BYTES,
            "BUDGET_JOURNAL_SPACE_REQUIRED", 503);
          // Authenticate the original sidecar before writing. Never create a
          // new binding to make an unrelated or missing cache look admissible.
          openNarrativeCache(unallocated.narrative, path, journal, unallocated.fixture, true, bytes);
          check(!journal.expired, "BUDGET_UNALLOCATED_MISMATCH", 503);
          journal.write(assignment);
        }
        check(journal.assignment, "BUDGET_UNALLOCATED_MISMATCH", 503);
      }
      if (pendingIncrease) {
        const event: Increase = { type: "increase-text-budget", ...pendingIncrease };
        journal.verifyIncrease(event, digest(bytes), increase?.sha256, latestAt);
        check(!journal.expired, "BUDGET_INCREASE_MISMATCH", 503);
        journal.write(event);
      }
      if (increase) check(journal.increase, "BUDGET_INCREASE_MISMATCH", 503);
      if (pendingAllocation) {
        const event: Allocation = { type: "allocate-task-budget", ...pendingAllocation };
        journal.verifyAllocation(event, digest(bytes), allocation?.sha256, latestAt);
        check(!journal.expired, "BUDGET_ALLOCATION_MISMATCH", 503);
        journal.write(event);
      }
      if (allocation) check(journal.allocation, "BUDGET_ALLOCATION_MISMATCH", 503);
      if (pendingRebalance) {
        const event: Rebalance = { type: "rebalance-task-budget", ...pendingRebalance };
        journal.verifyRebalance(event, digest(bytes), rebalance?.sha256, allocation?.sha256, latestAt);
        check(!journal.expired, "BUDGET_REBALANCE_MISMATCH", 503);
        journal.write(event);
      }
      if (rebalance) check(journal.rebalance, "BUDGET_REBALANCE_MISMATCH", 503);
      if (pendingFinal) {
        const event: FinalWindow = { type: "final-text-window", ...pendingFinal };
        journal.verifyFinal(event, digest(bytes), finalWindow?.sha256, rebalance?.sha256, allocation?.sha256, latestAt);
        check(weekend === originalWindow && !journal.expired, "BUDGET_FINAL_WINDOW_MISMATCH", 503);
        journal.write(event);
      }
      if (finalWindow) check(journal.finalWindow, "BUDGET_FINAL_WINDOW_MISMATCH", 503);
      if (pendingReview) {
        const event: ReviewRenewal = { type: "expired-prompt-review", ...pendingReview };
        journal.verifyReview(event, digest(bytes), renewal?.sha256, finalWindow?.sha256, latestAt);
        check(weekend === originalWindow && !journal.expired, "BUDGET_REVIEW_MISMATCH", 503);
        journal.write(event);
      }
      if (renewal) check(journal.review, "BUDGET_REVIEW_MISMATCH", 503);
      if (pendingCorrection) {
        const event: Correction = { type: "camera-review-evidence", ...pendingCorrection };
        journal.verifyCorrection(event, digest(bytes), correction?.sha256, renewal?.sha256, latestAt);
        check(weekend === originalWindow && !journal.expired, "BUDGET_CORRECTION_MISMATCH", 503);
        journal.write(event);
      }
      if (correction) check(journal.correction, "BUDGET_CORRECTION_MISMATCH", 503);
      if (decision) {
        const event: Retain = { ...decision, type: "retain", at: now() };
        journal.verifyRetention(event, digest(bytes));
        journal.write(event);
      }
      const uncertain = [...journal.byHash.values()].find((entry) =>
        !entry.taskId && !entry.usage && entry.hash !== journal.retained?.hash);
      if (uncertain) journal.freeze(uncertain.hash, "BUDGET_INTERRUPTED_WITHOUT_RECEIPT");
      return journal;
    } catch (error) {
      closeSync(fd);
      throw error instanceof BudgetError ? error : new BudgetError("BUDGET_JOURNAL_INVALID", 503);
    }
  }

  private get currentLimit(): number | null {
    return this.assignment?.toMicroCny ?? this.review?.textMicroCny ?? this.finalWindow?.textMicroCny ?? this.rebalance?.textMicroCny ?? this.allocation?.textMicroCny ?? this.increase?.toMicroCny
      ?? this.header.approval?.approvedMicroCny ?? null;
  }

  private verifyAssignment(event: Assignment, prefix: Buffer, latestAt: number, last?: Event): void {
    const { usage } = this.counters();
    check(!this.assignment && !this.retained && !this.increase && !this.frozen && !this.expired
      && this.weekend && weekendAdmission(event.at, this.weekend) && event.at >= latestAt && safeInteger(this.now(), event.at)
      && this.header.schema === BOUND_SCHEMA && this.currentLimit === event.fromMicroCny
      && last?.type === "settle-weekend" && last.hash === event.hash && this.find(last.hash)?.usage?.kind === "llm"
      && prefix.length === event.journalBytes && digest(prefix) === event.journalSha256
      && usage.microCny === event.settledMicroCny && usage.reservedMicroCny === 0 && usage.llmCalls > 0
      && [...this.byHash.values()].every(row => row.usage?.kind === "llm"),
    "BUDGET_UNALLOCATED_MISMATCH", 503);
  }

  // This is a separately instructed, ordered review of expired tickets.
  // It never reopens the final writing window or grants a media permission.
  private verifyReview(event: ReviewRenewal, prefix: string, pin: string | undefined,
    finalPin: string | undefined, latestAt: number): void {
    const { type, ...decision } = event;
    const prior = this.finalWindow;
    const { usage } = this.counters();
    const held = [...this.byHash.values()].filter(x => !x.usage);
    check(!this.review && this.finalUsed && prior && this.retained && !this.frozen && validReview(decision)
      && safeHash(pin) && digest(JSON.stringify(decision)) === pin && event.journalSha256 === prefix
      && event.finalSha256 === finalPin && event.rebalanceSha256 === prior.rebalanceSha256
      && event.allocationSha256 === prior.allocationSha256 && event.approvalSha256 === prior.approvalSha256
      && event.task === prior.task && event.hash === prior.hash && event.operatorUid === prior.operatorUid
      && event.totalMicroCny === prior.totalMicroCny && event.fromMicroCny === prior.textMicroCny
      && event.remainingMicroCny === prior.textMicroCny - usage.microCny
      && event.shots.every(x => x.expiredAt >= prior.at)
      && event.at >= latestAt && weekendAdmission(event.at) && safeInteger(this.now(), event.at)
      && held.length === 1 && held[0]?.hash === this.retained.hash && usage.reservedMicroCny === this.retained.maxMicroCny,
    "BUDGET_REVIEW_MISMATCH", 503);
  }

  private verifyCorrection(event: Correction, prefix: string, pin: string | undefined,
    reviewPin: string | undefined, latestAt: number): void {
    const { type, ...d } = event;
    const phase = this.review;
    const index = phase?.shots.findIndex(x => x.shotId === d.shotId && x.payloadHash === d.payloadHash) ?? -1;
    const { usage } = this.counters();
    check(!this.correction && !this.frozen && this.retained && phase && validCorrection(d)
      && phase.shots.length === this.reviewed && index >= 0 && this.reviewHashes[index] === d.hash
      && this.find(d.hash)?.usage?.kind === "llm" && safeHash(pin) && digest(JSON.stringify(d)) === pin
      && d.journalSha256 === prefix && d.reviewSha256 === reviewPin && d.approvalSha256 === phase.consentSha256
      && d.task === phase.task && d.projectId === phase.projectId && d.sourceStageRunId === phase.sourceStageRunId
      && d.at >= latestAt && weekendAdmission(d.at) && safeInteger(this.now(), d.at)
      && usage.reservedMicroCny === this.retained.maxMicroCny
      && usage.microCny + costAtRate(this.retained.maxMicroCny, true) <= phase.textMicroCny,
    "BUDGET_CORRECTION_MISMATCH", 503);
  }

  private verifyReviewSlot(weekend: boolean, at: number, hash: string, wire: string): ReviewTarget {
    const target = this.correction
      ? !this.corrected && this.review?.shots.find(x => x.shotId === this.correction?.shotId)
      : this.review?.shots[this.reviewed];
    check(target && this.review, "BUDGET_REVIEW_EXHAUSTED", 429);
    check(weekend && weekendAdmission(at) && at >= (this.correction?.at ?? this.review.at) && hash === digest(DEEPSEEK_CHAT_PATH + "\n" + wire)
      && this.counters().usage.reservedMicroCny === this.retained?.maxMicroCny, "BUDGET_REVIEW_SCOPE", 403);
    return target;
  }

  // Only the exact shortfall for one full native window may come from unused
  // headroom. It can never be reused, including after a low-cost settlement.
  private verifyFinal(event: FinalWindow, prefix: string, pin: string | undefined,
    rebalancePin: string | undefined, allocationPin: string | undefined, latestAt: number): void {
    const { type, ...decision } = event;
    const prior = this.rebalance;
    const { usage } = this.counters();
    const held = [...this.byHash.values()].filter(item => !item.usage);
    check(!this.finalWindow && prior && this.retained && !this.frozen && validFinal(decision)
      && safeHash(pin) && digest(JSON.stringify(decision)) === pin && event.journalSha256 === prefix
      && event.rebalanceSha256 === rebalancePin && event.allocationSha256 === allocationPin
      && event.approvalSha256 === prior.approvalSha256 && event.operatorUid === prior.operatorUid
      && event.task === prior.task && event.hash === this.retained.hash && event.totalMicroCny === prior.totalMicroCny
      && event.at >= latestAt && weekendAdmission(event.at) && safeInteger(this.now(), event.at)
      && event.fromMicroCny === prior.textMicroCny && event.remainingMicroCny === event.fromMicroCny - usage.microCny
      && held.length === 1 && held[0]?.hash === this.retained.hash && usage.reservedMicroCny === this.retained.maxMicroCny
      && event.textMicroCny === usage.microCny + costAtRate(this.retained.maxMicroCny, true),
    "BUDGET_FINAL_WINDOW_MISMATCH", 503);
  }

  private verifyLastReservation(weekend: boolean, at: number, amount: number): void {
    check(!this.finalUsed, "BUDGET_FINAL_WINDOW_USED", 429);
    check(weekend && weekendAdmission(at) && this.finalWindow && at >= this.finalWindow.at && this.retained
      && amount === costAtRate(this.retained.maxMicroCny, true), "BUDGET_FINAL_WINDOW_MISMATCH", 503);
  }

  // Recompute the balance at the decision's exact position, before replaying
  // later usage. Never release the retained reservation or reprice old calls.
  private verifyRebalance(event: Rebalance, prefix: string, pin: string | undefined,
    allocationPin: string | undefined, latestAt: number): void {
    const { type, ...decision } = event;
    const prior = this.allocation;
    const retained = this.retained;
    const { usage } = this.counters();
    const unsettled = [...this.byHash.values()].filter(item => !item.usage);
    check(!this.rebalance && prior && this.increase && retained && !this.frozen && validRebalance(decision)
      && this.header.schema === BOUND_SCHEMA && this.header.profile === "workflow-v2" && this.header.approval?.textOnly
      && safeHash(pin) && digest(JSON.stringify(decision)) === pin && event.journalSha256 === prefix
      && event.allocationSha256 === allocationPin && event.approvalSha256 === prior.approvalSha256
      && event.task === this.header.task && event.hash === retained.hash && event.operatorUid === prior.operatorUid
      && event.at >= latestAt && safeInteger(this.now(), event.at)
      && event.totalMicroCny === prior.totalMicroCny && this.currentLimit === event.fromMicroCny
      && event.remainingMicroCny === prior.textMicroCny - usage.microCny
      && unsettled.length === 1 && unsettled[0]?.hash === retained.hash
      && usage.reservedMicroCny === retained.maxMicroCny, "BUDGET_REBALANCE_MISMATCH", 503);
  }

  private verifyAllocation(event: Allocation, prefix: string, pin: string | undefined, latestAt: number): void {
    const { type, ...decision } = event;
    const prior = this.increase;
    const retained = this.retained;
    const { usage } = this.counters();
    const unsettled = [...this.byHash.values()].filter(item => !item.usage);
    check(!this.allocation && prior && !this.frozen && validAllocation(decision)
      && safeHash(pin) && digest(JSON.stringify(decision)) === pin && event.journalSha256 === prefix
      && event.task === this.header.task && event.hash === prior.hash && event.approvalSha256 === prior.approvalSha256
      && event.at >= latestAt && safeInteger(this.now(), event.at)
      && this.header.schema === BOUND_SCHEMA && this.header.profile === "workflow-v2" && this.header.approval?.textOnly
      && this.currentLimit === event.fromMicroCny && usage.microCny <= event.fromMicroCny
      && retained && unsettled.length === 1 && unsettled[0]?.hash === retained.hash
      && usage.reservedMicroCny === retained.maxMicroCny, "BUDGET_ALLOCATION_MISMATCH", 503);
  }

  private verifyIncrease(event: Increase, prefixSha256: string, pin: string | undefined, latestAt: number): void {
    const { type, ...decision } = event;
    const retained = this.retained;
    const { usage } = this.counters();
    const unsettled = [...this.byHash.values()].filter(entry => !entry.usage);
    const held = unsettled[0];
    check(!this.increase && !this.frozen && validIncrease(decision) && safeHash(pin) && digest(JSON.stringify(decision)) === pin
      && this.header.schema === BOUND_SCHEMA && this.header.profile === "workflow-v2" && this.header.approval?.textOnly
      && this.header.approval.approvedMicroCny === event.fromMicroCny && usage.microCny <= event.fromMicroCny
      && event.task === this.header.task && event.journalSha256 === prefixSha256 && event.at >= latestAt
      && safeInteger(this.now(), event.at) && retained && retained.hash === event.hash
      && event.approvalSha256 !== retained.decisionSha256 && event.approvalSha256 !== prefixSha256
      && unsettled.length === 1 && held?.hash === retained.hash && held.claim.kind === "llm"
      && held.claim.microCny === retained.maxMicroCny && usage.reservedMicroCny === retained.maxMicroCny,
    "BUDGET_INCREASE_MISMATCH", 503);
  }

  private verifyRetention(event: Retain, prefixSha256: string): void {
    const frozen = this.freezeEvent;
    const unresolved = [...this.byHash.values()].filter(entry => !entry.usage);
    const entry = unresolved[0];
    const limit = this.header.approval?.approvedMicroCny;
    check(!this.retained && !this.writeFailed && this.header.schema === BOUND_SCHEMA
      && this.header.profile === "workflow-v2" && this.header.approval?.textOnly && safeInteger(limit, 1)
      && event.task === this.header.task && event.journalSha256 === prefixSha256
      && frozen?.reason === "BUDGET_UPSTREAM_TRANSPORT_UNKNOWN" && frozen.hash === event.hash
      && safeInteger(event.at, frozen.at) && unresolved.length === 1 && entry?.hash === event.hash
      && !entry.taskId && entry.claim.kind === "llm" && event.maxMicroCny === entry.claim.microCny
      && event.maxMicroCny === approvedReservation(entry.claim) && this.counters().usage.microCny <= limit
      && ![...this.byHash.values()].some(item => item.usage && exceededClaim(item.claim, item.usage)),
    "BUDGET_RETENTION_MISMATCH", 503);
  }

  private append(event: Header | Event): void {
    try {
      const stat = fstatSync(this.fd);
      const current = lstatSync(this.path);
      const bytes = Buffer.from(JSON.stringify(event) + "\n");
      if (stat.nlink !== 1 || stat.size !== this.journalSize || current.ino !== stat.ino || current.dev !== stat.dev
        || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size + bytes.length > MAX_JOURNAL_BYTES) {
        throw new Error("budget journal unavailable");
      }
      for (let offset = 0; offset < bytes.length;) {
        const written = writeSync(this.fd, bytes, offset, bytes.length - offset);
        if (written <= 0) throw new Error("budget journal short write");
        offset += written;
      }
      fsyncSync(this.fd);
      this.journalSize += bytes.length;
    } catch {
      this.writeFailed = true;
      throw new BudgetError("BUDGET_JOURNAL_WRITE_FAILED", 503);
    }
  }

  private apply(event: Event): void {
    const previous = this.byHash.get(event.hash);
    const valid = (condition: unknown) => check(condition, "BUDGET_JOURNAL_INVALID", 503);
    if (event.type === "reserve" || event.type === "reserve-weekend") {
      valid(!previous);
      if (this.correction) this.corrected = true;
      else if (this.review) {
        this.reviewed++;
        this.reviewHashes.push(event.hash);
      } else if (this.finalWindow) this.finalUsed = true;
      this.byHash.set(event.hash, { hash: event.hash, wireSha256: event.wireSha256, claim: event.claim,
        ...(event.type === "reserve-weekend" ? { weekendAt: event.at } : {}) });
      return;
    }
    check(previous, "BUDGET_JOURNAL_INVALID", 503);
    if (event.type === "ack") {
      valid(previous.claim.kind === "video" && !previous.taskId && !previous.usage && !this.byTask.has(event.taskId));
      previous.taskId = event.taskId;
      this.byTask.set(event.taskId, previous);
    } else if (event.type === "settle" || event.type === "settle-weekend") {
      valid(previous.weekendAt === undefined ? event.type === "settle"
        : event.type === "settle-weekend" && weekendReceipt(previous.weekendAt, event.at));
      valid(event.hash !== this.retained?.hash && !previous.usage && previous.claim.kind === event.usage.kind && (previous.claim.kind !== "video" || previous.taskId));
      previous.usage = event.usage;
      if (event.usage.kind === "image") this.byImage.set(event.usage.image.urlHash, event.usage.image);
    } else if (event.type === "retain") {
      // Deliberately keep the reservation unresolved and charged at its full
      // bound. Neither replay nor a later settlement can turn it into credit.
      this.retained = event;
      this.freezeEvent = undefined;
    } else if (event.type === "assign-unallocated") {
      this.assignment = event;
    } else if (event.type === "increase-text-budget") {
      this.increase = event;
    } else if (event.type === "allocate-task-budget") {
      this.allocation = event;
    } else if (event.type === "rebalance-task-budget") {
      this.rebalance = event;
    } else if (event.type === "final-text-window") {
      this.finalWindow = event;
    } else if (event.type === "camera-review-evidence") {
      this.correction = event;
    } else if (event.type === "expired-prompt-review") {
      this.review = event;
    } else if (event.type === "freeze") {
      valid(!this.freezeEvent && this.retained?.hash !== event.hash);
      this.freezeEvent = event;
    }
  }

  private write(event: Event): void {
    check(!this.writeFailed, "BUDGET_JOURNAL_WRITE_FAILED", 503);
    this.append(event);
    this.apply(event);
  }

  get deadline(): number | null {
    return this.header.caps.windowMs === null ? null : this.header.at + this.header.caps.windowMs;
  }
  // Read-only estimate. Exact admissions still use the actual claim in reserve().
  get fullTextHoldMicroCny(): number {
    return costAtRate(fullTextReservation(), !!this.weekend);
  }
  get expired(): boolean {
    if (this.weekend) {
      const at = this.now();
      if (!weekendAdmission(at, this.weekend) || at < this.header.at) return true;
    }
    const deadline = this.deadline;
    return deadline !== null && (this.now() < this.header.at || this.now() >= deadline);
  }
  get frozen(): string | null { return this.writeFailed ? "BUDGET_JOURNAL_WRITE_FAILED" : this.freezeEvent?.reason ?? null; }
  find(hash: string): Reservation | undefined { return this.byHash.get(hash); }
  task(taskId: string): Reservation | undefined { return this.byTask.get(taskId); }
  image(urlHash: string): ImageProof | undefined { return this.byImage.get(urlHash); }

  reserve(hash: string, wireSha256: string, claim: Claim, body?: unknown): void {
    check(!this.frozen, "BUDGET_FROZEN", 423);
    check(!this.expired, "BUDGET_DEADLINE_EXCEEDED", 423);
    if (this.assignment) check(this.journalSize + ASSIGNED_REQUEST_BYTES <= MAX_JOURNAL_BYTES,
      "BUDGET_JOURNAL_SPACE_REQUIRED", 503);
    if (this.review) {
      const target = this.verifyReviewSlot(!!this.weekend, this.now(), hash, wireSha256);
      check(validReviewBody(body, this.review, target, this.correction)
        && digest(JSON.stringify(body)) === wireSha256, "BUDGET_REVIEW_SCOPE", 403);
    } else check(!this.finalUsed, "BUDGET_FINAL_WINDOW_USED", 429);
    check(!this.byHash.has(hash), "BUDGET_DUPLICATE_REQUEST", 409);
    const { usage, estimatedCost } = this.counters();
    const { caps } = this.header;
    const approved = this.currentLimit;
    if (this.header.approval?.textOnly) check(claim.kind === "llm", "BUDGET_MEDIA_DISABLED", 403);
    if (approved !== null) {
      const microCny = costAtRate(approvedReservation(claim), !!this.weekend);
      check(safeInteger(microCny, 1) && microCny <= approved - usage.microCny, "BUDGET_CNY_EXCEEDED", 429);
      claim = { ...claim, microCny };
    }
    if (claim.kind === "llm") {
      if (caps.llmCalls !== null && usage.llmCalls >= caps.llmCalls) {
        throw new BudgetError("BUDGET_LLM_CALLS_EXCEEDED", 429, this.header.profile === "workflow-v2"
          ? { profile: this.header.profile, resource: "llmCalls", used: usage.llmCalls, cap: caps.llmCalls }
          : undefined);
      }
      // In workflow mode each exact native request already proves its own
      // window. The call limit bounds the cumulative usage without clipping.
      if (!this.header.profile && caps.llmGrossTokens !== null) {
        check(usage.llmGrossTokens + claim.inputTokens + claim.maxOutputTokens <= caps.llmGrossTokens, "BUDGET_LLM_TOKENS_EXCEEDED", 429);
      }
    } else if (claim.kind === "image") {
      check(caps.imageCalls === null || usage.imageCalls + 1 <= caps.imageCalls, "BUDGET_IMAGE_COUNT_EXCEEDED", 429);
    } else {
      check((caps.videoCalls === null || usage.videoCalls + 1 <= caps.videoCalls)
        && (caps.totalVideoSeconds === null || usage.videoSeconds + claim.seconds <= caps.totalVideoSeconds),
      "BUDGET_VIDEO_LIMIT_EXCEEDED", 429);
    }
    if (this.header.profile) {
      const { media } = estimatedCost;
      if (claim.kind !== "llm" && this.header.caps.mediaMicroCny !== null) check(media.settledMicroCny + media.reservedMicroCny + claim.microCny <= this.header.caps.mediaMicroCny,
        "BUDGET_MEDIA_CNY_EXCEEDED", 429);
    } else if (this.header.caps.microCny !== null) {
      check(usage.microCny + claim.microCny <= this.header.caps.microCny, "BUDGET_CNY_EXCEEDED", 429);
    }
    const at = this.now();
    if (this.review) this.verifyReviewSlot(!!this.weekend, at, hash, wireSha256);
    else if (this.finalWindow) this.verifyLastReservation(!!this.weekend, at, claim.microCny);
    if (this.weekend) {
      check(at >= this.header.at && weekendAdmission(at, this.weekend), "BUDGET_FLASH_WEEKEND_EXPIRED", 423);
      this.write({ type: "reserve-weekend", hash, wireSha256, at, claim, rate: this.weekend.rate });
    } else this.write({ type: "reserve", hash, wireSha256, at, claim });
  }

  // Re-check after fsync. The provider timeout is bounded by the original reservation time.
  dispatchTimeout(hash: string, requestedMs: number): number {
    const begin = this.find(hash)?.weekendAt;
    if (begin === undefined) return requestedMs;
    const now = this.now();
    check(this.weekend && weekendAdmission(now, this.weekend) && now >= begin && now < begin + WEEKEND_TIMEOUT_MS,
      "BUDGET_FLASH_WEEKEND_EXPIRED", 423);
    return Math.min(requestedMs, begin + WEEKEND_TIMEOUT_MS - now);
  }

  accept(hash: string, taskId: string): void {
    check(!this.byTask.has(taskId), "BUDGET_UPSTREAM_TASK_CONFLICT", 502);
    this.write({ type: "ack", hash, taskId, at: this.now() });
  }

  settle(hash: string, usage: Settlement): void {
    check(this.retained?.hash !== hash, "BUDGET_COST_PERMANENTLY_HELD", 409);
    const at = this.now();
    const entry = this.find(hash);
    if (entry?.weekendAt !== undefined) {
      check(weekendReceipt(entry.weekendAt, at), "BUDGET_FLASH_WEEKEND_EXPIRED", 502);
      check(usage.kind === "llm" && validateSettlement(usage, true, true) && matchesSettlement(entry.claim, usage),
        "BUDGET_UPSTREAM_USAGE_UNVERIFIED", 502);
      this.write({ type: "settle-weekend", hash, usage, at });
    } else this.write({ type: "settle", hash, usage, at });
  }

  freeze(hash: string, reason: string): void {
    if (this.frozen) return;
    this.write({ type: "freeze", hash, reason, at: this.now() });
  }

  private counters() {
    let llmCalls = 0, llmGrossTokens = 0, imageCalls = 0, videoCalls = 0, videoSeconds = 0;
    let settledMicroCny = 0, reservedMicroCny = 0;
    let settledLlmInputTokens = 0, settledLlmOutputTokens = 0;
    const estimatedCost = { llm: { settledMicroCny: 0, reservedMicroCny: 0 }, media: { settledMicroCny: 0, reservedMicroCny: 0 } };
    for (const { claim, usage } of this.byHash.values()) {
      const cost = claim.kind === "llm" ? estimatedCost.llm : estimatedCost.media;
      if (usage) {
        settledMicroCny += usage.microCny;
        cost.settledMicroCny += usage.microCny;
      } else {
        reservedMicroCny += claim.microCny;
        cost.reservedMicroCny += claim.microCny;
      }
      if (claim.kind === "llm") {
        llmCalls++;
        if (usage?.kind === "llm") {
          settledLlmInputTokens += usage.inputTokens;
          settledLlmOutputTokens += usage.outputTokens;
          llmGrossTokens += usage.inputTokens + usage.outputTokens;
        } else {
          llmGrossTokens += claim.inputTokens + claim.maxOutputTokens;
        }
      } else if (claim.kind === "image") {
        imageCalls++;
      } else {
        videoCalls++;
        videoSeconds += claim.seconds;
      }
    }
    return { usage: { llmCalls, llmGrossTokens, settledLlmGrossTokens: settledLlmInputTokens + settledLlmOutputTokens,
      imageCalls, videoCalls, videoSeconds, microCny: settledMicroCny + reservedMicroCny, settledMicroCny, reservedMicroCny },
      estimatedCost, settledLlmInputTokens, settledLlmOutputTokens };
  }

  status() {
    const { usage, estimatedCost, settledLlmInputTokens, settledLlmOutputTokens } = this.counters();
    const frozen = this.frozen;
    const expired = this.expired;
    const requests = [...this.byHash.values()];
    const holds = requests.filter((entry) => !entry.usage);
    const approvedMicroCny = this.currentLimit;
    return { schema: JOURNAL_SCHEMA, task: this.header.task, openedAt: this.header.at, deadlineAt: this.deadline,
      ...(this.weekend ? { flashWeekendCst: this.weekend.rate.day, flashWeekendCutoffAt: this.weekend.cutoff } : {}),
      ...(this.header.approval ? { journalSchema: this.header.schema, textOnly: this.header.approval.textOnly, approvedMicroCny,
        remainingMicroCny: approvedMicroCny === null ? null : Math.max(0, approvedMicroCny - usage.microCny) } : {}),
      state: frozen ? "frozen" : expired ? "expired" : holds.length ? "held" : "live",
      live: !expired && !frozen, expired, frozen, held: holds.length > 0,
      scope: this.header.scope, caps: this.header.caps, usage,
      ...(this.header.profile ? { profile: this.header.profile, estimatedCost,
        settledLlmTokens: { input: settledLlmInputTokens, output: settledLlmOutputTokens } } : {}),
      consumed: { llmGrossTokens: usage.settledLlmGrossTokens, microCny: usage.settledMicroCny },
      reserved: { llmGrossTokens: usage.llmGrossTokens - usage.settledLlmGrossTokens, microCny: usage.reservedMicroCny, calls: holds.length },
      ...(this.assignment ? { unallocated: { fromMicroCny: this.assignment.fromMicroCny, addMicroCny: this.assignment.addMicroCny,
        toMicroCny: this.assignment.toMicroCny, totalMicroCny: this.assignment.totalMicroCny,
        videoMicroCny: this.assignment.videoMicroCny, decisionSha256: this.assignment.decisionSha256, at: this.assignment.at } } : {}),
      ...(this.correction ? { cameraEvidence: { used: this.corrected, shotId: this.correction.shotId, at: this.correction.at } } : {}),
      ...(this.review ? { expiredReview: { admitted: this.reviewed, total: this.review.shots.length,
        projectId: this.review.projectId, sourceStageRunId: this.review.sourceStageRunId,
        videoMicroCny: this.review.videoMicroCny, totalMicroCny: this.review.totalMicroCny, at: this.review.at } } : {}),
      ...(this.finalWindow ? { finalWindow: { used: this.finalUsed, fromMicroCny: this.finalWindow.fromMicroCny,
        remainingMicroCny: this.finalWindow.remainingMicroCny, totalMicroCny: this.finalWindow.totalMicroCny,
        textMicroCny: this.finalWindow.textMicroCny, videoMicroCny: this.finalWindow.videoMicroCny,
        videoCapMicroCny: this.finalWindow.videoCapMicroCny, at: this.finalWindow.at } } : {}),
      ...(this.rebalance ? { rebalance: { fromMicroCny: this.rebalance.fromMicroCny,
        remainingMicroCny: this.rebalance.remainingMicroCny, totalMicroCny: this.rebalance.totalMicroCny,
        textMicroCny: this.rebalance.textMicroCny, videoMicroCny: this.rebalance.videoMicroCny,
        videoCapMicroCny: this.rebalance.videoCapMicroCny, at: this.rebalance.at } } : {}),
      ...(this.allocation ? { allocation: { fromMicroCny: this.allocation.fromMicroCny, totalMicroCny: this.allocation.totalMicroCny,
        textMicroCny: this.allocation.textMicroCny, videoMicroCny: this.allocation.videoMicroCny, at: this.allocation.at } } : {}),
      ...(this.increase ? { increase: { fromMicroCny: this.increase.fromMicroCny, addMicroCny: this.increase.addMicroCny,
        toMicroCny: this.increase.toMicroCny, at: this.increase.at } } : {}),
      ...(this.retained ? { retained: { hash: this.retained.hash, maxMicroCny: this.retained.maxMicroCny,
        usageVerified: false, at: this.retained.at } } : {}),
      receipts: requests.map((entry) => ({ wireSha256: entry.wireSha256, kind: entry.claim.kind,
        state: entry.hash === this.retained?.hash ? "retained_unknown" : entry.usage ? "settled" : entry.taskId ? "accepted" : "held", taskId: entry.taskId ?? null })),
      tasks: [...this.byTask].map(([taskId, entry]) => ({ taskId, state: entry.usage?.kind === "video" ? entry.usage.status : "accepted" })) };
  }

  close(): void { closeSync(this.fd); }
}
