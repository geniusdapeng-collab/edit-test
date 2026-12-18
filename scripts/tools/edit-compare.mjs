/** Offline synthetic comparison. Imports compilers only, no API clients, jobs or approval code. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { Socket } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { REQUIRED_PORTRAIT_ANGLES } from "../../packages/video-studio/src/character-archive.ts";
import { importCompactPlan } from "../../packages/video-studio/src/shot-controls.ts";
import { controlledCompile, controlledHandoff, projectControlSources } from "../../packages/video-studio/src/control-projection.ts";
import { compilePromptShot } from "../../packages/video-studio/src/prompt-compiler.ts";
import { sha256Json, sha256Text } from "../../packages/video-studio/src/prompt-contract.ts";
import { getModel } from "../../apps/server/src/video/gen/catalog.ts";
import { compileRenderRequest, verifiedProviderPrompt } from "../../apps/server/src/video/gen/compiled-request.ts";
import { happyWanReferences, verifyHappyWanMedia } from "../../apps/server/src/video/gen/happywan-reference.ts";
import { controlDelivery } from "../../apps/server/src/video/control-delivery.ts";
import { filmCaptionText, wrapFilmCaption } from "./lib/film-caption-text.mjs";

// Distinct screenplay beats, not thirty seeds of one prompt. No client data.
const scripts = {
  "纯物": [
    ["雨滴", "荷塘", "从叶尖落下，水面出现同心圆"],
    ["沙漏", "木桌", "最后一粒白沙落进下方玻璃球"],
    ["红纸船", "石桥下", "顺水穿出桥洞，船头偏向左岸"],
    ["铜铃", "山门外", "铃舌轻叩内壁，摇摆渐停"],
    ["落叶", "林间小径", "沿石阶滑下，停在苔藓旁"],
  ],
  "背影旁白": [
    ["背包客", "沿山栈道", "背向镜头走到路标旁", "山口就在前方。"],
    ["巡夜人", "港口", "背向镜头沿岸点亮提灯", "今天是最后一班。"],
    ["邮差", "旧巷", "背向镜头抬手叩门", "这一封寄给故乡。"],
    ["画师", "河岸", "背向镜头将画架收起", "这片水色留到明天。"],
    ["旅人", "候车厅", "背向镜头拉起行李箱", "下一站是海边。"],
  ],
  "真人口播": [
    ["陶艺师", "窑房", "看向镜头展示素坯", "这只碗还要再烧一次。"],
    ["钟表匠", "修表铺", "面向镜头指向轮系", "请听秒针的声音。"],
    ["园丁", "温室", "面向镜头托起幼苗", "看，第二片叶子出来了。"],
    ["裁缝", "制衣间", "直视镜头展开布料", "先沿这道折痕裁开。"],
    ["乐手", "琴房", "抬眼望向镜头，轻触琴键", "从这个音开始。"],
  ],
  "多人交接": [
    ["木勺", "厨房", "乙用木勺搅动汤面"],
    ["门钥匙", "院门", "乙把门钥匙插入锁孔"],
    ["接力棒", "跑道", "乙握着接力棒加速离开"],
    ["手电筒", "山洞口", "乙打开手电筒照向石壁"],
    ["鲜花", "站台", "乙把鲜花举到胸前"],
  ],
  "商品证据": [
    ["折扇", "展台", "转台旋转，露出扇面上的三条蓝线", "扇面有三条蓝线。"],
    ["杯盖", "餐桌", "杯盖转至侧面，露出白色密封圈", "白色密封圈在内侧。"],
    ["帆布包", "展柜", "侧光亮起，两排车线同时显现", "边缘有两排车线。"],
    ["收纳盒", "置物架", "透明盖滑开，露出四格内衬", "盒里分成四格。"],
    ["相框", "书桌", "支架弹开，露出圆形铰链", "支架由圆形铰链连接。"],
  ],
  "中英字幕与片头": [
    ["蓝帆", "海湾", "蓝色风帆越过灯塔", "The blue sail passes the lighthouse.", "蓝帆驶过灯塔。"],
    ["晨雾", "山谷", "雾从谷底缓缓升起", "Mist rises from the valley.", "雾从山谷升起。"],
    ["夜车", "桥面", "列车尾灯消失在远端", "The last train disappears.", "末班车消失在远方。"],
    ["麦浪", "田埂", "一阵风压低麦穗", "The wind bends the wheat.", "风吹弯麦穗。"],
    ["初雪", "石屋", "雪花落在青瓦上", "Snow settles on the roof.", "雪落屋顶。"],
  ],
};
export const cases = Object.entries(scripts).flatMap(([group, entries], g) =>
  entries.map(([subject, scene, action, line = null, subtitle], i) =>
    ({ id: "C" + (g + 1) + "-" + (i + 1), group, subject, scene, action, line, subtitle, i })));

const delivery = { resolution: "480p", aspectRatio: "9:16", generateAudio: true, fps: 24, format: "mp4" };
const seconds = 6;
const constraint = "9:16画幅，480p分辨率，24fps，MP4格式";
const shared = {
  baseline: "写实摄影，保持物理比例", negative: "禁止水印、额外对白和镜外配乐",
  consistency: "保持主体外观与空间方向", color_palette: "保留固有色", mood: "克制自然",
  bright_constraint: "保留明暗细节", transition: "动作完成后切出",
};
const unused = "无人物出场，不适用";
const framing = "关键动作完整入画，底部留字幕安全区";

// A fixed, local test pattern exercises JPEG validation, order and identity only.
export function prepareFixtures() {
  const model = getModel("happywan", fileURLToPath(new URL(
    "../../bundles/ai-video/library/media-catalog/media-catalog.json", import.meta.url)));
  assert.equal(model?.provider, "happywan");
  const references = ["red", "blue", "green", "yellow", "purple"].map(color => {
    const result = spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-f", "lavfi", "-i",
      "color=c=" + color + ":s=270x480:r=1", "-frames:v", "1", "-threads", "1",
      "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"],
    { timeout: 15_000, maxBuffer: 1_000_000, env: { PATH: process.env.PATH } });
    if (result.error || result.status !== 0 || !result.stdout.length)
      throw new Error("SYNTHETIC_JPEG_FAILED " + (result.error?.message ?? result.status));
    return "data:image/jpeg;base64," + result.stdout.toString("base64");
  });
  const checked = happyWanReferences(references);
  return { model, images: checked.map((ref, i) => ({ ref, url: references[i] })) };
}

function scenario(c) {
  const opening = c.group === "中英字幕与片头";
  const sync = c.group === "真人口播";
  const pair = c.group === "多人交接";
  const back = c.group === "背影旁白";
  const cast = sync || pair || back;
  const dark = c.i === 1 || c.subject === "夜车";
  const environment = {
    lighting: dark ? "夜景侧逆光，局部暗调" : "白天柔和侧光",
    depth_of_field: dark ? "从前景拉焦至主体" : "动作接触面清楚",
    pacing: c.i === 3 && !sync ? "以慢动作呈现动作细节" : "自然速度",
  };
  const style = cast ? {
    character_constraint: back ? "只见背影，禁止转身和对口型" : sync ? "同期声逐字对口型" : "甲左乙右，不交换位置",
    costume: pair ? "甲灰衣，乙蓝衣" : "灰色外衣", makeup: "自然妆容",
  } : {};
  const card = {
    subject: pair ? "甲与乙" : c.subject, cast, scene: c.scene, line: c.line,
    speech: c.line === null ? "none" : sync ? "sync" : "voiceover", sceneId: "set",
    framing, camera: c.i === 4 ? "缓慢横移至前景遮挡处" : "固定机位",
    purpose: c.group === "商品证据" ? "只展示可见细节，禁止追加功效" : "明确呈现动作结果",
    props: c.subject, sound: back ? "现场声加女性画外旁白" : "保留现场声",
    locked: ["action", "dialogue"], action: c.action,
  };
  const shots = [card];
  if (opening) shots.unshift({
    shotId: "SC00", opening: true, subject: "纸面", scene: "素色纸面", cast: false, line: null,
    action: "主副标题淡入后定格", purpose: "引出主题", props: "白纸", sound: "纸页翻动声",
    camera: "固定机位", framing, sceneId: "set", overrides: {
      title_content: c.subject, subtitle_content: c.subtitle, title_animation: "由浅至深淡入",
      title_font_design: "深色无衬线体", opening_audio_design: "纸响后静止",
    },
  });
  if (pair) {
    const beats = [
      ["hold", "甲", "甲右手拿起" + c.subject],
      ["handoff", "甲", "甲右手递出，乙左手接稳" + c.subject],
      ["hold", "乙", c.action],
    ];
    shots.splice(0, 1, ...beats.map(([kind, actor, action]) => ({
      ...card, action, events: [{ kind, actor, action, id: kind, object: c.subject,
        ...(kind === "handoff" ? { recipient: "乙" } : {}), start: 1, end: 5, protectCut: true }],
    })));
  }
  if (c.id === "C1-1") {
    // Five shots, including the original event. No additional speaking characters.
    for (const action of ["水纹向外扩散", "涟漪轻推浮萍", "水面逐渐平静", "叶尖重新凝起一颗雨滴"])
      shots.push({ ...card, action });
  }
  if (c.id === "C6-1") {
    for (const [action, line] of [
      ["帆影转向", "The sail turns."], ["风帆掠过浮标", "It passes a buoy."],
      ["帆船驶入港内", "The boat enters the harbor."], ["风帆缓缓降下", "The sail comes down."],
    ]) shots.push({ ...card, action, line });
  }
  const captions = opening ? [c.subtitle, ...(c.id === "C6-1" ? ["帆影转向。", "驶过浮标。", "船驶入港内。", "风帆降下。"] : [])] : [];
  return { pair, opening, sync, back, captions, sceneImage: !pair && (sync || c.i === 1),
    compact: { defaults: { ...shared, ...style }, scenes: { set: environment }, shots } };
}

// Assemble the known full card directly. Never call the resolver to make the expected result.
function referenceCard(test, spec, index, fixtures) {
  const { model, images } = fixtures;
  const { shots, defaults, scenes } = spec.compact;
  const s = shots[index];
  const id = s.shotId ?? "S" + String(index + 1).padStart(2, "0");
  const portraits = !s.cast ? [] : spec.pair
    ? ["portrait-set://synthetic-A/v1/front", "portrait-set://synthetic-B/v1/front"]
    : REQUIRED_PORTRAIT_ANGLES.map(angle => "portrait-set://synthetic-" + test.id + "/v1/" + angle);
  const media = images.slice(0, portraits.length);
  const assets = media.map(({ ref }, i) => ({ ...ref, field: "portraits", sourceRef: portraits[i] }));
  const e = s.events?.[0];
  const fields = {
    ...defaults, ...scenes.set, ...s.overrides, constraint,
    director_instruction: s.purpose, scene: s.scene, camera_movement: s.camera,
    character: s.cast ? s.subject : "无人物出场，" + s.subject, action: s.action, portraits: s.cast ? portraits : "NONE",
    dialogue: s.line === null ? "无台词" : (spec.sync ? "同期对白" : "仅画外旁白") + "：「" + s.line + "」",
    composition: framing, props: s.props, audio: s.sound,
    timeline: e ? "1至5秒 " + e.actor + "；" + s.action + "；物件 " + s.props + (e.recipient ? "；交给 乙" : "")
      : "0至6秒，" + s.action,
    transition: shared.transition + (e ? "；不得早于5秒切出" : ""),
    ...(!s.cast ? { costume: unused, makeup: unused, character_constraint: "全镜无人物入画" } : {}),
  };
  let sceneReference;
  if (spec.sceneImage && !s.opening) {
    const image = images.at(-1);
    const { sha256, bytes } = image.ref;
    const sourceRef = "scene-" + sha256 + ".jpg";
    sceneReference = { spaceId: "set", stateId: "synthetic", viewId: "wide", description: s.scene,
      sha256, bytes, sourceRef, bindingSha256: sha256Json(["synthetic", test.id, s.scene, sha256]) };
    assets.push({ ...image.ref, sourceRef, field: "sceneReferences" });
    media.push(image);
  }
  const options = {
    titleCard: spec.opening, delivery, assets, sceneReference, createdAt: "2000-01-01T00:00:00.000Z",
    model: { modelId: model.id, provider: model.provider, providerModel: model.providerModel,
      version: "local-comparison", modes: model.modes, ...model.limits, cameraFixedSupported: false },
  };
  const source = { shotId: id, duration: seconds, sceneType: s.opening ? "opening" : "content", noPeople: !s.cast, fields,
    dialogueText: s.line ?? "", dialogueBlocks: s.line ? [{ line: s.line }] : [] };
  return { options, source, media };
}

// Sandbox only. Preserve all values, keep image, negative, timing and speech lines verbatim.
// Reversible punctuation is a byte check only. No claim about generative equivalence.
const abbreviate = /^((?:\d\d\.)?)【(灯光|构图|色彩\/色调|景深|情绪|明亮约束|服装|道具|化妆)】(?!【)/gmu;
export function shortTrial(compiled, source) {
  const original = compiled.body.input.prompt;
  const candidate = original.replace(abbreviate, "$1$2=");
  assert.ok(candidate.length < original.length, "SHORT_NO_CHANGE");
  const restored = candidate.replace(/^((?:\d\d\.)?)(灯光|构图|色彩\/色调|景深|情绪|明亮约束|服装|道具|化妆)=/gmu, "$1【$2】");
  assert.equal(restored, original, "SHORT_NOT_REVERSIBLE");
  const body = structuredClone(compiled.body);
  body.input.prompt = candidate;
  const bodyJson = JSON.stringify(body);
  // The approved-body comparator MUST reject even this reversible wording change.
  assert.throws(() => verifiedProviderPrompt({ ...compiled, body, bodyJson }, compiled.payloadHash, source),
    /PROVIDER_TEXT_MISMATCH/);
  body.input.prompt = original;
  assert.deepEqual(body, compiled.body, "NON_TEXT_CHANGE");
  return { shortSha256: sha256Text(candidate), shortBodySha256: sha256Text(bodyJson),
    shortChars: Array.from(candidate).length, reversible: true, originalProofRejected: true };
}

function compileOne(test, fixtures, expected, source, options) {
  const row = compilePromptShot(source, options);
  assert.deepEqual(row.hardErrors, [], test.id + "/" + source.shotId + " " + JSON.stringify(row.hardErrors));
  const { sceneReference } = options;
  const request = compileRenderRequest({
    script: { id: test.id + "-" + source.shotId, project_id: test.id, shot_id: source.shotId,
      script_key: source.shotId, version: 1, status: "draft", md: row.prompt, fields: row.fieldValues },
    params: { durationSec: source.duration, resolution: delivery.resolution, aspectRatio: delivery.aspectRatio,
      generateAudio: true, outputFormat: "mp4", negativePrompt: row.fieldValues.negative,
      referenceImageUrls: expected.media.map(m => m.url),
      ...(sceneReference ? { sceneReference: { sha256: sceneReference.sha256, bindingSha256: sceneReference.bindingSha256 } } : {}) },
    scope: { tenantId: "synthetic", workspaceId: "offline" }, model: fixtures.model,
    mode: "manual", env: { HAPPYWAN_WORKSPACE_ID: "offline" },
  });
  verifyHappyWanMedia(JSON.parse(request.compiled.bodyJson), expected.media.map(m => m.ref));
  return { row, request };
}

export function compareCase(test, fixtures) {
  const spec = scenario(test);
  const raw = spec.compact;
  const expected = raw.shots.map((_, index) => referenceCard(test, spec, index, fixtures));
  // No authored field from the reference is needed in the alternate path except the
  // native-only assets, source line, actor identity, frozen constraint and host rules.
  const inputs = expected.map(({ source }) => {
    const { portraits, dialogue, character, constraint, negative, consistency, character_constraint } = source.fields;
    return { ...source, fields: { portraits, dialogue, character, constraint, negative, consistency, character_constraint } };
  });
  const plan = importCompactPlan({ ...raw, shots: raw.shots.map(s => ({
    ...s, ...(raw.shots.length === 1 ? {} : { duration: seconds }),
  })) }, { duration: seconds * raw.shots.length, ...fixtures.model.limits.durationSec });
  const projection = projectControlSources(plan, inputs, spec.opening);
  const paired = projection.map(({ source, required }, i) => {
    const reference = expected[i];
    const full = compileOne(test, fixtures, reference, reference.source, reference.options);
    const compact = compileOne(test, fixtures, reference, source, controlledCompile(reference.options, required));
    assert.deepEqual(compact.row, full.row, test.id + " field/contract drift");
    assert.equal(compact.request.compiled.bodyJson, full.request.compiled.bodyJson, test.id + " body drift");
    assert.equal(compact.request.requestHash, full.request.requestHash, test.id + " identity drift");
    return compact;
  });
  const projectionProof = controlDelivery(plan, paired.map(p => p.row.contract));
  const handoff = controlledHandoff(plan, projection.map(p => p.source));
  const shots = paired.map(({ row, request }, i) => {
    const { compiled } = request;
    const text = compiled.body.input.prompt;
    const s = raw.shots[i];
    const post = handoff[i];
    const transport = projectionProof.transport[i];
    assert.equal(transport.textSha256, sha256Text(text));
    assert.deepEqual(transport.orderedAssets, expected[i].media.map(m => m.ref.sha256));
    assert.equal(row.contract.fieldCount, s.opening ? 30 : 25);
    assert.deepEqual(post.fields, expected[i].source.fields);
    assert.deepEqual(post.dialogue, s.line === null ? [] : [{ text: s.line }]);
    assert.deepEqual(post.protectedRanges, s.events ? [{ inSeconds: 1, outSeconds: 5 }] : []);
    assert.ok(text.includes(s.action) && (s.line === null || text.includes(s.line)));
    const caption = spec.captions[i - 1];
    const captionSource = filmCaptionText(post, "");
    assert.equal(captionSource, s.line ?? "");
    const lines = [captionSource, caption].filter(Boolean).map(value => wrapFilmCaption(value));
    assert.ok(lines.every(value => value.length > 0));
    return { shotId: row.contract.shotId, action: s.action, line: s.line, captionFixture: caption ?? null,
      wrappedCaptions: lines,
      fieldCount: row.contract.fieldCount, fieldsSha256: row.contract.fieldsSha256, contractSha256: sha256Json(row.contract),
      sourceSha256: row.contract.promptSha256, wireSha256: transport.textSha256, wireChars: Array.from(text).length,
      orderedAssets: transport.orderedAssets, portraits: s.cast ? row.fieldValues.portraits.length : 0,
      sceneLast: !!row.contract.sceneReference, handoffSha256: sha256Json(post), protectedCuts: post.protectedRanges,
      bodySha256: sha256Text(compiled.bodyJson), requestHash: request.requestHash,
      ...shortTrial(compiled, row.prompt) };
  });
  return { id: test.id, group: test.group, subject: test.subject, scene: test.scene,
    planSha256: projectionProof.planSha256, fullMatchesCompact: true, shots };
}

const elapsed = start => Math.round((performance.now() - start) * 1000) / 1000;

async function runConcurrency(width, fixtures) {
  const start = performance.now();
  const workers = [];
  let timer;
  try {
    const completion = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("COMPARE_TIMEOUT")), 120_000);
      let ready = 0, received = 0, computeStart, networkAttempts = 0;
      const rows = Array(cases.length);
      for (let slot = 0; slot < width; slot++) {
        const worker = new Worker(new URL(import.meta.url), {
          workerData: { job: "compare", width, slot, fixtures },
          execArgv: ["--import", "tsx"], env: { PATH: process.env.PATH },
        });
        workers.push(worker);
        let done = false;
        worker.on("error", reject);
        worker.on("exit", code => {
          if (code !== 0 || !done) reject(new Error("COMPARE_EXIT " + code));
        });
        worker.on("message", data => {
          if (data.ready) {
            if (++ready === width) {
              computeStart = performance.now();
              for (const current of workers) current.postMessage("go");
            }
            return;
          }
          if (done || data.blocked !== 0 || !Array.isArray(data.rows)) return reject(new Error("COMPARE_PROTOCOL"));
          networkAttempts += data.blocked;
          done = true;
          for (const { index, entry } of data.rows) {
            if (index % width !== slot || entry.id !== cases[index]?.id || rows[index])
              return reject(new Error("COMPARE_ORDER"));
            rows[index] = entry;
          }
          if (++received === width) {
            if (rows.filter(Boolean).length !== cases.length) return reject(new Error("COMPARE_MISSING"));
            resolve({ rows, timing: { workers: width, networkAttempts, computeMs: elapsed(computeStart),
              withStartupMs: elapsed(start), digest: sha256Json(rows) } });
          }
        });
      }
    });
    return await completion;
  } finally {
    clearTimeout(timer);
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

export async function runComparison() {
  const start = performance.now();
  const fixtures = prepareFixtures();
  const fixtureMs = elapsed(start);
  const timings = [];
  let entries;
  for (const width of [1, 2, 4]) {
    const { rows, timing } = await runConcurrency(width, fixtures);
    if (entries) assert.deepEqual(rows, entries, "PARALLEL_DRIFT");
    else entries = rows;
    timings.push(timing);
  }
  const shots = entries.flatMap(entry => entry.shots);
  return {
    schema: "edit.offline-compare/v1", syntheticOnly: true, model: fixtures.model.id,
    fixtureMs, timings, environment: { node: process.version, platform: process.platform, arch: process.arch },
    summary: { pairedScripts: entries.length, pairedShots: shots.length, fields25: shots.filter(s => s.fieldCount === 25).length,
      fields30: shots.filter(s => s.fieldCount === 30).length, withPortraits: shots.filter(s => s.portraits > 0).length,
      withScene: shots.filter(s => s.sceneLast).length, protected: shots.filter(s => s.protectedCuts.length).length,
      originalProofRejected: shots.filter(s => s.originalProofRejected).length,
      wireChars: shots.reduce((n, s) => n + s.wireChars, 0), shortChars: shots.reduce((n, s) => n + s.shortChars, 0),
      approvalsCreated: 0, dispatches: 0, networkAttempts: timings.reduce((n, t) => n + t.networkAttempts, 0),
      mediaEvaluated: 0, shortEnabled: false },
    entries,
  };
}

if (!isMainThread && workerData?.job === "compare") {
  let blocked = 0;
  function rejectNetwork() {
    blocked++;
    throw new Error("NETWORK_FORBIDDEN");
  }
  Socket.prototype.connect = rejectNetwork;
  globalThis.fetch = rejectNetwork;
  parentPort.once("message", command => {
    assert.equal(command, "go");
    const rows = [];
    for (let index = workerData.slot; index < cases.length; index += workerData.width)
      rows.push({ index, entry: compareCase(cases[index], workerData.fixtures) });
    parentPort.postMessage({ rows, blocked });
  });
  parentPort.postMessage({ ready: true });
} else if (isMainThread && process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 2) throw new Error("仅接受内建合成样本，不读取项目或授权文件。");
  console.log(JSON.stringify(await runComparison(), null, 2));
}
