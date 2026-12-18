import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { parseStrictSceneJsonObject } from "../../../packages/video-studio/src/scene-json-comma-recovery.js";
import { BudgetError, check, digest, record, safeHash, safeInteger, safeTaskId, type JsonObject } from "./provider-budget-policy.js";

const INVALID = "BUDGET_UNALLOCATED_INVALID";
const SCHEMA = "workloom.assign-unallocated/v1";
// Exact owner instruction, without storing its text. This is not a general
// permission to raise a customer's per-stage limit or to spend on media.
const AUTHORITY_SHA256 = "553831020f30f9f7904638d1d6d4c9f1a5bbf9d70e3a7e402413b7eec9a5a6ce";
export const INITIAL_TEXT_MICRO_CNY = 20_000_000;
const TOTAL = 30_000_000, VIDEO = 9_000_000;

export type UnallocatedOptions = {
  apply: boolean;
  decisionPath: string; approvalPath: string; taskPath: string; videoPath: string;
  decisionSha256: string; approvalSha256: string; taskSha256: string; videoSha256: string;
};

export type Assignment = {
  type: "assign-unallocated"; schema: typeof SCHEMA;
  task: string; projectId: string; scopeSha256: string; hash: string;
  journalSha256: string; journalBytes: number; settledMicroCny: number; operatorUid: number; at: number;
  approvalSha256: string; taskSha256: string; videoSha256: string; decisionSha256: string;
  totalMicroCny: number; fromMicroCny: number; videoMicroCny: number; otherMicroCny: number;
  addMicroCny: number; toMicroCny: number; initialAllocationVerified: true; noStricterLimitVerified: true;
};

function ensure(condition: unknown): asserts condition {
  check(condition, INVALID, 503);
}

function readPinned(path: string, sha256: string, maxBytes: number): string {
  ensure(path && safeHash(sha256));
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    ensure(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o600
      && stat.size > 0 && stat.size <= maxBytes);
    const bytes = readFileSync(fd);
    const raw = bytes.toString("utf8");
    ensure(bytes.length === stat.size && bytes.equals(Buffer.from(raw)) && digest(bytes) === sha256);
    return raw;
  } finally { closeSync(fd); }
}

function exact(value: unknown, names: string): asserts value is JsonObject {
  const keys = names.split(" ");
  ensure(record(value) && keys.length === Object.keys(value).length && keys.every(k => Object.hasOwn(value, k)));
}

function verifyVideo(raw: string) {
  const value = parseStrictSceneJsonObject(raw);
  exact(value, "estimate spend allowed reason");
  const { estimate, spend } = value;
  exact(estimate, "modelId provider unit units usd cny pricingAsOf note");
  exact(spend, "dayCny monthCny caps");
  exact(spend.caps, "dailyCapCny monthlyCapCny");
  ensure(value.allowed === true && value.reason === null && estimate.modelId === "happywan"
    && estimate.provider === "happywan" && estimate.unit === "second" && estimate.units === 30
    && estimate.cny === 9 && estimate.usd === null && typeof estimate.pricingAsOf === "string" && estimate.pricingAsOf
    && typeof estimate.note === "string" && spend.dayCny === 0 && spend.monthCny === 0
    && spend.caps.dailyCapCny === 9 && spend.caps.monthlyCapCny === 9);
}

function verifyTask(raw: string, task: string, project: string, settled: number) {
  const value = parseStrictSceneJsonObject(raw);
  exact(value, "rawIntent brief target task taskLimitCny textCeilingCny renderCeilingCny openingCostCny priorVideoOrders externalPublish repo source projectId setup timestamp");
  const { brief, openingCostCny } = value;
  ensure(value.task === task && value.projectId === project && value.target === 30 && value.taskLimitCny === 30
    && value.textCeilingCny === 20 && value.renderCeilingCny === 9 && value.priorVideoOrders === 0
    && value.externalPublish === false && typeof value.rawIntent === "string" && value.rawIntent.trim()
    && record(brief) && brief.duration === 30 && brief.videoModelId === "happywan" && brief.aspectRatio === "9:16"
    && record(brief.productionRequirements) && brief.productionRequirements.resolution === "480p"
    && typeof openingCostCny === "number" && openingCostCny >= 0 && openingCostCny <= settled / 1_000_000
    && openingCostCny === Math.round(openingCostCny * 1_000_000) / 1_000_000);
}

/** Verify every source on both activation and recovery. File contents, paths
 * and operator credentials never enter status or the append-only journal. */
export function readAssignment(o: UnallocatedOptions, task: string, scope: string): Assignment {
  try {
    const projectId = scope.split("/")[2];
    ensure(safeTaskId(task) && safeTaskId(projectId) && scope.split("/").length === 3 && scope.split("/").every(safeTaskId)
      && typeof o.apply === "boolean"
      && new Set([o.approvalSha256, o.taskSha256, o.videoSha256, o.decisionSha256]).size === 4);
    const approval = readPinned(o.approvalPath, o.approvalSha256, 4096);
    ensure(digest(approval.endsWith("\n") ? approval.slice(0, -1) : approval) === AUTHORITY_SHA256);
    const raw = readPinned(o.decisionPath, o.decisionSha256, 4096);
    const value = parseStrictSceneJsonObject(raw);
    exact(value, "schema task projectId scopeSha256 journalSha256 journalBytes hash settledMicroCny operatorUid at approvalSha256 taskSha256 videoSha256 totalMicroCny fromMicroCny videoMicroCny otherMicroCny addMicroCny toMicroCny initialAllocationVerified noStricterLimitVerified");
    ensure(JSON.stringify(value) === raw && value.schema === SCHEMA && value.task === task && value.projectId === projectId
      && value.scopeSha256 === digest(scope) && safeHash(value.journalSha256) && safeInteger(value.journalBytes, 1)
      && safeHash(value.hash) && safeInteger(value.at, 1) && safeInteger(value.operatorUid) && value.operatorUid === process.getuid?.()
      && value.approvalSha256 === o.approvalSha256 && value.videoSha256 === o.videoSha256 && value.taskSha256 === o.taskSha256
      && value.initialAllocationVerified === true && value.noStricterLimitVerified === true
      && value.totalMicroCny === TOTAL && value.videoMicroCny === VIDEO && value.otherMicroCny === 0
      && value.fromMicroCny === INITIAL_TEXT_MICRO_CNY && value.toMicroCny === TOTAL - VIDEO
      && value.addMicroCny === TOTAL - VIDEO - INITIAL_TEXT_MICRO_CNY
      && safeInteger(value.settledMicroCny, 1) && value.settledMicroCny <= INITIAL_TEXT_MICRO_CNY);
    verifyTask(readPinned(o.taskPath, o.taskSha256, 256 * 1024), task, projectId, value.settledMicroCny);
    verifyVideo(readPinned(o.videoPath, o.videoSha256, 16 * 1024));
    return { type: "assign-unallocated", ...value, decisionSha256: o.decisionSha256 } as Assignment;
  } catch {
    throw new BudgetError(INVALID, 503);
  }
}
