/** Two local test signals, a temporary signing key and a real post-only run.
 * All input, copies and journals stay under a private temporary directory. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { renderSigningReadiness, signServiceSources } from "../../apps/server/src/video/render-signing.ts";
import { continueNativeFilm } from "./lib/codex-video-film.mjs";
import { assertControlHandoff, checkedControlFile } from "./lib/control-review.mjs";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const root = resolve(import.meta.dirname, "../..");
const bytes = value => Buffer.from(JSON.stringify(value) + "\n");
const brief = { duration: 6, requirements: "全片无配乐", aspectRatio: "16:9", videoModelId: "happywan", platform: "通用",
  productionRequirements: { resolution: "480p", frameRate: 24, subtitleMode: "none", nativeAudio: true,
    speechPolicy: "none", openWithCover: false, coverIntroSeconds: 0, coverDelivery: "none", titleCard: false, durationToleranceFrames: 1 } };
const projectId = "VID-control", runId = "RUN-offline", stageRunId = "SR-offline", attempt = 1;
const scope = { tenantId: "test-tenant", workspaceId: "test-workspace", projectId, runId, attempt };
const shots = ["S10", "S1"].map((shotId, i) => ({ shotId, duration: 3, prompt: "测试信号 " + i,
  dialogue: [], scene: "测试图", action: "颜色渐变", protectedRanges: [{ inSeconds: 2, outSeconds: 3 }] }));
const shotControlPlan = { version: 1, shots: shots.map(({ shotId, duration, scene, action }) => ({
  shotId, duration, scene, action, subject: "测试信号", cast: false, line: null,
  events: [{ id: "end", start: 2, end: 3, action: "保持图像", sound: "持续音", protectCut: true }],
})) };
const sheet = { schemaVersion: "workloom.preproduction-cli-handoff/v1", projectId,
  source: { ...scope, kind: "system-preproduction", issuer: "workloom.studio-worker" },
  aspect: "16:9", resolution: "480p", durationSeconds: 6, characters: [], shots,
  metadata: { platform: "通用", brief, shotControlPlan, builtinCharacterSelection: {
    schemaVersion: "workloom.video-character-selection/v1", mode: "none", characters: [] } } };

test("legacy input stays unchanged, controlled order, line, duration and protected ranges are mandatory", () => {
  assert.equal(assertControlHandoff({ metadata: {} }), null);
  assert.equal(assertControlHandoff(sheet).plan.shots.length, 2);
  for (const edit of [
    v => v.shots.reverse(), v => v.shots[0].duration++, v => v.shots[0].shot_id = "other",
    v => v.shots[0].dialogue.push({ text: "多余的台词" }), v => v.shots[1].protectedRanges = [],
    v => v.metadata.shotControlPlan.shots[0].events[0].end = 4,
  ]) {
    const broken = structuredClone(sheet);
    edit(broken);
    assert.throws(() => assertControlHandoff(broken), /CONTROL_/);
  }
});

test("signed Film keeps the last frame, prevents early acceptance and supports offline review", { timeout: 180_000 }, async t => {
  const job = realpathSync(mkdtempSync(join(tmpdir(), "control-review-")));
  t.after(() => rmSync(job, { recursive: true, force: true }));
  const studioRoot = join(job, "studio"), mediaRoot = join(job, "media");
  const env = { HOME: job, PATH: process.env.PATH, WORKLOOM_MEDIA_DIR: mediaRoot, WORKLOOM_EDIT_STUDIO_ROOT: studioRoot,
    WL_FFMPEG: process.env.WL_FFMPEG || "ffmpeg", WL_FFPROBE: process.env.WL_FFPROBE || "ffprobe" };
  const signingEnv = { WORKLOOM_RENDER_SIGNING_SECRET: randomBytes(32).toString("hex") };
  const signing = renderSigningReadiness(signingEnv);
  assert.ok(signing.ready);
  const archiveRoot = join(studioRoot, "archive", scope.workspaceId, projectId);
  const stem = "stages/preproduction/attempt-1";
  mkdirSync(studioRoot, { mode: 0o700 });
  mkdirSync(join(archiveRoot, "stages/preproduction"), { mode: 0o700, recursive: true });
  const clipDir = join(mediaRoot, "video", scope.workspaceId);
  mkdirSync(clipDir, { mode: 0o700, recursive: true });
  const clips = shots.map(({ shotId, duration, prompt }, i) => {
    const source = join(job, shotId + ".mp4");
    execFileSync(env.WL_FFMPEG, ["-v", "error", "-nostdin", "-n", "-f", "lavfi",
      "-i", "testsrc2=s=854x480:r=24:d=3.04", "-f", "lavfi", "-i", "sine=frequency=" + (440 + i * 220) + ":duration=3.04:sample_rate=48000",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2", source],
    { env, timeout: 30_000 });
    const data = readFileSync(source);
    writeFileSync(join(clipDir, hash(data) + ".mp4"), data);
    return { shotId, durationSec: duration, promptSha256: hash(prompt), sha256: hash(data), bytes: data.length,
      taskId: "Wan-test-" + i, jobId: "RJ-" + i, scriptId: "RS-" + i, assetId: "VA-" + i,
      qualificationId: "PQ-" + i, requestHash: hash("request" + i), payloadHash: hash("body" + i),
      modelId: "happywan", provider: "happywan" };
  });
  const sourceCommit = "c".repeat(40), promptsSha256 = hash(bytes(shots)), shotlistSha256 = hash(bytes(sheet));
  const output = { success: true, promptsSha256, cliShotlistRef: stem + ".shotlist.json", cliShotlistSha256: shotlistSha256,
    productionEvidence: { ...sheet.source, schemaVersion: "workloom.preproduction-authority/v1", pipelineKind: "narrative" } };
  const outputSha256 = hash(bytes(output));
  const stage = { stageId: "preproduction", runId, attempt, outputSha256, outputRef: stem + ".output.json", status: "done" };
  writeFileSync(join(archiveRoot, output.cliShotlistRef), bytes(sheet));
  writeFileSync(join(archiveRoot, stage.outputRef), bytes(output));
  const archive = { archiveExists: true, archiveRoot, projectId, stages: [stage] };
  const production = { projectId, sourceStageRunId: stageRunId, sourceAttempt: attempt, promptsSha256,
    shots: shots.map((card, i) => ({ ...card, promptSha256: clips[i].promptSha256, durationSec: card.duration })) };
  const receipt = { runId, projectId, pipeline: "narrative", videoModelId: "happywan", durationSeconds: 6, requestSha256: hash("job") };
  const signed = signServiceSources(signingEnv, { schemaVersion: "workloom.service-film-sources/v1",
    ...scope, stageRunId, outputSha256, promptsSha256, shotlistSha256, shots: clips });
  const serviceProof = { bytes: bytes(signed), publicKey: signing.publicKey, mediaRootSha256: hash(mediaRoot) };
  const service = { sourceCommit, videoStudio: { deferRender: true, renderSigning: signing, workDirSha256: hash(studioRoot) } };
  const result = await continueNativeFilm({ root, env, receipt, receiptPath: join(job, "studio-start.json"),
    sourceCommit, archive, archiveReceipt: stage, production, service, serviceProof,
    admission: () => assert.fail("No paid admission in a post-only job"),
    refreshSource: async () => ({ archive, production, serviceProof }) });
  assert.equal(result.delivered, true, result.errorCode + " " + readFileSync(join(job, "film.log"), "utf8").slice(-900));
  assert.equal(result.delivery.controlReview.nextAction, "inspect-source");
  assert.equal(result.delivery.controlReview.automaticApproval, false);
  assert.equal(existsSync(join(job, "film-work/video-submissions")), false);
  const manifest = join(job, result.delivery.manifestPath);
  const data = JSON.parse(readFileSync(manifest));
  assert.equal(data.generationQuality.continuity.sheets[0].pairs[0].before, 71);
  const command = (...args) => {
    const run = spawnSync(process.execPath, ["--import", "tsx", "scripts/tools/control-review.mjs",
      "--shotlist", join(job, "system-shotlist.json"), "--manifest", manifest,
      "--service-receipt", join(job, "service-sources.json"), ...args], {
      cwd: root, env: { ...env, WORKLOOM_RENDER_RECEIPT_PUBLIC_KEY: signing.publicKey }, encoding: "utf8", timeout: 45_000,
    });
    assert.ifError(run.error);
    return run;
  };
  const first = command();
  assert.equal(first.status, 0, first.stderr);
  const inspected = JSON.parse(first.stdout);
  assert.deepEqual(inspected.groups.map(group => group.pending), [4, 4]);
  assert.deepEqual(inspected.mediaClock.shots.map(row => row.mediaSha256), clips.map(clip => clip.sha256));
  assert.equal(inspected.mediaClock.finalFrames, 144);
  assert.equal(inspected.windows.at(-1).start, 5);
  assert.equal(inspected.windows.at(-1).end, 6);
  const notes = join(job, "observations.json");
  const observations = inspected.windows.map(({ soundRequired, state, ...window }) =>
    ({ ...window, reviewer: "test", note: "合成测试信号", visual: "pass", audio: soundRequired ? "pass" : "na" }));
  writeFileSync(notes, bytes({ version: 1, observations }));
  const reviewed = command("--observations", notes);
  assert.equal(reviewed.status, 0, reviewed.stderr);
  assert.equal(JSON.parse(reviewed.stdout).nextAction, "independent-review");
  assert.equal(JSON.parse(reviewed.stdout).automaticApproval, false);
  observations.at(-1).audio = "fail";
  writeFileSync(notes, bytes({ version: 1, observations }));
  const failed = command("--observations", notes);
  assert.equal(failed.status, 2, failed.stderr);
  assert.equal(JSON.parse(failed.stdout).nextAction, "review-edit");
  const link = join(job, "notes-link.json");
  symlinkSync(notes, link);
  assert.throws(() => checkedControlFile(link), /CONTROL_FILE_PATH/);
  const pinned = join(dirname(manifest), data.generationQuality.sources[0].path);
  writeFileSync(pinned, "changed snapshot");
  assert.equal(command().status, 1);
  for (const clip of clips) assert.equal(hash(readFileSync(join(clipDir, clip.sha256 + ".mp4"))), clip.sha256);
});
