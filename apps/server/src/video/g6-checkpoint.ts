import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { verifiedResumeRequest } from "./archive-resume.js";

const VERSION = "workloom.g6-checkpoint/v1" as const;
const REVIEWED_VERSION = "workloom.g6-reviewed-checkpoint/v1" as const;
type Row = Record<string, unknown>;
export interface G6CheckpointScope {
  tenantId: string;
  workspaceId: string;
  projectId: string;
  runId: string;
  attempt: number;
  /** Server-controlled path ending in workspaces/<workspaceId>. */
  workDir: string;
  manifest: { path: string; sha256: string };
}
export interface G6CheckpointReceipt {
  schemaVersion: typeof VERSION;
  path: string;
  sha256: string;
  inputSha256: string;
  shotCount: number;
}
/** The G6-approved package. Unlike `g6-checkpoint.json`, this is written
 * after the G6 reviewer may have repaired fields, and is bound to the passed
 * gate decision; G7 continuation may use only this reviewed draft. */
export interface G6ReviewedCheckpointReceipt {
  schemaVersion: typeof REVIEWED_VERSION;
  path: string;
  sha256: string;
  inputSha256: string;
  shotCount: number;
  g6DecisionId: string;
}

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const record = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const component = (v: unknown): v is string => typeof v === "string" && !!v.trim()
  && v !== "." && v !== ".." && !/[/\\\0]/u.test(v);
function requireCheckpoint(value: unknown, code: string): asserts value {
  if (!value) throw new Error("G6_CHECKPOINT_" + code);
}

function readPrivateFile(path: string) {
  const before = lstatSync(path);
  requireCheckpoint(realpathSync(path) === path && before.isFile() && before.size > 0, "PATH");
  const bytes = readFileSync(path);
  const after = lstatSync(path);
  requireCheckpoint(before.size === bytes.length && before.ino === after.ino && before.dev === after.dev
    && before.mtimeMs === after.mtimeMs && realpathSync(path) === path, "CHANGED");
  return bytes;
}

/** Derive all filenames from the host scope. No path in a stored receipt selects a file. */
function context(input: G6CheckpointScope) {
  const { workDir, tenantId, workspaceId, projectId, runId, attempt, manifest } = input;
  requireCheckpoint([tenantId, workspaceId, projectId, runId].every(component)
    && Number.isSafeInteger(attempt) && attempt > 0 && basename(workDir) === workspaceId
    && basename(dirname(workDir)) === "workspaces" && realpathSync(workDir) === workDir
    && typeof manifest?.path === "string" && /^[a-f0-9]{64}$/u.test(manifest.sha256), "SCOPE");
  const scope = { tenantId, workspaceId, projectId, runId };
  const archive = join(dirname(dirname(workDir)), "archive", workspaceId, projectId, "stages", "preproduction");
  const bytes = readPrivateFile(join(archive, "attempt-" + attempt + ".input.json"));
  const envelope: unknown = JSON.parse(bytes.toString("utf8"));
  requireCheckpoint(record(envelope) && record(envelope.input) && envelope.input.pipelineKind === "narrative"
    && envelope.input.isMarketing === false && record(envelope.input.resumeSnapshot), "INPUT");
  const createdAt = envelope.input.resumeSnapshot.projectCreatedAt;
  requireCheckpoint((createdAt === null || typeof createdAt === "string")
    && verifiedResumeRequest(envelope, { scope, attempt, createdAt, isMarketing: false }), "INPUT");
  const dir = join(workDir, "gates", projectId, "attempt-" + attempt);
  const reportSha256 = digest(readPrivateFile(join(dir, "G6_PROMPT.md")));
  const identity = { schemaVersion: VERSION, scope, attempt, inputSha256: digest(bytes), reportSha256,
    manifest: { path: manifest.path, sha256: manifest.sha256 } };
  return { path: join(dir, "g6-checkpoint.json"), identity };
}

function checkShots(value: unknown): asserts value is Row[] {
  const seen = new Set<string>();
  requireCheckpoint(Array.isArray(value) && value.length && value.every((shot: unknown) => {
    if (!record(shot) || !component(shot.shotId) || seen.has(shot.shotId)
      || (shot.shot_id !== undefined && shot.shot_id !== shot.shotId)
      || typeof shot.duration !== "number" || !Number.isFinite(shot.duration) || shot.duration <= 0
      || !record(shot.fields) || !record(shot._workloomNarrativePortrait)) return false;
    seen.add(shot.shotId);
    return true;
  }), "SHOTS");
}

/** Publish only a complete, synced file. A second writer may re-use identical bytes only. */
function publish(path: string, bytes: Buffer) {
  const temp = path + "." + randomUUID() + ".tmp";
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temp, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    requireCheckpoint(readPrivateFile(path).equals(bytes), "CONFLICT");
  } finally {
    unlinkSync(temp);
  }
}

/** Called after portrait verification and before any G6 reviewer can mutate this package. */
export function saveG6Checkpoint(input: G6CheckpointScope & { shots: readonly Row[] }): G6CheckpointReceipt {
  const { path, identity } = context(input);
  checkShots(input.shots);
  const bytes = Buffer.from(JSON.stringify({ ...identity, shots: input.shots }, (_key, value: unknown) => {
    requireCheckpoint(typeof value !== "function" && typeof value !== "symbol"
      && (typeof value !== "number" || Number.isFinite(value)), "UNSERIALIZABLE");
    return value;
  }));
  publish(path, bytes);
  return { schemaVersion: VERSION, path, sha256: digest(bytes), inputSha256: identity.inputSha256, shotCount: input.shots.length };
}

/** A draft, never an approval. Both digests must come from the original server ledger. */
export function readG6Checkpoint(input: G6CheckpointScope & { inputSha256: string; checkpoint: unknown }) {
  const { path, identity } = context(input);
  const ref = input.checkpoint;
  requireCheckpoint(record(ref) && ref.schemaVersion === VERSION && ref.path === path && ref.inputSha256 === input.inputSha256
    && input.inputSha256 === identity.inputSha256, "BINDING");
  const bytes = readPrivateFile(path);
  const sha256 = digest(bytes);
  requireCheckpoint(sha256 === ref.sha256, "SHA256");
  const data: unknown = JSON.parse(bytes.toString("utf8"));
  requireCheckpoint(record(data), "FORMAT");
  const { shots, ...stored } = data;
  checkShots(shots);
  requireCheckpoint(isDeepStrictEqual(identity, stored) && shots.length === ref.shotCount, "BINDING");
  const checkpoint: G6CheckpointReceipt = { schemaVersion: VERSION, path, sha256,
    inputSha256: identity.inputSha256, shotCount: shots.length };
  return { checkpoint, shots };
}

/**
 * The reviewed checkpoint is still a draft, not an approval. It exists so a
 * later G7-only review never has to call the G6 reviewer again after a field
 * repair. The passed G6 gate proof and its signed auto-approval receipt are
 * the authority; this file only preserves the cards that decision approved.
 */
function reviewedContext(input: G6CheckpointScope & {
  g6DecisionId: string;
  promptContractSha256: string;
  autoApprovalEvidenceDigest: string;
  g6ReportSha256: string;
}) {
  const { tenantId, workspaceId, projectId, runId, attempt, workDir, manifest,
    g6DecisionId, promptContractSha256, autoApprovalEvidenceDigest, g6ReportSha256 } = input;
  requireCheckpoint(component(g6DecisionId)
    && [promptContractSha256, autoApprovalEvidenceDigest, g6ReportSha256]
      .every(value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)), "REVIEWED_SCOPE");
  const base = context({ tenantId, workspaceId, projectId, runId, attempt, workDir, manifest });
  const path = join(workDir, "gates", projectId, "attempt-" + attempt, "g6-reviewed", g6DecisionId + ".json");
  const identity = { ...base.identity, schemaVersion: REVIEWED_VERSION, g6DecisionId,
    promptContractSha256, autoApprovalEvidenceDigest, g6ReportSha256 };
  return { path, identity };
}

/** Called only after the G6 gate passed and its reviewed cards are final. */
export function saveG6ReviewedCheckpoint(input: G6CheckpointScope & {
  shots: readonly Row[];
  g6DecisionId: string;
  promptContractSha256: string;
  autoApprovalEvidenceDigest: string;
  g6ReportSha256: string;
}): G6ReviewedCheckpointReceipt {
  const { path, identity } = reviewedContext(input);
  checkShots(input.shots);
  const bytes = Buffer.from(JSON.stringify({ ...identity, shots: input.shots }, (_key, value: unknown) => {
    requireCheckpoint(typeof value !== "function" && typeof value !== "symbol"
      && (typeof value !== "number" || Number.isFinite(value)), "REVIEWED_UNSERIALIZABLE");
    return value;
  }));
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  requireCheckpoint(realpathSync(dirname(path)) === dirname(path), "REVIEWED_PATH");
  publish(path, bytes);
  return { schemaVersion: REVIEWED_VERSION, path, sha256: digest(bytes), inputSha256: identity.inputSha256,
    shotCount: input.shots.length, g6DecisionId: input.g6DecisionId };
}

/** Both the receipt in the passed gate proof and its source ledger digests are required. */
export function readG6ReviewedCheckpoint(input: G6CheckpointScope & {
  inputSha256: string;
  checkpoint: unknown;
  g6DecisionId: string;
  promptContractSha256: string;
  autoApprovalEvidenceDigest: string;
  g6ReportSha256: string;
}) {
  const { path, identity } = reviewedContext(input);
  const ref = input.checkpoint;
  requireCheckpoint(record(ref) && ref.schemaVersion === REVIEWED_VERSION && ref.path === path
    && ref.inputSha256 === input.inputSha256 && input.inputSha256 === identity.inputSha256
    && ref.g6DecisionId === input.g6DecisionId, "REVIEWED_BINDING");
  const bytes = readPrivateFile(path);
  const sha256 = digest(bytes);
  requireCheckpoint(sha256 === ref.sha256, "REVIEWED_SHA256");
  const data: unknown = JSON.parse(bytes.toString("utf8"));
  requireCheckpoint(record(data), "REVIEWED_FORMAT");
  const { shots, ...stored } = data;
  checkShots(shots);
  requireCheckpoint(isDeepStrictEqual(identity, stored) && shots.length === ref.shotCount, "REVIEWED_BINDING");
  const checkpoint: G6ReviewedCheckpointReceipt = { schemaVersion: REVIEWED_VERSION, path, sha256,
    inputSha256: identity.inputSha256, shotCount: shots.length, g6DecisionId: input.g6DecisionId };
  return { checkpoint, shots };
}
