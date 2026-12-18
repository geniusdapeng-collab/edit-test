import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { parseCoverPlan } from "../../../packages/video-studio/src/cover-design.ts";
import { continueNativeFilm, readFilmContinuation, verifyStudioHandoff } from "./codex-video-film.mjs";
import { filmCoverProof } from "./film-cover-proof.mjs";
import { admitFilmBudget } from "./codex-video-film-admission.mjs";
import { startProviderBudgetGateway } from "./provider-budget-gateway.ts";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const put = (file, value) => writeFileSync(file, JSON.stringify(value));
const repo = fileURLToPath(new URL("../../..", import.meta.url));
const sourceCommit = "c".repeat(40);
const projectId = "VID-native";
const runId = "run-1";
const fileHash = (file) => hash(readFileSync(file));
const profile = { resolution: "1080p", frameRate: 25, subtitleMode: "both", nativeAudio: true,
  openWithCover: false, titleCard: false, durationToleranceFrames: 1,
  sidecarPolicy: "dialogue-and-composite-ass", persistentSubtitleText: "须保持完整的原始持续字幕" };

function writePlan(file, layer) {
  put(file, { headline: "雨后回家", layout: "person-right", background: { shotId: "s1", atSec: layer ? 0 : 0.2, treatment: "scrim" },
    typography: { fontId: "source-han-heavy", headlineSizeRatio: 0.08, sublineSizeRatio: 0.035,
      color: "#FFFFFF", accentColor: "#FF3B30", align: "left" },
    person: { enabled: false, widthRatio: 0.42 }, rationale: "在雨后的路灯下给主角留出画面",
    copyCandidates: ["雨后回家", "小路灯光", "放晴了", "雨停时", "灯下归途"].map(text => ({
      text, hookFormula: "场景", fact: "雨后", reason: "对应第一镜", total: 8,
    })), copySelfCheck: { passed: true, forbiddenExamplesHit: [] },
    ...(layer ? { titleLayerSha256: fileHash(layer) } : {}) });
}

// Unit fixture for the Agent and real cover-proof reader. Media decoding is
// stubbed by the injected quality function, as is the provider dispatch.
function publication(file, sourceShotlistSha256, contract, args, options) {
  const root = dirname(file);
  const option = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const planFile = option("--cover-plan"), title = option("--cover-title-layer");
  const mode = contract?.coverDelivery === "none" ? "none" : !planFile ? "draft"
    : contract?.openWithCover === false ? "standalone" : title ? "overlay" : "prepend";
  const fps = contract?.frameRate ?? 30;
  const frames = Math.round((contract?.coverIntroSeconds ?? 0.6) * fps);
  const introSeconds = mode === "prepend" ? frames / fps : 0;
  const master = { id: "master", path: "film.mp4", fps, sha256: hash("test video " + mode) };
  writeFileSync(join(root, master.path), "test video " + mode);
  const quality = { artifacts: [master], processing: [] };
  const record = (id, execution, inputs, outputs) => {
    const path = id + ".json";
    put(join(root, path), { stage: "cover", id, status: "completed", inputs, outputs, execution: { ...execution, exitCode: 0 } });
    quality.processing.push({ stage: "cover", id, path, sha256: fileHash(join(root, path)) });
  };
  if (planFile) {
    const cover = { id: "cover:master", path: "film.png", sha256: hash("fixture PNG") };
    writeFileSync(join(root, cover.path), "fixture PNG");
    quality.artifacts.push(cover);
    const designSha256 = fileHash(planFile);
    writeFileSync(join(root, "design.json"), readFileSync(planFile));
    const layer = title ? [{ path: "type.png", sha256: fileHash(title) }] : [];
    if (title) writeFileSync(join(root, "type.png"), readFileSync(title));
    record("cover", { designVia: "cover-designer", designSha256, plan: JSON.parse(readFileSync(planFile)),
      coverKb: { applied: true, hints: ["保留顶部留白"], trace: [{ kbId: "PLAT-001", section: "标题安全区" }] } },
    [{ path: "design.json", sha256: designSha256 }, ...layer], [cover]);
    if (mode === "prepend" || mode === "overlay") {
      const intro = { ...master, id: "cover-intro" };
      quality.artifacts.push(intro);
      record("cover-intro", { mode, sourceFrames: fps * 18, outputFrames: fps * 18 + (mode === "prepend" ? frames : 0),
        introSeconds, coverFrames: frames, ...(title ? { titleLayerSha256: fileHash(title) } : {}) }, [cover, ...layer], [intro]);
    }
  }
  const proof = filmCoverProof({ root, quality, profile: contract, shotlistSha256: sourceShotlistSha256 });
  assert.equal(proof.mode, mode, JSON.stringify(proof));
  const recommended = mode === "draft" ? [] : [{ file: master.path, sha256: master.sha256, completeVideo: true }];
  const manifest = { schemaVersion: "workloom.generation-delivery/v1", projectId, sourceShotlistSha256,
    deliverable: { path: join(root, master.path), sha256: master.sha256 }, generationQuality: quality,
    coverProof: proof, publish: { completeVideo: mode !== "draft", recommended } };
  if (options.legacy) delete manifest.coverProof;
  put(file, manifest);
  return options.duration ?? (18 + introSeconds);
}

function fixture(t, options = {}) {
  const job = realpathSync(mkdtempSync(join(tmpdir(), "edit-film-continuation-")));
  t.after(() => rmSync(job, { recursive: true, force: true }));
  const studioRoot = join(job, "studio");
  const archiveRoot = join(studioRoot, "archive", "WS-1", projectId);
  const stageRoot = join(archiveRoot, "stages", "preproduction");
  mkdirSync(stageRoot, { recursive: true });
  const pipeline = options.pipeline ?? "narrative";
  const receipt = { projectId, runId, pipeline, requestSha256: hash("original request"), durationSeconds: 18 };
  const source = { kind: "system-preproduction", issuer: "workloom.studio-worker", projectId, runId, attempt: 2, workspaceId: "WS-1", tenantId: "TN-1" };
  const shots = [
    { shotId: "s1", duration: 9, prompt: "当前运行原件一" },
    { shotId: "s2", duration: 9, prompt: "当前运行原件二" },
  ];
  if (options.dialogue) shots[0].dialogue = [{ speaker: "旁白", text: options.dialogue }];
  const shotlistPath = join(stageRoot, "attempt-2.shotlist.json");
  const contract = options.profile === true ? profile : options.profile;
  put(shotlistPath, { schemaVersion: "workloom.preproduction-cli-handoff/v1", projectId, source, shots, characters: [],
    metadata: { platform: "douyin", platformSelection: { aspectRatio: "9:16" }, builtinCharacterSelection: {
      schemaVersion: "workloom.video-character-selection/v1", mode: "none", characters: [] },
      brief: { duration: 18, ...(contract ? { productionRequirements: contract } : {}) } }, draft: true });
  const promptsSha256 = hash("fixture prompt bytes");
  const outputPath = join(stageRoot, "attempt-2.output.json");
  put(outputPath, { success: true, promptsSha256, cliShotlistRef: relative(archiveRoot, shotlistPath), cliShotlistSha256: fileHash(shotlistPath),
    productionEvidence: { ...source, schemaVersion: "workloom.preproduction-authority/v1", pipelineKind: pipeline } });
  const archiveReceipt = { attempt: 2, outputRef: relative(archiveRoot, outputPath), outputSha256: fileHash(outputPath) };
  const archive = { archiveExists: true, archiveRoot, projectId, stages: [{ ...archiveReceipt, stageId: "preproduction", status: "done", runId }] };
  const production = { projectId, sourceStageRunId: "STAGE-2", sourceAttempt: 2, promptsSha256,
    shots: shots.map(({ shotId, duration, prompt }) => ({ shotId, durationSec: duration, prompt, promptSha256: hash(prompt) })) };
  const service = { sourceCommit, videoStudio: { deferRender: true, workDirSha256: hash(studioRoot) } };
  const receiptPath = join(job, "studio-start.json");
  put(receiptPath, receipt);
  const manifest = join(job, "delivery", projectId + "-delivery-manifest.json");
  const args = [];
  const coverPlan = join(job, "定稿 cover-plan.json");
  const coverTitleLayer = options.layer ? join(job, "cover-title-layer.png") : undefined;
  if (coverTitleLayer) writeFileSync(coverTitleLayer, Buffer.from("89504e470d0a1a0a00000000", "hex"));
  writePlan(coverPlan, coverTitleLayer);
  let videoDuration = 18;
  const input = { receipt, receiptPath, archiveReceipt, archive, production, service, sourceCommit, root: repo,
    ...(!options.defer && contract?.coverDelivery !== "none" ? { coverPlan, coverTitleLayer } : {}),
    env: { WORKLOOM_ACCESS_TOKEN: "fixture-member-secret", GH_TOKEN: "fixture-owner-secret", FILM_WORKER_MODE: "worker",
      VOLCENGINE_ARK_API_KEY: "not-the-budget-token", DEEPSEEK_API_KEY: "not-the-budget-token" },
    admission: async () => ({ evidence: { task: "fixture-budget" },
      environment: { WORKLOOM_FILM_BUDGET_RELAY: "1", VOLCENGINE_ARK_API_KEY: "fixture-loopback-relay" } }),
    film: async ({ args: argv, env }) => {
      args.push(argv);
      assert.equal(env.WORKLOOM_ACCESS_TOKEN, undefined);
      assert.equal(env.GH_TOKEN, undefined);
      assert.equal(env.FILM_WORKER_MODE, undefined);
      assert.equal(env.DEEPSEEK_API_KEY, undefined);
      assert.equal(env.VOLCENGINE_ARK_API_KEY, args.length === 1 ? "fixture-loopback-relay" : undefined);
      assert.equal(env.WORKLOOM_FILM_BUDGET_RELAY, "1");
      assert.equal(env.WORKLOOM_VIDEO_ARTIFACT_ROOT, job);
      assert.equal(fileHash(argv[argv.indexOf("--shots") + 1]), fileHash(shotlistPath));
      assert.equal(JSON.parse(readFileSync(join(job, "film-continuation.json"))).shotlistSha256, fileHash(shotlistPath));
      if (options.loseWorker) throw new Error("worker exited with unknown acknowledgement");
      mkdirSync(dirname(manifest), { recursive: true });
      mkdirSync(join(job, "film-work"), { recursive: true });
      videoDuration = publication(manifest, fileHash(shotlistPath), contract, argv, options);
      return { code: 0, signal: null };
    },
    quality: async ({ projectId: id, outDir }) => {
      assert.equal(id, projectId);
      assert.equal(outDir, "delivery");
      return { complete: options.complete ?? true, inspectionKind: options.kind ?? "generation",
        projectId, technicalQuality: "passed", manifestPath: relative(job, manifest),
        manifestSha256: fileHash(manifest), report: { assets: [{ id: "master", probe: { videoDuration } }] } };
    } };
  return { input, args, manifest, outputPath, shotlistPath, job, coverPlan, coverTitleLayer };
}

test("same-run native narrative continuation binds manifest, duration and canonical default stages", async (t) => {
  const f = fixture(t);
  const done = await continueNativeFilm(f.input);
  assert.equal(done.state, "finished");
  assert.equal(done.delivered, true);
  assert.equal(done.delivery.durationSeconds, 18.6);
  assert.equal(done.delivery.coverMode, "prepend");
  assert.ok(!f.args[0].includes("--cover-hero"));
  assert.equal(done.delivery.coverVerified, true);
  assert.equal(done.shotlistSha256, fileHash(f.shotlistPath));
  assert.equal(f.args.length, 1);
  assert.ok(!f.args[0].some((value) => /(?:^|,)mux(?:,|$)/.test(value)));
  assert.ok(f.args[0].includes("--strict-source-cast"));
  assert.deepEqual(await continueNativeFilm(f.input), done);
  assert.equal(f.args.length, 1);
});

test("marketing continuation honors frozen 25 fps, native audio and both subtitle forms", async (t) => {
  const f = fixture(t, { pipeline: "marketing", profile: true, duration: 18.04, dialogue: "回家了" });
  const done = await continueNativeFilm(f.input);
  assert.equal(done.state, "finished");
  assert.equal(done.delivery.coverMode, "standalone");
  const argv = f.args[0];
  assert.ok(!argv.includes("--cover-hero"));
  for (const [key, value] of [["--route-kind", "marketing"], ["--fps", "25"], ["--native-audio", "1"],
    ["--subtitle-mode", "both"], ["--subtitle-persistent-text", profile.persistentSubtitleText]]) {
    assert.equal(argv[argv.indexOf(key) + 1], value);
  }
  assert.match(argv[argv.indexOf("--stages") + 1], /,mux,master$/);
  assert.ok(argv.includes("--no-open-with-cover"));
  assert.ok(argv.includes("--no-title-card"));
});

test("[CoverAgent] a silent film with persistent text retains the ASS and omits the non-existent dialogue track", async t => {
  const f = fixture(t, { profile: true, dialogue: "  " });
  const done = await continueNativeFilm(f.input);
  assert.equal(done.state, "finished");
  const argv = f.args[0], stages = argv[argv.indexOf("--stages") + 1].split(",");
  assert.ok(stages.includes("subtitle"));
  assert.ok(!stages.includes("mux"));
  assert.equal(argv[argv.indexOf("--subtitle-persistent-text") + 1], profile.persistentSubtitleText);
});

test("[CoverAgent] a legacy clean master without any cover proof is not a delivery", async t => {
  const f = fixture(t, { legacy: true, defer: true });
  const result = await continueNativeFilm(f.input);
  assert.equal(result.delivered, false);
  assert.equal(result.state, "delivery_unverified");
  assert.equal(result.errorCode, "DELIVERY_COVER_UNVERIFIED");
  const original = fileHash(f.manifest);
  assert.deepEqual(await continueNativeFilm({ ...f.input, coverPlan: f.coverPlan }), result);
  assert.equal(fileHash(f.manifest), original);
  assert.equal(f.args.length, 1);
});

test("[CoverAgent] an explicit clean-master exception is honored only from the frozen sheet", async t => {
  const f = fixture(t, { profile: { ...profile, coverDelivery: "none", coverIntroSeconds: 0 } });
  const result = await continueNativeFilm(f.input);
  assert.equal(result.delivered, true);
  assert.equal(result.delivery.coverMode, "none");
  assert.ok(!f.args[0][f.args[0].indexOf("--stages") + 1].split(",").includes("cover"));
  const other = fixture(t, { defer: true });
  await continueNativeFilm(other.input);
  const copied = JSON.parse(readFileSync(f.manifest));
  copied.sourceShotlistSha256 = fileHash(other.shotlistPath);
  copied.coverProof.shotlistSha256 = copied.sourceShotlistSha256;
  copied.deliverable.path = join(dirname(other.manifest), "film.mp4");
  cpSync(join(dirname(f.manifest), "film.mp4"), copied.deliverable.path);
  put(other.manifest, copied);
  assert.equal((await readFilmContinuation(other.input)).errorCode, "DELIVERY_COVER_UNVERIFIED");
  put(join(other.job, "system-shotlist.json"), JSON.parse(readFileSync(f.shotlistPath)));
  assert.equal((await readFilmContinuation(other.input)).errorCode, "DELIVERY_SOURCE_CHANGED");
});

test("[CoverAgent] an overlay selects a native layout that accepts the frozen plan without a portrait inset", async t => {
  const f = fixture(t, { profile: { ...profile, openWithCover: true, coverIntroSeconds: 1.2 }, layer: true });
  await continueNativeFilm(f.input);
  const [argv] = f.args;
  const hero = argv.includes("--cover-hero") ? argv[argv.indexOf("--cover-hero") + 1] : "landmark";
  const plan = readFileSync(argv[argv.indexOf("--cover-plan") + 1], "utf8");
  const { shots, metadata } = JSON.parse(readFileSync(argv[argv.indexOf("--shots") + 1]));
  const parsed = parseCoverPlan(plan, { shots, platform: metadata.platform,
    archetype: hero === "subject" ? "subject-led" : "person-led" });
  assert.equal(hero, "subject");
  assert.equal(parsed.person.enabled, false);
  assert.equal(parsed.background.shotId, shots[0].shotId);
  assert.equal(parsed.background.atSec, 0);
  assert.equal(parsed.titleLayerSha256, fileHash(argv[argv.indexOf("--cover-title-layer") + 1]));
});

test("[CoverAgent] overlay keeps the exact contract duration and freezes the matching title layer", async t => {
  const f = fixture(t, { profile: { ...profile, openWithCover: true, coverIntroSeconds: 1.2 }, layer: true });
  const done = await continueNativeFilm(f.input);
  assert.equal(done.delivery.coverMode, "overlay");
  assert.equal(done.delivery.durationSeconds, 18);
  assert.equal(f.args[0][f.args[0].indexOf("--cover-intro-seconds") + 1], "1.2");
  for (const [name, path] of [["--cover-plan", f.coverPlan], ["--cover-title-layer", f.coverTitleLayer]]) {
    const snapshot = f.args[0][f.args[0].indexOf(name) + 1];
    assert.equal(dirname(snapshot), f.job);
    assert.notEqual(snapshot, path);
    assert.equal(fileHash(snapshot), fileHash(path));
    writeFileSync(path, "an unrelated later edit");
    assert.notEqual(fileHash(snapshot), fileHash(path));
  }
  assert.equal((await readFilmContinuation(f.input)).delivered, true);
  writeFileSync(join(dirname(f.manifest), "cover-intro.json"), "{}");
  assert.equal((await readFilmContinuation(f.input)).errorCode, "DELIVERY_COVER_UNVERIFIED");
});

test("[CoverAgent] a layer larger than the JSON limit survives a stop before admission", async t => {
  const f = fixture(t, { profile: { ...profile, openWithCover: true, coverIntroSeconds: 1.2 }, layer: true });
  writeFileSync(f.coverTitleLayer, Buffer.concat([readFileSync(f.coverTitleLayer), Buffer.alloc(8 * 1024 * 1024)]));
  writePlan(f.coverPlan, f.coverTitleLayer);
  await assert.rejects(continueNativeFilm({ ...f.input, admission: async () => { throw new Error("STOP"); } }), /STOP/);
  assert.equal(f.args.length, 0);
  const done = await continueNativeFilm(f.input);
  assert.equal(f.args.length, 1);
  assert.equal(done.delivery.coverMode, "overlay");
});

test("[CoverAgent] prepend adds only its measured frame duration, with the original frame tolerance", async t => {
  const contract = { ...profile, openWithCover: true, coverIntroSeconds: 1.2 };
  const good = fixture(t, { profile: contract, duration: 19.24 });
  assert.equal((await continueNativeFilm(good.input)).delivered, true);
  const wrong = fixture(t, { profile: contract, duration: 18 });
  assert.equal((await continueNativeFilm(wrong.input)).errorCode, "DELIVERY_DURATION_OUT_OF_CONTRACT");
});

test("[CoverAgent] the same verified draft resumes only local Film stages, preserving dispatch and budget", async t => {
  const options = { defer: true, complete: false, duration: 18.6 };
  const f = fixture(t, options);
  const draft = await continueNativeFilm(f.input);
  assert.equal(draft.state, "delivery_unverified");
  assert.equal(draft.errorCode, "DELIVERY_COVER_DRAFT");
  assert.equal(draft.delivered, false);
  assert.equal(draft.delivery, null);
  assert.equal(draft.draftManifestSha256, fileHash(f.manifest));
  const journal = join(f.job, "film-continuation.json"), original = fileHash(journal);
  const stopped = join(f.job, "film-process-result.json"), exit = fileHash(stopped);
  f.input.admission = async () => { throw new Error("new admission forbidden"); };
  assert.deepEqual(await continueNativeFilm(f.input), draft);
  assert.equal(f.args.length, 1);
  f.input.coverPlan = f.coverPlan;
  options.complete = true;
  const calls = await Promise.allSettled([continueNativeFilm(f.input), continueNativeFilm(f.input)]);
  assert.ok(calls.some(call => call.status === "fulfilled" && call.value.delivered));
  assert.ok(calls.every(call => call.status === "fulfilled" || call.reason.code === "FILM_ALREADY_RUNNING"));
  assert.equal(f.args.length, 2);
  const argv = f.args[1];
  assert.equal(argv[argv.indexOf("--stages") + 1], "voice,compose,color,subtitle,bgm,cover,master");
  assert.ok(!argv.includes("--assembly-mode") && !argv.includes("--narration-unified"));
  for (const option of ["--shots", "--brief", "--work-dir", "--project", "--out"]) {
    assert.equal(argv[argv.indexOf(option) + 1], f.args[0][f.args[0].indexOf(option) + 1]);
  }
  assert.equal(fileHash(journal), original);
  assert.equal(fileHash(stopped), exit);
  assert.equal((await continueNativeFilm(f.input)).delivered, true);
  assert.equal(f.args.length, 2);
});

test("[CoverAgent] a changed draft source or stale approval cannot resume processing", async t => {
  const f = fixture(t, { defer: true });
  await continueNativeFilm(f.input);
  f.input.coverPlan = f.coverPlan;
  writeFileSync(join(f.job, "film-brief.json"), "{}");
  await assert.rejects(continueNativeFilm(f.input), { code: "FILM_COVER_SOURCE_CHANGED" });
  f.input.archive.pendingApprovalId = "APP-current";
  await assert.rejects(continueNativeFilm(f.input), { code: "CURRENT_PREPRODUCTION_NOT_VERIFIED" });
  assert.equal(f.args.length, 1);
});

for (const [name, alter] of [
  ["the post-only inspection kind", f => { f.options.kind = "post"; }],
  ["an overwritten image", f => writeFileSync(join(dirname(f.manifest), "film.png"), "unrelated")],
  ["an overwritten video", f => writeFileSync(join(dirname(f.manifest), "film.mp4"), "unrelated")],
  ["a missing recommended master", f => {
    const doc = JSON.parse(readFileSync(f.manifest)); doc.publish.recommended = []; put(f.manifest, doc);
  }],
  ["a stale release pointer", f => put(join(dirname(f.manifest), "current.json"), {
    schemaVersion: "workloom.uhd-release/v1", releaseId: "old", releaseDir: join(f.job, "delivery/releases/old"),
    manifest: f.manifest, manifestSha256: fileHash(f.manifest),
  })],
  ["a missing worker acknowledgement", f => rmSync(join(f.job, "film-process-result.json"))],
]) test("[CoverAgent] refuse " + name + " without dispatching another Film worker", async t => {
  const options = {}, f = fixture(t, options);
  assert.equal((await continueNativeFilm(f.input)).delivered, true);
  alter({ ...f, options });
  assert.equal((await continueNativeFilm(f.input)).delivered, false);
  assert.equal(f.args.length, 1);
});

for (const [name, alter, code] of [
  ["relative path", f => { f.input.coverPlan = "plan.json"; }, "FILM_COVER_INPUT_INVALID"],
  ["nested archive path", f => { f.input.coverPlan = f.shotlistPath; }, "FILM_COVER_INPUT_INVALID"],
  ["symlink", f => { f.input.coverPlan = join(f.job, "linked.json"); symlinkSync(f.coverPlan, f.input.coverPlan); }, "FILM_COVER_INPUT_INVALID"],
  ["invalid JSON", f => writeFileSync(f.coverPlan, "{"), "FILM_COVER_PLAN_INVALID"],
  ["an unreviewed title", f => {
    const plan = JSON.parse(readFileSync(f.coverPlan)); plan.copyCandidates = []; put(f.coverPlan, plan);
  }, "FILM_COVER_PLAN_INVALID"],
  ["a missing layer", f => { delete f.input.coverTitleLayer; }, "FILM_COVER_TITLE_LAYER_INVALID"],
  ["a modified layer", f => writeFileSync(f.coverTitleLayer, "changed"), "FILM_COVER_TITLE_LAYER_INVALID"],
]) test("[CoverAgent] reject " + name + " before admission", async t => {
  const f = fixture(t, { layer: true });
  alter(f);
  f.input.admission = async () => { throw new Error("admission forbidden"); };
  await assert.rejects(continueNativeFilm(f.input), { code });
  assert.equal(f.args.length, 0);
  assert.equal(await readFilmContinuation(f.input), null);
});

for (const [name, alter, reason] of [
  ["wrong configured Studio archive root", f => { f.input.service.videoStudio.workDirSha256 = hash("different root"); }, /EDIT_STUDIO_HANDOFF_CONFIGURATION_MISMATCH/u],
  ["vendor still configured to render", f => { f.input.service.videoStudio.deferRender = false; }, /EDIT_STUDIO_HANDOFF_CONFIGURATION_MISMATCH/u],
  ["wrong source SHA", f => { f.input.service.sourceCommit = "a".repeat(40); }, /EDIT_STUDIO_HANDOFF_CONFIGURATION_MISMATCH/u],
  ["stale stage", f => { f.input.production.sourceAttempt = 3; }, /STALE_OR_UNAPPROVED_PREPRODUCTION/u],
  ["changed shotlist bytes", f => { put(f.shotlistPath, {}); }, /ARCHIVE_DIGEST_MISMATCH/u],
  ["changed current prompt", f => { f.input.production.shots[0].prompt = "manual"; }, /SHOTLIST_NOT_CURRENT/u],
]) {
  test("no Film call with " + name, async (t) => {
    const f = fixture(t);
    alter(f);
    await assert.rejects(continueNativeFilm(f.input), reason);
    assert.deepEqual(f.args, []);
  });
}

function rewriteHandoff(f, alter) {
  const sheet = JSON.parse(readFileSync(f.shotlistPath));
  alter(sheet);
  put(f.shotlistPath, sheet);
  const output = JSON.parse(readFileSync(f.outputPath));
  output.cliShotlistSha256 = fileHash(f.shotlistPath);
  put(f.outputPath, output);
  f.input.archiveReceipt.outputSha256 = fileHash(f.outputPath);
  f.input.archive.stages[0].outputSha256 = fileHash(f.outputPath);
}

for (const [name, alter] of [
  ["original receipt", f => { f.input.receipt.videoModelId = "happywan"; }],
  ["legacy brief", f => rewriteHandoff(f, sheet => { sheet.metadata.brief.videoModelId = "happywan"; })],
  ["legacy G6 modelId", f => rewriteHandoff(f, sheet => { sheet.metadata.modelId = "happywan"; })],
  ["legacy metadata", f => rewriteHandoff(f, sheet => { sheet.metadata.videoModelId = "happywan"; })],
  ["legacy original intent", f => rewriteHandoff(f, sheet => { sheet.metadata.customerOriginalIntent = "用 HappyWan 做视频"; })],
  ["legacy 480p output", f => rewriteHandoff(f, sheet => { sheet.resolution = "480p"; })],
  ["legacy 480p brief", f => rewriteHandoff(f, sheet => { sheet.metadata.brief.productionRequirements = { ...profile, resolution: "480p" }; })],
]) {
  test("HappyWan on " + name + " cannot invoke Ark budget or Film", async t => {
    const f = fixture(t);
    alter(f);
    let budgets = 0;
    f.input.admission = async () => { budgets++; throw new Error("Ark admission is forbidden"); };
    await assert.rejects(continueNativeFilm(f.input), { code: "RENDER_PROJECT_MODEL_HAPPYWAN_REQUIRED" });
    assert.equal(budgets, 0);
    assert.deepEqual(f.args, []);
    assert.equal(await readFilmContinuation(f.input), null);
  });
}

test("a refreshed handoff switching to HappyWan cannot reach the Ark worker", async t => {
  const f = fixture(t);
  f.input.refreshSource = async () => {
    rewriteHandoff(f, sheet => { sheet.metadata.brief.videoModelId = "happywan"; });
    return { archive: f.input.archive, production: f.input.production };
  };
  await assert.rejects(continueNativeFilm(f.input), { code: "RENDER_PROJECT_MODEL_HAPPYWAN_REQUIRED" });
  assert.deepEqual(f.args, []);
  assert.equal(await readFilmContinuation(f.input), null);
});

test("worker loss preserves unknown dispatch and never launches another worker", async (t) => {
  const f = fixture(t, { loseWorker: true });
  await assert.rejects(continueNativeFilm(f.input), /unknown acknowledgement/u);
  assert.equal((await continueNativeFilm(f.input)).state, "film_dispatch_unknown");
  assert.equal(f.args.length, 1);
});

test("current wrong duration or wrong source manifest can never be reported as delivered", async (t) => {
  const f = fixture(t, { duration: 18.08, profile: true });
  const rejected = await continueNativeFilm(f.input);
  assert.equal(rejected.state, "delivery_unverified");
  assert.equal(rejected.errorCode, "DELIVERY_DURATION_OUT_OF_CONTRACT");
  put(f.manifest, { projectId, sourceShotlistSha256: hash("old job") });
  const journalPath = join(dirname(f.input.receiptPath), "film-continuation.json");
  const journal = JSON.parse(readFileSync(journalPath));
  put(journalPath, { ...journal, state: "finished", delivered: true, delivery: { technicalQuality: "passed" } });
  const readback = await readFilmContinuation(f.input);
  assert.equal(readback.state, "delivery_unverified");
  assert.equal(readback.delivered, false);
  assert.equal(readback.delivery, null);
  assert.equal(readback.errorCode, "DELIVERY_SOURCE_CHANGED");
  put(journalPath, { ...journal, targetDuration: 19 });
  await assert.rejects(readFilmContinuation(f.input), /FILM_RECEIPT_MISMATCH/u);
  assert.equal(f.args.length, 1);
});

test("parallel continuation is constrained to one Film invocation", async (t) => {
  const f = fixture(t);
  const first = await Promise.allSettled([continueNativeFilm(f.input), continueNativeFilm(f.input)]);
  assert.equal(f.args.length, 1);
  assert.ok(first.some((entry) => entry.status === "fulfilled" && entry.value.state === "finished"));
  assert.ok(first.every((entry) => entry.status === "fulfilled" || /FILM_ALREADY_RUNNING/.test(entry.reason.message)));
});

test("no Film launch or dispatch marker without explicit budget authorization", async (t) => {
  const f = fixture(t);
  delete f.input.admission;
  await assert.rejects(continueNativeFilm(f.input), /FILM_BUDGET_AUTHORIZATION_REQUIRED/u);
  assert.equal(f.args.length, 0);
  assert.equal(await readFilmContinuation(f.input), null);
});

test("actual task budget relay verifies allowed cap, task, model and complete shot scope without provider POST", async (t) => {
  const f = fixture(t);
  const clientToken = "local_budget_test_only_".padEnd(48, "x");
  let upstreamCalls = 0;
  const gateway = await startProviderBudgetGateway({ port: 0, task: "fixture-budget",
    journalPath: join(dirname(f.input.receiptPath), "budget.jsonl"), clientToken,
    deepSeekApiKey: "fixture-deepseek-no-external-credential", arkApiKey: "fixture-ark-no-external-credential", profile: "workflow",
    scope: { video: { seconds: 12, ratio: "9:16", resolution: "1080p" } },
    fetchImpl: async () => { upstreamCalls++; throw new Error("test prohibits external calls"); },
  });
  t.after(() => gateway.close());
  const args = { env: { LLM_BASE_URL: gateway.baseUrl, ARK_BASE_URL: gateway.baseUrl + "/api/v3",
    WORKLOOM_BUDGET_GATEWAY_TOKEN: clientToken, WORKLOOM_BUDGET_TASK_ID: "fixture-budget" },
  shotDurations: [12, 12], aspect: "9:16", resolution: "1080p" };
  const result = await admitFilmBudget(args);
  assert.equal(result.evidence.estimateCapMicroCny, null);
  assert.equal(result.evidence.approvedMicroCny, null);
  assert.equal(result.environment.ARK_BASE_URL, gateway.baseUrl + "/api/v3");
  assert.ok(!JSON.stringify(result.evidence).includes(clientToken));
  await assert.rejects(admitFilmBudget({ ...args, shotDurations: [10, 14] }), /FILM_BUDGET_SCOPE_INSUFFICIENT/u);
  await assert.rejects(admitFilmBudget({ ...args, env: { ...args.env, WORKLOOM_BUDGET_APPROVED_MICRO_CNY: "invalid" } }),
    /FILM_BUDGET_AUTHORIZATION_REQUIRED/u);
  await assert.rejects(admitFilmBudget({ ...args, env: { ...args.env, WORKLOOM_BUDGET_TASK_ID: "other-job" } }),
    /FILM_BUDGET_RECEIPT_INVALID/u);
  assert.equal(upstreamCalls, 0);
});

test("a Studio source that changes while budget is admitted cannot launch Film", async (t) => {
  const f = fixture(t);
  f.input.refreshSource = async () => ({ archive: f.input.archive, production: { ...f.input.production, sourceAttempt: 3 } });
  await assert.rejects(continueNativeFilm(f.input), /STALE_OR_UNAPPROVED_PREPRODUCTION/u);
  assert.equal(f.args.length, 0);
  assert.equal(await readFilmContinuation(f.input), null);
});

function repairFixture(t) {
  const f = fixture(t, { pipeline: "marketing" });
  const scope = { tenantId: "TN-1", workspaceId: "WS-1", projectId, runId, attempt: 2 };
  const identity = { scope: { ...scope, runId: "historical-run", attempt: 1 }, stageRunId: "STAGE-1",
    inputRef: "stages/preproduction/attempt-1.input.json", inputSha256: hash("original input"),
    outputRef: "stages/preproduction/attempt-1.output.json", outputSha256: hash("original output") };
  const adoptionPath = join(dirname(f.outputPath), "attempt-2.approved-source-adoption.json");
  const planDigest = hash("verified service plan");
  const adoption = { schemaVersion: "workloom.approved-source-adoption/v1", mode: "approved-source-prompt-repair", planDigest,
    source: identity, currentDraftSource: identity, rootApprovalSource: identity, target: scope };
  const update = (mutate = () => {}) => {
    mutate(adoption);
    put(adoptionPath, adoption);
    const descriptor = { mode: adoption.mode, planDigest, adoptionRef: relative(f.input.archive.archiveRoot, adoptionPath),
      adoptionSha256: fileHash(adoptionPath) };
    f.input.production.approvedSourceRepair = descriptor;
    const sheet = JSON.parse(readFileSync(f.shotlistPath));
    sheet.source = { ...sheet.source, kind: descriptor.mode, adoption: { ref: descriptor.adoptionRef, sha256: descriptor.adoptionSha256 } };
    sheet.retainedApprovedSource = sheet.source.adoption;
    put(f.shotlistPath, sheet);
    const output = JSON.parse(readFileSync(f.outputPath));
    output.mode = descriptor.mode;
    output.productionEvidence.approvedSourceRepair = descriptor;
    output.cliShotlistSha256 = fileHash(f.shotlistPath);
    put(f.outputPath, output);
    f.input.archiveReceipt.outputSha256 = fileHash(f.outputPath);
    f.input.archive.stages[0].outputSha256 = fileHash(f.outputPath);
  };
  update();
  return { ...f, adoptionPath, adoption, update };
}

function verifyFixture(f) {
  return verifyStudioHandoff({ ...f.input, studio: f.input.receipt,
    studioRoot: join(dirname(f.input.receiptPath), "studio"), requestedDuration: 18 });
}

test("approved-source handoff binds live descriptor, archived adoption and current target without Film dispatch", t => {
  const f = repairFixture(t);
  assert.deepEqual(verifyFixture(f).source.approvedSourceRepair, f.input.production.approvedSourceRepair);
  assert.equal(f.args.length, 0);
});

for (const [name, alter] of [
  ["descriptor absent on live service", f => { delete f.input.production.approvedSourceRepair; }],
  ["descriptor drift", f => { f.input.production.approvedSourceRepair = { ...f.input.production.approvedSourceRepair, planDigest: hash("changed") }; }],
  ["adoption byte change", f => { put(f.adoptionPath, {}); }],
  ["target run change even with new digest", f => f.update(adoption => { adoption.target.runId = "other-run"; })],
  ["historical tenant change even with new digest", f => f.update(adoption => { adoption.source.scope.tenantId = "TN-other"; })],
  ["historical source after target", f => f.update(adoption => { adoption.source.scope.attempt = 3; })],
]) {
  test("adopted-source handoff rejects " + name, t => {
    const f = repairFixture(t);
    alter(f);
    assert.throws(() => verifyFixture(f));
    assert.equal(f.args.length, 0);
  });
}

test("an adopted source that changes during admission cannot dispatch Film", async t => {
  const f = repairFixture(t);
  f.input.refreshSource = async () => {
    f.update(adoption => { adoption.planDigest = hash("changed plan"); });
    return { archive: f.input.archive, production: f.input.production };
  };
  await assert.rejects(continueNativeFilm(f.input), /APPROVED_SOURCE_HANDOFF_UNVERIFIED/u);
  assert.equal(f.args.length, 0);
  assert.equal(await readFilmContinuation(f.input), null);
});


test("a valid new adoption digest during admission is detected by the source refresh comparison", async t => {
  const f = repairFixture(t);
  f.input.refreshSource = async () => {
    f.update(adoption => { adoption.boundary = "changed archived bytes"; });
    return { archive: f.input.archive, production: f.input.production };
  };
  await assert.rejects(continueNativeFilm(f.input), /STUDIO_SOURCE_CHANGED_BEFORE_FILM/u);
  assert.equal(f.args.length, 0);
  assert.equal(await readFilmContinuation(f.input), null);
});

test("an explicitly configured private shared Studio root can serve the same native per-job Film contract", async t => {
  const f = fixture(t), shared = realpathSync(mkdtempSync(join(tmpdir(), "edit-shared-studio-")));
  t.after(() => rmSync(shared, { recursive: true, force: true }));
  cpSync(join(dirname(f.input.receiptPath), "studio"), shared, { recursive: true });
  f.input.archive.archiveRoot = join(shared, "archive", "WS-1", projectId);
  f.input.service.videoStudio.workDirSha256 = hash(shared);
  f.input.env.WORKLOOM_EDIT_STUDIO_ROOT = shared;
  assert.equal((await continueNativeFilm(f.input)).state, "finished");
  assert.equal(f.args.length, 1);
});

for (const kind of ["missing", "relative", "shared", "symlink", "wrong-service"]) {
  test("configured shared Studio " + kind + " fails before Film dispatch", async t => {
    const f = fixture(t), shared = realpathSync(mkdtempSync(join(tmpdir(), "edit-shared-studio-negative-")));
    t.after(() => rmSync(shared, { recursive: true, force: true }));
    let configured = shared;
    if (kind === "missing") configured = join(shared, "absent");
    if (kind === "relative") configured = "relative-studio";
    if (kind === "shared") chmodSync(shared, 0o755);
    if (kind === "symlink") { configured = join(shared, "linked"); symlinkSync(join(dirname(f.input.receiptPath), "studio"), configured); }
    f.input.env.WORKLOOM_EDIT_STUDIO_ROOT = configured;
    await assert.rejects(continueNativeFilm(f.input), kind === "wrong-service" ? /EDIT_STUDIO_HANDOFF_CONFIGURATION_MISMATCH/u : /EDIT_STUDIO_ROOT_INVALID/u);
    assert.equal(f.args.length, 0);
  });
}
