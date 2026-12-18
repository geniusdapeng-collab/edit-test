/** Native Film continuation for the existing Studio workflow receipt. */
import { assertControlHandoff, inspectControlMedia } from "./control-review.mjs";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { AI_PRODUCTION_DEFAULT_STAGES } from "./ai-production-defaults.ts";
import { noMusic } from "../../../packages/video-studio/src/narrative-prd-contract.ts";
import { normalizePrdProductionProfile } from "../../../packages/video-studio/src/prd-authority.ts";
import { admitFilmBudget, FilmContinuationError, filmRuntimeEnv } from "./codex-video-film-admission.mjs";
import { HAPPY_WAN_REQUIRED, requiresHappyWanService } from "./codex-video-route.mjs";
import { copyServiceSources, verifyServiceSources } from "./service-film-receipt.mts";
import { assertFilmCoverProof } from "./film-cover-proof.mjs";
import { validateCoverCopyDeck } from "./cover-delivery-policy.mjs";
export { FilmContinuationError };

const HASH = /^[a-f0-9]{64}$/u;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u;
const MAX_BYTES = 8 * 1024 * 1024;
const SCHEMA = "workloom.codex-video-film-continuation/v1";
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const bytesOf = (value) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
const requireMatch = (value, code) => { if (!value) throw new FilmContinuationError(code); };
const safeId = (value) => typeof value === "string" && ID.test(value) && !value.includes("..");
function inside(parent, path) {
  const rel = relative(parent, path);
  return Boolean(rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

function readRegular(file, maxBytes = MAX_BYTES) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    requireMatch(info.isFile() && info.nlink === 1 && info.size > 0 && info.size <= maxBytes, "FILM_FILE_INVALID");
    const bytes = readFileSync(fd);
    requireMatch(bytes.length <= maxBytes, "FILM_FILE_INVALID");
    return bytes;
  } finally { closeSync(fd); }
}

function freezeFile(file, bytes) {
  const fd = openSync(file, "wx", 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); }
  finally { closeSync(fd); }
  const directory = openSync(dirname(file), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

function prepareFile(file, bytes) {
  if (existsSync(file)) requireMatch(readRegular(file, Math.max(MAX_BYTES, bytes.length)).equals(bytes), "FILM_PREPARED_INPUT_CHANGED");
  else freezeFile(file, bytes);
}

function verifiedArchiveFile(root, ref, expectedRef, digest) {
  requireMatch(ref === expectedRef && HASH.test(digest ?? ""), "ARCHIVE_REFERENCE_INVALID");
  const file = join(root, ref);
  requireMatch(realpathSync(file) === file, "ARCHIVE_PATH_NOT_CANONICAL");
  const bytes = readRegular(file);
  requireMatch(hash(bytes) === digest, "ARCHIVE_DIGEST_MISMATCH");
  return { bytes, data: JSON.parse(bytes) };
}

const REPAIR_MODE = "approved-source-prompt-repair";

/** The live service verifies the historical originals; this client binds its descriptor to the exact handoff. */
function verifyApprovedSourceHandoff({ root, production, authority, output, shotlist, source, stage }) {
  const repair = production.approvedSourceRepair;
  if (repair === undefined) {
    requireMatch(source.kind === "system-preproduction" && authority.approvedSourceRepair === undefined
      && output.mode !== REPAIR_MODE && source.adoption === undefined && shotlist.retainedApprovedSource === undefined,
    "SYSTEM_SHOTLIST_REQUIRED");
    return {};
  }
  requireMatch(object(repair) && repair.mode === REPAIR_MODE && HASH.test(repair.planDigest ?? "")
    && HASH.test(repair.adoptionSha256 ?? "") && source.kind === REPAIR_MODE && output.mode === REPAIR_MODE
    && authority.pipelineKind === "marketing" && isDeepStrictEqual(authority.approvedSourceRepair, repair),
  "APPROVED_SOURCE_HANDOFF_UNVERIFIED");
  const reference = { ref: repair.adoptionRef, sha256: repair.adoptionSha256 };
  requireMatch(isDeepStrictEqual(source.adoption, reference) && isDeepStrictEqual(shotlist.retainedApprovedSource, reference),
    "APPROVED_SOURCE_HANDOFF_UNVERIFIED");
  const { data: adoption } = verifiedArchiveFile(root, reference.ref,
    "stages/preproduction/attempt-" + stage.attempt + ".approved-source-adoption.json", reference.sha256);
  const target = Object.fromEntries(["tenantId", "workspaceId", "projectId", "runId", "attempt"].map(key => [key, authority[key]]));
  requireMatch(adoption?.schemaVersion === "workloom.approved-source-adoption/v1" && adoption.mode === REPAIR_MODE
    && adoption.planDigest === repair.planDigest && isDeepStrictEqual(adoption.target, target),
  "APPROVED_SOURCE_HANDOFF_UNVERIFIED");
  const identities = [adoption.source, adoption.currentDraftSource, adoption.rootApprovalSource];
  for (const identity of identities) {
    const scope = identity?.scope;
    requireMatch(object(identity) && object(scope) && Object.keys(scope).length === 5
      && scope.tenantId === target.tenantId && scope.workspaceId === target.workspaceId && scope.projectId === target.projectId
      && safeId(scope.runId) && scope.runId !== target.runId && Number.isSafeInteger(scope.attempt)
      && scope.attempt > 0 && scope.attempt < target.attempt && safeId(identity.stageRunId)
      && identity.inputRef === "stages/preproduction/attempt-" + scope.attempt + ".input.json"
      && identity.outputRef === "stages/preproduction/attempt-" + scope.attempt + ".output.json"
      && HASH.test(identity.inputSha256 ?? "") && HASH.test(identity.outputSha256 ?? ""),
    "APPROVED_SOURCE_HANDOFF_UNVERIFIED");
  }
  requireMatch(adoption.source.scope.attempt === target.attempt - 1
    && adoption.currentDraftSource.scope.attempt <= adoption.source.scope.attempt
    && adoption.rootApprovalSource.scope.attempt <= adoption.currentDraftSource.scope.attempt,
  "APPROVED_SOURCE_HANDOFF_UNVERIFIED");
  // Include the adopted bytes in admission's source refresh comparison and the durable Film journal.
  return { approvedSourceRepair: { ...repair } };
}

export function verifyStudioHandoff({ archive, production, studio, studioRoot, requestedDuration, archiveReceipt, serviceOnly = false }) {
  requireMatch(archive?.archiveExists === true && archive.projectId === studio.projectId
    && !archive.pendingApprovalId && production?.projectId === studio.projectId && safeId(production.sourceStageRunId)
    && Array.isArray(archive.stages), "CURRENT_PREPRODUCTION_NOT_VERIFIED");
  const root = realpathSync(archive.archiveRoot);
  requireMatch(inside(join(realpathSync(studioRoot), "archive"), root)
    && root.split(sep).at(-1) === studio.projectId, "ARCHIVE_OUT_OF_JOB_SCOPE");
  const current = archive.stages.filter((row) => row.stageId === "preproduction").sort((a, b) => b.attempt - a.attempt);
  const stage = current[0];
  requireMatch(stage?.status === "done" && stage.runId === studio.runId && Number.isSafeInteger(stage.attempt)
    && stage.attempt > 0 && stage.attempt !== current[1]?.attempt && stage.attempt === production.sourceAttempt
    && stage.attempt === archiveReceipt.attempt && stage.outputRef === archiveReceipt.outputRef
    && stage.outputSha256 === archiveReceipt.outputSha256, "STALE_OR_UNAPPROVED_PREPRODUCTION");
  const stem = "stages/preproduction/attempt-" + stage.attempt;
  const { data: output } = verifiedArchiveFile(root, stage.outputRef, stem + ".output.json", stage.outputSha256);
  const authority = output?.productionEvidence;
  requireMatch(output?.success === true && output.degraded !== true && output.promptsSha256 === production.promptsSha256
    && HASH.test(production.promptsSha256 ?? "") && authority?.schemaVersion === "workloom.preproduction-authority/v1"
    && authority.issuer === "workloom.studio-worker" && authority.projectId === studio.projectId
    && authority.runId === studio.runId && authority.attempt === stage.attempt && authority.pipelineKind === studio.pipeline
    && safeId(authority.workspaceId) && root === join(studioRoot, "archive", authority.workspaceId, studio.projectId),
  "PREPRODUCTION_PROOF_MISMATCH");
  const { data: shotlist, bytes } = verifiedArchiveFile(root, output.cliShotlistRef, stem + ".shotlist.json", output.cliShotlistSha256);
  const source = shotlist?.source;
  requireMatch(shotlist?.schemaVersion === "workloom.preproduction-cli-handoff/v1"
    && shotlist.projectId === studio.projectId && object(source) && source.issuer === authority.issuer
    && source.projectId === studio.projectId && source.runId === studio.runId && source.attempt === stage.attempt
    && source.workspaceId === authority.workspaceId && source.tenantId === authority.tenantId
    && Array.isArray(shotlist.shots) && shotlist.shots.length > 0
    && Array.isArray(production.shots) && shotlist.shots.length === production.shots.length, "SYSTEM_SHOTLIST_REQUIRED");
  const adoptedSource = verifyApprovedSourceHandoff({ root, production, authority, output, shotlist, source, stage });
  let total = 0;
  for (let i = 0; i < shotlist.shots.length; i++) {
    const shot = shotlist.shots[i];
    const currentShot = production.shots[i];
    const prompt = shot.prompt;
    requireMatch((shot.shotId ?? shot.shot_id) === currentShot.shotId && typeof prompt === "string"
      && prompt === currentShot.prompt && hash(prompt) === currentShot.promptSha256
      && typeof shot.duration === "number" && shot.duration === currentShot.durationSec && shot.duration > 0,
    "SHOTLIST_NOT_CURRENT");
    total += shot.duration;
  }
  requireMatch(requestedDuration === undefined || Math.abs(total - requestedDuration) <= 1, "SYSTEM_DURATION_MISMATCH");
  const metadata = shotlist.metadata;
  requireMatch(object(metadata) && typeof metadata.platform === "string" && metadata.platform.trim(), "SYSTEM_PLATFORM_MISSING");
  // Old start/repair receipts may lack a model. Inspect the digest-bound Studio handoff on both reads.
  if (!serviceOnly) requireMatch(!requiresHappyWanService(studio) && !requiresHappyWanService(shotlist), HAPPY_WAN_REQUIRED);
  else {
    const contract = normalizePrdProductionProfile({ brief: metadata.brief });
    const tolerance = (contract.durationToleranceFrames ?? 0) / (contract.frameRate ?? 30);
    requireMatch(Number.isFinite(requestedDuration) && Math.abs(total - requestedDuration) <= tolerance + 1e-9,
      "SYSTEM_DURATION_MISMATCH");
  }
  const casting = metadata.builtinCharacterSelection;
  requireMatch(casting?.schemaVersion === "workloom.video-character-selection/v1"
    && ["none", "builtin", "custom", "mixed"].includes(casting.mode) && Array.isArray(casting.characters)
    && Array.isArray(shotlist.characters) && casting.characters.length === shotlist.characters.length
    && casting.characters.every((character, index) => safeId(character.id) && character.id === shotlist.characters[index]?.id),
  "SYSTEM_CAST_SOURCE_INVALID");
  const controls = assertControlHandoff(shotlist);
  const hasDialogue = shotlist.shots.some(shot => Array.isArray(shot.dialogue)
    && shot.dialogue.some(line => String(line?.text ?? "").trim()));
  return { bytes, hasDialogue, ...(controls ? { controlled: true } : {}), shotDurations: shotlist.shots.map((shot) => shot.duration), platform: metadata.platform, aspect: shotlist.aspect ?? metadata.platformSelection?.aspectRatio,
    brief: metadata.brief ?? {}, usePortraitRefs: casting.mode === "builtin" || casting.mode === "mixed", source: { runId: studio.runId, attempt: stage.attempt, stageRunId: production.sourceStageRunId,
      outputSha256: stage.outputSha256, promptsSha256: production.promptsSha256, shotlistSha256: output.cliShotlistSha256, durationSeconds: total, ...adoptedSource } };
}

// Only a signed service receipt may select post-only mode. Unreceipted
// imports cannot enter this workflow. Cover recovery uses the same sources.
const LOCAL_STAGES = new Set(["voice", "compose", "color", "subtitle", "bgm", "cover", "mux", "master"]);
function filmOptions(handoff, { local }) {
  const profile = normalizePrdProductionProfile({ brief: handoff.brief });
  const aspect = profile.aspectRatio ?? handoff.aspect;
  requireMatch(["16:9", "9:16", "1:1", "4:3"].includes(aspect) && (safeId(handoff.platform) || ["通用", "抖音", "视频号", "B站", "小红书"].includes(handoff.platform)), "SYSTEM_DELIVERY_PROFILE_INVALID");
  const resolution = profile.resolution === "4K" ? "2160p" : profile.resolution ?? "1080p";
  const subtitleMode = profile.subtitleMode === "burned" ? "burn" : profile.subtitleMode ?? "burn";
  requireMatch(!(profile.titleCard === true && (subtitleMode === "none" || subtitleMode === "sidecar" || profile.openWithCover === true))
    && !(profile.coverDelivery === "none" && profile.openWithCover !== false)
    && !(profile.coverIntroSeconds === 0 && profile.openWithCover === true)
    && !(profile.coverIntroSeconds > 0 && profile.openWithCover === false), "SYSTEM_DELIVERY_PROFILE_UNSUPPORTED");
  const musicDisabled = noMusic(handoff.brief.requirements);
  const stages = AI_PRODUCTION_DEFAULT_STAGES.filter((stage) =>
    (!local || LOCAL_STAGES.has(stage))
    && (stage !== "bgm" || !musicDisabled)
    && (stage !== "subtitle" || subtitleMode !== "none")
    // The complete ASS can consist only of the persistent title. In that
    // case there is no dialogue SRT to attach as a separate soft track.
    && (stage !== "mux" || (["both", "sidecar"].includes(subtitleMode)
      && (!profile.persistentSubtitleText || handoff.hasDialogue)))
    && (stage !== "cover" || profile.coverDelivery !== "none" || profile.openWithCover === true));
  const persistent = profile.persistentSubtitleText;
  requireMatch(!persistent?.startsWith("--"), "SYSTEM_DELIVERY_PROFILE_INVALID");
  const withBgm = stages.includes("bgm");
  return {
    profile, resolution, aspect, withBgm, frameRate: profile.frameRate ?? 30, durationToleranceFrames: profile.durationToleranceFrames ?? null,
    options: ["--stages", stages.join(","), "--aspect", aspect, "--resolution", resolution,
      ...(handoff.controlled ? ["--xfade", "0", "--review-cuts"] : []),
      ...(profile.frameRate ? ["--fps", String(profile.frameRate)] : []),
      ...(subtitleMode !== "none" ? ["--subtitle-mode", subtitleMode] : []),
      ...(persistent ? ["--subtitle-persistent-text", persistent] : []),
      ...(musicDisabled ? ["--no-bgm"] : []),
      ...(withBgm ? ["--bgm", "agent"] : []),
      ...(profile.titleCard === false ? ["--no-title-card"] : []),
      ...(profile.openWithCover === false ? ["--no-open-with-cover"] : []),
      ...(profile.coverIntroSeconds === undefined ? [] : ["--cover-intro-seconds", String(profile.coverIntroSeconds)]),
      ...(profile.nativeAudio === undefined ? [] : ["--native-audio", profile.nativeAudio ? "1" : "0"])],
  };
}

function coverInput(job, file, maxBytes) {
  try {
    requireMatch(typeof file === "string" && isAbsolute(file) && resolve(file) === file && dirname(file) === job
      && realpathSync(file) === file, "FILM_COVER_INPUT_INVALID");
    return readRegular(file, maxBytes);
  } catch { throw new FilmContinuationError("FILM_COVER_INPUT_INVALID"); }
}

/** The designer supplies files beside the private receipt. Freeze the exact
 * bytes so a later edit to the working copy cannot change the Film input. */
function prepareCover(job, profile, planFile, layerFile) {
  if (planFile === undefined && layerFile === undefined) return [];
  requireMatch(profile.coverDelivery !== "none" && planFile !== undefined, "FILM_COVER_INPUT_CONFLICT");
  const bytes = coverInput(job, planFile, MAX_BYTES);
  let plan;
  try { plan = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new FilmContinuationError("FILM_COVER_PLAN_INVALID"); }
  requireMatch(object(plan) && typeof plan.headline === "string" && plan.headline.trim()
    && object(plan.background) && safeId(plan.background.shotId), "FILM_COVER_PLAN_INVALID");
  try {
    validateCoverCopyDeck({ variants: { master: {
      chosen: plan.headline, candidates: plan.copyCandidates, copySelfCheck: plan.copySelfCheck,
    } } }, ["master"]);
    requireMatch(new Set(plan.copyCandidates.map(row => row.text.trim().replace(/\s+/gu, ""))).size >= 5,
      "FILM_COVER_PLAN_INVALID");
  } catch { throw new FilmContinuationError("FILM_COVER_PLAN_INVALID"); }
  const expected = plan.titleLayerSha256;
  const layer = layerFile === undefined ? null : coverInput(job, layerFile, 64 * 1024 * 1024);
  requireMatch(layer ? profile.openWithCover !== false && HASH.test(expected ?? "") && hash(layer) === expected
    && layer.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) : expected === undefined,
  "FILM_COVER_TITLE_LAYER_INVALID");
  const snapshot = join(job, "film-cover-plan-" + hash(bytes) + ".json");
  prepareFile(snapshot, bytes);
  if (!layer) return ["--cover-plan", snapshot];
  const image = join(job, "film-cover-title-" + expected + ".png");
  prepareFile(image, layer);
  // Film's default landmark layout requires a portrait inset. An overlay
  // uses the opening shot itself and forbids that additional layer.
  return ["--cover-plan", snapshot, "--cover-title-layer", image, "--cover-hero", "subject"];
}

function child({ command, args, root, env, logFile, input }) {
  return new Promise((done, reject) => {
    const log = logFile ? openSync(logFile, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600) : "ignore";
    let proc;
    try {
      proc = spawn(process.execPath, [...command, ...args], { cwd: root, env,
        stdio: [input ? "pipe" : "ignore", input ? "pipe" : log, log],
        ...(input ? { timeout: 300_000 } : {}) });
    } finally { if (typeof log === "number") closeSync(log); }
    const stdout = [];
    let size = 0;
    proc.once("error", reject);
    if (input) {
      proc.stdin.on("error", reject);
      proc.stdout.on("data", (chunk) => {
        size += chunk.length;
        if (size <= MAX_BYTES) stdout.push(chunk);
        else proc.kill();
      });
      proc.stdin.end(JSON.stringify(input));
    }
    proc.once("close", (code, signal) => done({ code, signal, stdout: Buffer.concat(stdout).toString("utf8") }));
  });
}

function nativeFilm({ args, root, env, logFile }) {
  return child({ command: ["--import", "tsx", "scripts/tools/full-chain-film.mts"], args, root, env, logFile });
}

async function nativeQuality({ root, env, projectId, outDir }) {
  const proc = await child({ command: ["scripts/workloom-agent.mjs"], root, env,
    args: ["invoke", "growth.video.post.quality", "--input-file", "-"], input: { projectId, outDir, kind: "generation" } });
  requireMatch(proc.code === 0, "DELIVERY_INSPECTION_FAILED");
  return JSON.parse(proc.stdout).result;
}

function paths(receiptPath, resolution) {
  const job = realpathSync(dirname(receiptPath));
  const work = join(job, "film-work");
  const delivery = join(job, "delivery");
  return { job, work, delivery, logFile: join(job, "film.log"), journal: join(job, "film-continuation.json"),
    outDir: resolution === "2160p" ? "delivery/uhd" : "delivery" };
}

function childEnv(env, job, includeBgmLibrary = false) {
  return { ...filmRuntimeEnv(env, { includeBgmLibrary }), WORKLOOM_VIDEO_ARTIFACT_ROOT: job };
}

function currentManifest(job, journal, file, digest) {
  const out = join(job, journal.outDir);
  const pointer = join(out, "current.json");
  const name = journal.projectId + "-delivery-manifest.json";
  if (!existsSync(pointer)) return file === join(out, name);
  const current = JSON.parse(readRegular(pointer, 65_536));
  return current?.schemaVersion === "workloom.uhd-release/v1" && safeId(current.releaseId)
    && current.releaseDir === join(out, "releases", current.releaseId)
    && file === join(current.releaseDir, name) && current.manifest === file && current.manifestSha256 === digest;
}

function frozenProfile(job, journal) {
  const bytes = readRegular(join(job, "system-shotlist.json"));
  requireMatch(hash(bytes) === journal.shotlistSha256, "DELIVERY_SOURCE_CHANGED");
  const sheet = JSON.parse(bytes);
  requireMatch(sheet?.schemaVersion === "workloom.preproduction-cli-handoff/v1" && sheet.projectId === journal.projectId
    && sheet.source?.projectId === journal.projectId && sheet.source.runId === journal.runId
    && sheet.source.attempt === journal.attempt && object(sheet.metadata?.brief), "DELIVERY_SOURCE_CHANGED");
  // Neither a mutable Film manifest nor a free-form agent plan can waive the original cover requirement.
  const profile = normalizePrdProductionProfile({ brief: sheet.metadata.brief });
  requireMatch(profile.targetDuration === journal.targetDuration && (profile.frameRate ?? 30) === journal.frameRate
    && (profile.durationToleranceFrames ?? null) === journal.durationToleranceFrames, "DELIVERY_SOURCE_CHANGED");
  return { profile, sheet };
}

async function inspect(journal, { root, env, logFile, job, delivery, quality, serviceProof }) {
  const report = await quality({ root, env, logFile, projectId: journal.projectId, outDir: journal.outDir });
  requireMatch(report?.inspectionKind === "generation" && report.technicalQuality === "passed" && report.projectId === journal.projectId
    && HASH.test(report.manifestSha256 ?? "") && typeof report.manifestPath === "string", "DELIVERY_EVIDENCE_UNVERIFIED");
  const file = resolve(job, report.manifestPath);
  requireMatch(inside(delivery, file) && realpathSync(file) === file && relative(job, file) === report.manifestPath
    && currentManifest(job, journal, file, report.manifestSha256), "DELIVERY_PATH_OUT_OF_SCOPE");
  const bytes = readRegular(file);
  const manifest = JSON.parse(bytes);
  requireMatch(hash(bytes) === report.manifestSha256 && manifest?.projectId === journal.projectId
    && manifest.sourceShotlistSha256 === journal.shotlistSha256, "DELIVERY_SOURCE_CHANGED");
  requireMatch(manifest.schemaVersion === "workloom.generation-delivery/v1", "DELIVERY_EVIDENCE_UNVERIFIED");
  if (serviceProof || journal.serviceReceiptSha256 || manifest.assembly?.serviceReceiptSha256) {
    const bytes = readRegular(join(job, "system-shotlist.json"));
    const file = join(job, "service-sources.json");
    requireMatch(serviceProof?.publicKey && readRegular(file).equals(serviceProof.bytes)
      && journal.serviceReceiptSha256 === hash(serviceProof.bytes)
      && manifest.assembly?.serviceReceiptSha256 === journal.serviceReceiptSha256
      && manifest.assembly.mode === "post-only" && manifest.assembly.shotReceiptsMissing?.length === 0,
    "DELIVERY_SERVICE_RECEIPT_CHANGED");
    const { shots } = verifyServiceSources({ path: file, postOnly: true, publicKey: serviceProof.publicKey,
      projectId: journal.projectId, shotlist: JSON.parse(bytes), shotlistSha256: hash(bytes),
      clipDir: join(job, "film-work", "clips", journal.projectId) });
    const pinned = manifest.generationQuality?.sources;
    requireMatch(Array.isArray(pinned) && pinned.length === shots.size
      && [...shots].every(([id, clip], index) => pinned[index]?.id === id && pinned[index].sha256 === clip.sha256),
    "DELIVERY_SERVICE_SOURCES_CHANGED");
  }
  const { profile, sheet } = frozenProfile(job, journal);
  const duration = report.report?.assets?.find((asset) => asset.id === "master")?.probe?.videoDuration;
  const tolerance = journal.durationToleranceFrames === null ? 1 : (journal.durationToleranceFrames + 0.01) / journal.frameRate;
  const mode = manifest.coverProof?.mode;
  if (mode === "draft" && manifest.coverProof.schemaVersion === "workloom.film-cover/v1"
      && manifest.publish?.completeVideo === false && Array.isArray(manifest.publish.recommended)
      && manifest.publish.recommended.length === 0 && Number.isFinite(duration) && duration > 0) {
    const error = new FilmContinuationError("DELIVERY_COVER_DRAFT");
    error.draftManifestSha256 = report.manifestSha256;
    throw error;
  }
  const added = mode === "prepend" ? manifest.coverProof.introSeconds : 0;
  requireMatch(Number.isFinite(duration) && Number.isFinite(added)
    && Math.abs(duration - journal.targetDuration - added) <= tolerance, "DELIVERY_DURATION_OUT_OF_CONTRACT");
  try { assertFilmCoverProof({ manifest, profile, root: dirname(file) }); }
  catch { throw new FilmContinuationError("DELIVERY_COVER_UNVERIFIED"); }
  requireMatch(report.complete === true && manifest.publish?.completeVideo === true, "DELIVERY_EVIDENCE_UNVERIFIED");
  let controlReview;
  if (sheet.metadata.shotControlPlan !== undefined) {
    // This is a technical readback only. No caller-supplied notes can change
    // the immutable delivery, release approval or service receipt.
    try {
      const checked = inspectControlMedia({ root: dirname(file), sheet, shotlistSha256: journal.shotlistSha256,
        manifest, ffprobe: env.WL_FFPROBE || env.FFPROBE_PATH || "ffprobe" });
      controlReview = { planSha256: checked.planSha256, groups: checked.groups, nextAction: checked.nextAction,
        automaticApproval: false };
    } catch (error) {
      throw new FilmContinuationError(/^CONTROL_[A-Z_]+$/u.test(error.message) ? error.message : "CONTROL_MEDIA_UNVERIFIED");
    }
  }
  return { ...(controlReview ? { controlReview } : {}), manifestPath: relative(job, file), manifestSha256: report.manifestSha256, technicalQuality: "passed",
    durationSeconds: duration, coverMode: mode, coverVerified: true };
}

export async function readFilmContinuation({ receipt, receiptPath, root, env = process.env, quality = nativeQuality, serviceProof }) {
  const run = paths(receiptPath);
  if (!existsSync(run.journal)) return null;
  const journal = JSON.parse(readRegular(run.journal, 65_536));
  requireMatch(journal?.schemaVersion === SCHEMA && journal.projectId === receipt.projectId && journal.runId === receipt.runId
    && journal.requestSha256 === receipt.requestSha256 && HASH.test(journal.shotlistSha256 ?? "")
    && /^[a-f0-9]{40}$/u.test(journal.sourceCommit ?? "")
    && ["delivery", "delivery/uhd"].includes(journal.outDir) && journal.targetDuration === receipt.durationSeconds
    && Number.isFinite(journal.targetDuration) && [24, 25, 30, 60].includes(journal.frameRate)
    && [null, 0, 1].includes(journal.durationToleranceFrames), "FILM_RECEIPT_MISMATCH");
  try {
    const stopped = join(run.job, "film-process-result.json");
    requireMatch(existsSync(stopped) && JSON.parse(readRegular(stopped, 4096)).exitCode === 0, "FILM_PROCESS_UNVERIFIED");
    const delivery = await inspect(journal, { ...run, root, env: childEnv(env, run.job), quality, serviceProof });
    return { ...journal, state: "finished", delivered: true, delivery };
  } catch (error) {
    const stopped = join(run.job, "film-process-result.json");
    const worker = existsSync(stopped) ? JSON.parse(readRegular(stopped, 4096)) : null;
    return { ...journal, state: !worker ? "film_dispatch_unknown" : worker.exitCode === 0 ? "delivery_unverified" : "film_interrupted",
      delivered: false, delivery: null,
      ...(error instanceof FilmContinuationError && error.code === "DELIVERY_COVER_DRAFT"
        ? { draftManifestSha256: error.draftManifestSha256 } : {}),
      errorCode: error instanceof FilmContinuationError ? error.code : "DELIVERY_INSPECTION_FAILED" };
  }
}

export async function continueNativeFilm({ receipt, receiptPath, archiveReceipt, archive, production, service,
  sourceCommit, root, refreshSource, coverPlan, coverTitleLayer, resumeCover = false, serviceProof, designDirectory,
  env = process.env, admission = admitFilmBudget, film = nativeFilm, quality = nativeQuality }) {
  const prior = await readFilmContinuation({ receipt, receiptPath, root, env, quality, serviceProof });
  if (prior && !(prior.state === "delivery_unverified" && prior.errorCode === "DELIVERY_COVER_DRAFT" && coverPlan)) return prior;
  requireMatch(!resumeCover || prior, "FILM_COVER_DRAFT_REQUIRED");
  const job = realpathSync(dirname(receiptPath));
  const sourceRoot = realpathSync(root);
  requireMatch(job !== sourceRoot && !inside(sourceRoot, job), "FILM_PRIVATE_JOB_OUTSIDE_CHECKOUT_REQUIRED");
  const configuredStudio = env.WORKLOOM_EDIT_STUDIO_ROOT;
  const studioRoot = configuredStudio === undefined ? join(job, "studio") : typeof configuredStudio === "string" ? resolve(configuredStudio) : "";
  if (configuredStudio !== undefined) {
    try {
      const info = lstatSync(studioRoot);
      requireMatch(typeof configuredStudio === "string" && isAbsolute(configuredStudio) && configuredStudio === studioRoot
        && realpathSync(studioRoot) === studioRoot && info.isDirectory() && !info.isSymbolicLink()
        && (info.mode & 0o777) === 0o700 && info.uid === process.getuid?.()
        && studioRoot !== sourceRoot && !inside(sourceRoot, studioRoot), "EDIT_STUDIO_ROOT_INVALID");
    } catch (error) {
      if (error instanceof FilmContinuationError) throw error;
      throw new FilmContinuationError("EDIT_STUDIO_ROOT_INVALID");
    }
  }
  requireMatch(service?.sourceCommit === sourceCommit && /^[a-f0-9]{40}$/u.test(sourceCommit ?? "")
    && service.videoStudio?.deferRender === true && service.videoStudio.workDirSha256 === hash(studioRoot)
    && realpathSync(studioRoot) === studioRoot && lstatSync(studioRoot).isDirectory(), "EDIT_STUDIO_HANDOFF_CONFIGURATION_MISMATCH");
  const handoff = verifyStudioHandoff({ archive, production, studio: receipt, studioRoot,
    requestedDuration: receipt.durationSeconds, archiveReceipt, serviceOnly: Boolean(serviceProof) });
  requireMatch(Number.isFinite(receipt.durationSeconds) && receipt.durationSeconds >= 5 && receipt.durationSeconds <= 180
    && Number(handoff.brief.duration) === receipt.durationSeconds, "STUDIO_DURATION_CONTRACT_MISMATCH");
  const { options, profile, resolution, aspect, withBgm, frameRate, durationToleranceFrames } = filmOptions(handoff, {
    local: Boolean(prior || serviceProof),
  });
  const run = paths(receiptPath, resolution);
  const lock = join(run.job, ".film-continuation.lock");
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch (error) { if (error.code === "EEXIST") throw new FilmContinuationError("FILM_ALREADY_RUNNING"); throw error; }
  try {
    if (prior) {
      requireMatch(prior.sourceCommit === sourceCommit && prior.outDir === run.outDir
        && Object.entries(handoff.source).every(([key, value]) => isDeepStrictEqual(prior[key], value))
        && realpathSync(run.work) === run.work && realpathSync(run.delivery) === run.delivery, "FILM_COVER_SOURCE_CHANGED");
      const current = await readFilmContinuation({ receipt, receiptPath, root, env, quality, serviceProof });
      requireMatch(isDeepStrictEqual(current, prior), "FILM_COVER_DRAFT_CHANGED");
    } else requireMatch(!existsSync(run.journal) && !existsSync(run.work) && !existsSync(run.delivery), "FILM_JOB_ALREADY_USED");
    const design = prepareCover(serviceProof && designDirectory ? designDirectory : job, profile, coverPlan, coverTitleLayer);
    const budget = prior || serviceProof ? null : await admission({ env, shotDurations: handoff.shotDurations, aspect, resolution });
    if (refreshSource) {
      const current = await refreshSource();
      const fresh = verifyStudioHandoff({ ...current, studio: receipt, studioRoot,
        requestedDuration: receipt.durationSeconds, archiveReceipt, serviceOnly: Boolean(serviceProof) });
      requireMatch(JSON.stringify(fresh.source) === JSON.stringify(handoff.source), "STUDIO_SOURCE_CHANGED_BEFORE_FILM");
      if (serviceProof) requireMatch(current.serviceProof?.bytes.equals(serviceProof.bytes)
        && current.serviceProof.publicKey === serviceProof.publicKey, "SERVICE_SOURCE_CHANGED_BEFORE_FILM");
    }
    const signed = join(run.job, "service-sources.json");
    if (serviceProof) {
      const payload = JSON.parse(serviceProof.bytes)?.payload;
      requireMatch(typeof serviceProof.publicKey === "string" && serviceProof.publicKey === service.videoStudio.renderSigning?.publicKey
        && payload?.stageRunId === handoff.source.stageRunId && payload?.outputSha256 === handoff.source.outputSha256
        && payload?.promptsSha256 === handoff.source.promptsSha256, "SERVICE_SOURCE_MISMATCH");
      if (!prior) {
        const media = realpathSync(env.WORKLOOM_MEDIA_DIR || join(root, "var/media"));
        requireMatch(hash(media) === serviceProof.mediaRootSha256, "SERVICE_MEDIA_ROOT_MISMATCH");
        // Exclusive workspace. Failure before the journal is durable can be
        // retried without adopting a partial copy or touching any source.
        mkdirSync(run.work, { mode: 0o700 });
        try {
          copyServiceSources({ bytes: serviceProof.bytes, mediaRoot: media, publicKey: serviceProof.publicKey,
            projectId: receipt.projectId, shotlist: JSON.parse(handoff.bytes), shotlistSha256: handoff.source.shotlistSha256,
            clipDir: join(run.work, "clips", receipt.projectId) });
          prepareFile(signed, serviceProof.bytes);
        } catch (error) { rmSync(run.work, { recursive: true }); throw error; }
      }
      requireMatch(readRegular(signed).equals(serviceProof.bytes), "SERVICE_SOURCE_MISMATCH");
    }
    const shotlist = join(run.job, "system-shotlist.json");
    const brief = join(run.job, "film-brief.json");
    if (prior) {
      requireMatch(readRegular(shotlist).equals(handoff.bytes) && readRegular(brief).equals(bytesOf(handoff.brief)),
        "FILM_COVER_SOURCE_CHANGED");
    } else {
      prepareFile(shotlist, handoff.bytes);
      prepareFile(brief, bytesOf(handoff.brief));
      const journal = { schemaVersion: SCHEMA, projectId: receipt.projectId, runId: receipt.runId,
        requestSha256: receipt.requestSha256, outDir: run.outDir, sourceCommit,
        targetDuration: receipt.durationSeconds, frameRate, durationToleranceFrames,
        ...(serviceProof ? { serviceReceiptSha256: hash(serviceProof.bytes), budget: { localPostOnly: true, paidCalls: 0 } }
          : { budget: budget.evidence }),
        ...handoff.source, startedAt: new Date().toISOString() };
      freezeFile(run.journal, bytesOf(journal));
    }
    const args = ["--shots", shotlist, "--brief", brief, "--project", receipt.projectId, "--route-kind", receipt.pipeline,
      "--platform", handoff.platform, "--work-dir", run.work, "--out", run.delivery, "--strict-source-cast",
      ...(handoff.usePortraitRefs && !serviceProof ? ["--use-portrait-refs"] : []), ...options, ...design,
      ...(serviceProof ? ["--assembly-mode", "post-only", "--assembly-reason", "服务逐镜完成凭据已核验，只执行本机后期",
        "--service-receipt", signed] : [])];
    // The relay flag prevents Film loading ambient .env files. A cover-only
    // continuation receives neither provider credentials nor a budget relay.
    const environment = serviceProof ? { WORKLOOM_FILM_BUDGET_RELAY: "1", WORKLOOM_RENDER_RECEIPT_PUBLIC_KEY: serviceProof.publicKey }
      : prior ? { WORKLOOM_FILM_BUDGET_RELAY: "1" } : budget.environment;
    const result = await film({ args, root, env: { ...childEnv(env, run.job, withBgm), ...environment }, logFile: run.logFile });
    if (!prior) freezeFile(join(run.job, "film-process-result.json"), bytesOf({ exitCode: result.code, signal: result.signal ?? null }));
    else requireMatch(result.code === 0 && !result.signal, "FILM_COVER_POST_FAILED");
    return readFilmContinuation({ receipt, receiptPath, root, env, quality, serviceProof });
  } finally { rmSync(lock, { recursive: true }); }
}
