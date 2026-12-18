/** Read only local evidence from an already inspected generation package.
 * The ordinary Film signature, budget, quality and cover gates stay in place. */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkSourceClock, assertFilmClock, readFilmClock } from "../../../bundles/ai-video/connectors/post-bridge/film-clock.mjs";
import { resolveControls, shotControlPlanSchema } from "../../../packages/video-studio/src/shot-controls.ts";
import { reviewControlWindows } from "../../../packages/video-studio/src/control-observations.ts";
import { normalizePrdProductionProfile } from "../../../packages/video-studio/src/prd-authority.ts";
import { sha256Json } from "../../../packages/video-studio/src/prompt-contract.ts";

const check = (ok, code) => { if (!ok) throw new Error("CONTROL_" + code); };
const validHash = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

export function checkedControlFile(file, { expected, media = false, maxBytes = 8 * 1024 * 1024 } = {}) {
  const path = resolve(file);
  check(realpathSync(path) === path, "FILE_PATH");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    check(before.isFile() && before.nlink === 1 && before.size > 0 && (media || before.size <= maxBytes), "FILE_INVALID");
    const sha = createHash("sha256");
    let bytes;
    if (media) {
      const chunk = Buffer.allocUnsafe(1024 * 1024);
      let read, total = 0;
      while ((read = readSync(fd, chunk, 0, chunk.length, null))) {
        total += read;
        check(total <= before.size, "FILE_CHANGED");
        sha.update(chunk.subarray(0, read));
      }
      check(total === before.size, "FILE_CHANGED");
    } else {
      bytes = readFileSync(fd);
      check(bytes.length === before.size, "FILE_CHANGED");
      sha.update(bytes);
    }
    const after = statSync(path), sha256 = sha.digest("hex");
    check(realpathSync(path) === path && before.dev === after.dev && before.ino === after.ino
      && before.size === after.size && before.ctimeMs === after.ctimeMs && before.mtimeMs === after.mtimeMs,
    "FILE_CHANGED");
    check(expected === undefined || expected === sha256, "FILE_DIGEST");
    return { sha256, path, ...(!media ? { data: JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)) } : {}) };
  } finally { closeSync(fd); }
}

function localEvidence(root, ref, media = false) {
  check(validHash(ref?.sha256) && typeof ref?.path === "string", "EVIDENCE_MISSING");
  const file = resolve(root, ref.path), rel = relative(root, file);
  check(rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel), "FILE_SCOPE");
  return checkedControlFile(file, { expected: ref.sha256, media });
}

export function assertControlHandoff(sheet) {
  if (sheet?.metadata?.shotControlPlan === undefined) return null;
  const parsed = shotControlPlanSchema.safeParse(sheet.metadata.shotControlPlan);
  check(parsed.success && resolveControls(parsed.data).issues.length === 0, "PLAN_INVALID");
  const plan = parsed.data, profile = normalizePrdProductionProfile({ brief: sheet.metadata.brief });
  check(Array.isArray(sheet.shots) && sheet.shots.length === plan.shots.length, "ORDER_DRIFT");
  for (const [i, shot] of plan.shots.entries()) {
    const card = sheet.shots[i];
    check(card?.shotId === shot.shotId && (card.shot_id === undefined || card.shot_id === shot.shotId)
      && card.duration === shot.duration, "ORDER_DRIFT");
    check(Array.isArray(card.dialogue) && (shot.line === null ? !card.dialogue.length
      : profile.speechPolicy !== "none" && card.dialogue.length === 1 && card.dialogue[0]?.text === shot.line),
    "DIALOGUE_DRIFT");
    for (const event of shot.events ?? []) if (event.protectCut) {
      check(Array.isArray(card.protectedRanges)
        && card.protectedRanges.some(span => span?.inSeconds === event.start && span?.outSeconds === event.end),
      "PROTECTED_RANGE_MISSING");
    }
  }
  return { plan, profile, planSha256: sha256Json(plan) };
}

function verifiedClock(root, reference, ffprobe) {
  const { path } = localEvidence(root, reference, true);
  const clock = readFilmClock(path, ffprobe);
  checkedControlFile(path, { expected: reference.sha256, media: true });
  return clock;
}

// A single-clip resolution conversion is admissible if its sole source is the
// current shot. A different or multi-input edit needs its own time map.
function matchOriginal(source, bound, processors) {
  if (source.sha256 === bound) return true;
  const conversions = processors.filter(p => p.stage === "resolution" && p.parameters?.mode === "enhance"
    && p.outputs?.some(row => row.sha256 === bound));
  return conversions.length === 1 && conversions[0].inputs?.length === 1
    && conversions[0].inputs[0].sha256 === source.sha256;
}

export function inspectControlMedia({ root, sheet, shotlistSha256, manifest, observations, ffprobe = "ffprobe" }) {
  const controlled = assertControlHandoff(sheet);
  check(controlled && validHash(shotlistSha256) && manifest?.projectId === sheet.projectId
    && manifest.sourceShotlistSha256 === shotlistSha256, "SHEET_MISMATCH");
  root = realpathSync(root);
  const { plan, profile, planSha256 } = controlled;
  const quality = manifest.generationQuality, clock = quality?.frameContract, master = quality?.artifacts?.find(row => row.id === "master");
  check(master && master.sha256 === manifest.deliverable?.sha256 && master.fps === clock?.fps
    && (!profile.frameRate || clock.fps === profile.frameRate)
    && plan.shots.length === quality.sources?.length && plan.shots.length === clock.shots?.length
    && Array.isArray(quality.processing), "EVIDENCE_MISSING");
  const docs = quality.processing.filter(proof => ["transitions", "resolution"].includes(proof.stage)).map(proof => {
    const { data } = localEvidence(root, proof);
    check(data?.stage === proof.stage && data.id === proof.id && data.status === "completed"
      && data.sourcePreserved === true && data.execution?.exitCode === 0, "PROCESSOR_INVALID");
    return data;
  });
  const compositions = docs.filter(doc => doc.stage === "transitions");
  check(compositions.length === 1, "COMPOSITION_COUNT");
  const receipt = compositions[0].execution.compositionReceipt, argv = compositions[0].parameters?.request?.argv;
  check(receipt?.shotCount === plan.shots.length && receipt.inputBindings?.length === plan.shots.length
    && receipt.cuts?.length === plan.shots.length - 1 && receipt.retimeFactor === 1
    && isDeepStrictEqual(receipt.frameContract, clock) && Array.isArray(argv)
    && argv.includes("--fade") && argv[argv.indexOf("--fade") + 1] === "0", "COMPOSITION_DRIFT");
  const introFrames = manifest.coverProof?.mode === "prepend" ? manifest.coverProof.coverFrames : 0;
  const final = verifiedClock(root, master, ffprobe);
  assertFilmClock(final, clock.programmeFrames + introFrames, clock.fps);
  const shots = plan.shots.map(({ shotId }, index) => {
    const source = quality.sources[index], span = clock.shots[index], bound = receipt.inputBindings[index];
    check(source?.id === shotId && validHash(bound?.sha256) && matchOriginal(source, bound.sha256, docs),
      "SOURCE_ORDER");
    const raw = verifiedClock(root, source, ffprobe);
    checkSourceClock(raw, span, clock.fps, shotId, { requireAudio: profile.nativeAudio === true });
    if (index) {
      const cut = receipt.cuts[index - 1];
      check(cut?.enteringShot === index + 1 && Math.round(cut.at * clock.fps) === span.startFrame
        && Math.round(cut.duration * clock.fps) === span.overlapFrames, "CUT_DRIFT");
    }
    return { shotId, mediaSha256: source.sha256, hasAudio: raw.audioSeconds !== null,
      sourceSeconds: Math.min(raw.videoSeconds, raw.frames / raw.fps),
      startFrame: span.startFrame, endFrame: span.endFrame, overlapFrames: span.overlapFrames };
  });
  const mediaClock = { fps: clock.fps, finalFrames: final.frames, introFrames, finalSha256: master.sha256, shots };
  const report = reviewControlWindows(plan, mediaClock, observations);
  return { ...report, mediaClock, planSha256, shotlistSha256 };
}
