import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAiCompatibleProvider, resetCircuit, type EventSink } from "@workloom/base/model-router";
import { runVerifiedDesign } from "./design-evidence.js";
import { WorkloomLLMEngine } from "./llm-adapter.js";
import { NarrativePortraitTiming } from "./narrative-portrait.js";
import { productionCorrection } from "./production-correction.js";
import { bindSilentNarrativeFusion } from "./silent-fusion.js";
import { bindFusionStop } from "./single-shot-fusion.js";

const native = createRequire(import.meta.url);
const root = "../../../vendor/supermickey/hyperreality-system/engines/production-engine/";
const agent = (name: string) => native(root + "agents/" + name + "-agent.js");
const { VisualLanguageAgent } = agent("visual-language");
const { AudioDesignAgent } = agent("audio-design");
const { ContinuityReviewAgent } = agent("continuity-review");
const { PromptFusionAgent } = agent("prompt-fusion");
const { Phase2VisualAudio } = native(root + "phases/phase-2-visual-audio.js");
const scene = "video.preproduction.plan";
const model = "deepseek-flash";
type Row = Record<string, unknown>;
const shots = ["A-01.1", "C-02.1"].map(shotId => ({
  shotId, duration: 5, action: "示例甲将纸船放入水中", props: "黄纸船", sceneType: "conflict",
  scene: "水滴落入池塘，荡开涟漪", mood: "期待", dialogue: "无台词",
}));
const shotId = shots[0]!.shotId;

function fixture(answer: (text: string, i: number) => unknown, duplicate = false) {
  const prompts: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    const text = request.messages[1].content;
    const i = prompts.push(text);
    const data = answer(text, i);
    const content = typeof data === "string" ? data : JSON.stringify(data);
    return new Response(JSON.stringify({
      id: "offline-" + (duplicate ? 1 : i), object: "chat.completion", model,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
      usage: { prompt_tokens: 50, completion_tokens: 40, total_tokens: 90,
        completion_tokens_details: { reasoning_tokens: 30 } },
    }));
  });
  const transport = { baseUrl: "https://provider.invalid", apiKey: "fixture", fetchImpl };
  const provider = new OpenAiCompatibleProvider(model, transport);
  const sink: EventSink = { recordModelTrace: async () => undefined, recordDegradation: async () => undefined,
    recordCircuitBreak: async () => undefined };
  const router = { providers: new Map([[model, provider]]), sink, scene, forceModel: model };
  return { engine: new WorkloomLLMEngine({ ...transport, model, router }), prompts, router };
}

afterEach(() => {
  resetCircuit(scene);
  vi.restoreAllMocks();
});

describe("production correction dispatch", () => {
  const shape = { shotId, fields: { audio: "" } };
  it.each(["deadline", "timeout", "changed-router", "copied", "spent"])("rejects %s before another send", async kind => {
    const { engine, prompts, router } = fixture(() => shape);
    const options = { timeoutMs: 30_000, deadlineMs: Date.now() + (kind === "deadline" ? 4000 : 90_000),
      maxRetries: 1, maxTokens: 4096, thinking: { type: "disabled" as const } };
    const correct = productionCorrection(engine.reasonStructured.bind(engine), options);
    const primary = await engine.reasonStructured("本镜", shape, options);
    if (kind === "changed-router") engine.attachRouter(router);
    if (kind === "timeout") vi.spyOn(Date, "now").mockReturnValue(Date.now() + 29_000);
    if (kind === "spent") await correct(primary, "补写本镜", shape);
    await expect(correct(kind === "copied" ? { ...primary } : primary, "继续补写", shape)).rejects.toThrow("PRODUCTION_CORRECTION_");
    expect(prompts).toHaveLength(kind === "spent" ? 2 : 1);
  });
});

function design(audio: unknown[], review: unknown = { review: { issues: [] } }) {
  const optics = shots.map(({ shotId }) => ({ shotId, camera: { shot_size: "MS" }, cameraString: "平视",
    lighting: { key_light: "晨光" }, lightingString: "右侧光", composition: "对角线",
    color_palette: "青蓝", depth_of_field: "深景深", timeline: [{ segment: 1, timeRange: "0s-5s" }] }));
  const { engine, prompts } = fixture(text => text.includes("## 镜头场景") ? audio.shift()
    : text.includes("## 镜头列表") ? review : { shots: optics });
  const agents = { visualLanguage: new VisualLanguageAgent(), audioDesign: new AudioDesignAgent(),
    continuityReview: new ContinuityReviewAgent() };
  for (const instance of Object.values(agents)) instance._getLLMEngine = () => engine;
  const state = { shots: structuredClone(shots), result: { stages: {}, llmStats: {} }, adaptedBlueprint: {} };
  const saveCheckpoint = vi.fn(async () => undefined);
  const phase = new Phase2VisualAudio({ agents, saveCheckpoint, logFn: vi.fn(), cloneShots: structuredClone,
    mergeShots: (base: Row[], updates: Row[]) => base.map((shot, i) => ({ ...shot, ...updates[i] })) });
  const run = () => runVerifiedDesign(phase, phase.execute, state, false, undefined, true);
  return { run, state, prompts, saveCheckpoint };
}

describe("measured native portrait design", () => {
  const sound = { shots: shots.map(({ shotId }) => ({ shotId, backgroundSoundString: "水滴声" })) };
  it.each(["syntax", "missing"])("retains all source material for one verified %s correction", async kind => {
    const f = design([kind === "syntax" ? '{"shots":[' : { shots: sound.shots.slice(0, 1) }, sound]);
    await expect(f.run()).resolves.toMatchObject({ success: true });
    expect(f.saveCheckpoint).toHaveBeenCalledOnce();
    expect(f.prompts).toHaveLength(4);
    for (const prompt of f.prompts) {
      for (const data of [shotId, shots[1]!.shotId, "黄纸船", "示例甲将纸船放入水中"]) expect(prompt).toContain(data);
      expect(prompt).not.toMatch(/SC01|SC02|rejectEmptyArray|requiredArrays/u);
    }
    const audio = f.prompts.filter(p => p.includes("## 镜头场景"));
    expect(audio).toHaveLength(2);
    expect(audio[1]).toContain("上次输出未通过格式校验");
    expect(f.prompts.at(-1)).toContain("水滴声");
    expect(f.prompts.at(-1)).toContain("【JSON Schema 输出约束】");
  });
  it("keeps the full batch and source but removes unrelated audio examples", async () => {
    const f = design([sound]);
    await expect(f.run()).resolves.toMatchObject({ success: true });
    const audio = f.prompts.filter(p => p.includes("## 镜头场景"));
    expect(audio).toHaveLength(1);
    const text = audio[0]!;
    expect(text.startsWith("你是一位专业的声音设计师，精通影视声音设计和视听融合理论。\n")).toBe(true);
    expect(text).toContain("保留原标注的秒数");
    expect(text).toContain("仅在 shots 中依次写 2 项");
    expect(text).not.toMatch(/蝉鸣|号子|60秒短片|SC01|low\/medium\/high/);
    expect(text).toContain("水滴落入池塘");
    const structure = JSON.parse(text.slice(text.indexOf("{", text.lastIndexOf("【JSON Schema 输出约束】"))));
    expect(structure.properties.shots).toMatchObject({ minItems: 2, maxItems: 2, items: {
      required: ["shotId", "backgroundSound", "backgroundSoundString"],
      properties: { shotId: { enum: shots.map(s => s.shotId) }, backgroundSound: {
        required: ["environment", "description", "intensity", "spatialLayer", "frequencySignature"] } },
    } });
  });
  it.each(["syntax", "receipt", "order"])("exposes safe audio %s diagnostics without saving a fallback", async kind => {
    const f = design(kind === "receipt" ? [" "] : ["{", kind === "syntax" ? '{"PRIVATE":' : { shots: [...sound.shots].reverse() }]);
    const code = kind === "syntax" ? "DESIGN_JSON_SYNTAX" : kind === "receipt" ? "DESIGN_RECEIPT_UNVERIFIED" : "DESIGN_SHOT_ORDER_INVALID";
    await expect(f.run()).rejects.toMatchObject({ code, message: expect.not.stringContaining("PRIVATE") });
    expect(f.saveCheckpoint).not.toHaveBeenCalled();
    expect(f.prompts.filter(p => p.includes("## 镜头场景"))).toHaveLength(kind === "receipt" ? 1 : 2);
  });
  it.each(["unknown", "bad-correction", "malformed-review", "critical", "other-id"])(
    "stops without a checkpoint or another verdict for %s", async kind => {
      const issue = { severity: kind === "critical" ? "critical" : "warning",
        affectedShots: [kind === "other-id" ? "SC99" : shotId] };
      const f = design(kind === "unknown" ? [" "] : kind === "bad-correction" ? ["{", "{"] : [sound],
        kind === "malformed-review" ? "{" : { review: { issues: [issue] } });
      await expect(f.run()).rejects.toThrow(kind === "critical" ? "DESIGN_CONTINUITY_CONFLICT" : "DESIGN_");
      expect(f.saveCheckpoint).not.toHaveBeenCalled();
      expect(f.state.shots).toEqual(shots);
      expect(f.prompts.filter(p => p.includes("## 镜头列表"))).toHaveLength(
        kind === "unknown" || kind === "bad-correction" ? 0 : 1);
      expect(f.prompts.filter(p => p.includes("## 镜头场景"))).toHaveLength(kind === "bad-correction" ? 2 : 1);
    });
});

const template = (text: string) => JSON.parse(text.split("【目标JSON结构示例】\n").at(-1)!);
const filled = (text: string) => Object.assign(Object.fromEntries(Object.keys(template(text)).map(
  key => [key, "岸边的波纹向外扩散。".repeat(25)])), {
    shotId, character: "示例甲", dialogue: "无台词", portraits: "图1、图2、图3、图4",
    constraint: "9:16画幅，480p分辨率，24fps，MP4格式",
  });

function fusion(answer: (text: string, i: number) => unknown, duplicate = false, silent = false) {
  const { engine, prompts } = fixture(answer, duplicate);
  const profile = { path: "/fixture/profile", realPath: "/fixture/profile", sha256: "1".repeat(64), bytes: 2048 };
  const actor = { id: "actor", name: "示例甲" };
  const contract = { cast: { characters: [{ ...actor, builtinCharacterSource: {
    profileSha256: profile.sha256, profilePath: profile.path } }] },
    scenes: shots.map((shot, i) => ({ id: i ? "ending" : "opening", duration: shot.duration, purpose: "保留纸船折痕",
      actions: [{ actorId: actor.id, description: shot.action }] })) };
  const timing = new NarrativePortraitTiming(() => contract, {
    manifestPath: "/fixture/manifest", manifestSha256: "e".repeat(64),
    realPersonConsent: { schemaVersion: "workloom.real-portrait-consent/v1", taskId: "offline", tenantId: "test",
      workspaceId: "test", modelId: "happywan", purpose: "video-reference-only", ownerStatement: "仅离线单元测试" },
    approvedSelection: { schemaVersion: "workloom.portrait-reuse-selection/v1", rawIntent: "单人叙事",
      selectedVersion: 1, expectedPortraits: 4, selectedAt: "2026-12-16T00:00:00Z" },
    characters: [{ ...actor, version: 1, authorization: { status: "real-authorized" }, profile,
      files: Object.fromEntries(["front", "threeQuarter", "closeup", "side"].map((angle, i) => {
        const path = "/fixture/" + angle;
        return [angle, { path, realPath: path, sha256: String(i + 2).repeat(64), bytes: 2048 }];
      })) }],
  });
  timing.link(contract.scenes.map(({ id }, i) => ({ scene_id: shots[i]!.shotId, source_scene_id: id })), shots.map(s => s.shotId));
  const view = Object.create(new PromptFusionAgent({ semanticRefinement: false, maxDegradeBudgetPerShot: 45_000 }));
  view._getLLMEngine = () => engine;
  if (silent) bindSilentNarrativeFusion(view);
  timing.bindFusion(view, { brief: { videoModelId: "happywan", aspectRatio: "9:16",
    productionRequirements: { resolution: "480p", frameRate: 24 } } });
  bindFusionStop(view, false, true);
  const run = (all = false) => view.process(structuredClone(all ? shots : shots.slice(0, 1)), { config: { aspectRatio: "9:16" } });
  return { prompts, run };
}

describe("native portrait fusion", () => {
  it.each(["valid", "syntax", "missing", "silent"])("keeps the full portrait suffix through %s reassembly", async kind => {
    const f = fusion((text, i) => kind === "missing"
      ? i === 1 ? { ...filled(text), props: "" } : { shotId, props: "黄纸船" }
      : i === 1 && kind === "syntax" ? "{" : filled(text), false, kind === "silent");
    const result = await f.run();
    expect(result.shots[0]).toMatchObject({ shotId, degraded: false, fields: { dialogue: "无台词" } });
    expect(f.prompts).toHaveLength(kind === "valid" || kind === "silent" ? 1 : 2);
    if (kind === "silent") expect(f.prompts[0]).toContain('固定输出"无台词"');
    expect(Object.keys(template(f.prompts[0]!))).toHaveLength(26);
    if (kind === "missing") expect(template(f.prompts[1]!)).toEqual({ shotId, props: "" });
    for (const text of f.prompts) {
      expect(text).not.toContain('"SC01"');
      for (const fragment of ["保留纸船折痕", "示例甲将纸船放入水中", "9:16画幅，480p分辨率", "图1、图2、图3、图4"]) {
        expect(text).toContain(fragment);
      }
    }
  });

  it.each(["omitted", "short"])("limits a second native fill to %s fields and retains the first valid value", async kind => {
    const timeline = "纸船随波纹漂浮。".repeat(30);
    const audio = "池边水声逐渐变弱。".repeat(16);
    const f = fusion((text, i) => i === 1 ? { ...filled(text), audio: "短", timeline: "短" }
      : i === 2 ? { shotId, fields: { audio, ...(kind === "omitted" ? {} : { timeline: "仍短" }) } }
      : { shotId, fields: { timeline } });
    const result = await f.run();
    expect(result.shots[0].fields).toMatchObject({ timeline, audio });
    expect(f.prompts).toHaveLength(3);
    expect(template(f.prompts[1]!)).toEqual({ shotId, fields: { audio: "", timeline: "" } });
    expect(template(f.prompts[2]!)).toEqual({ shotId, fields: { timeline: "" } });
    for (const prompt of f.prompts.slice(1)) {
      expect(prompt).not.toContain('"SC01"');
      expect(prompt).toContain("保留纸船折痕");
    }
  });

  it.each(["four", "unknown", "duplicate", "wrong", "still-short"])(
    "stops before another shot on %s", async kind => {
      const f = fusion((text, i) => {
        if (i === 1) return kind === "four" ? { ...filled(text), audio: "", timeline: "", scene: "", props: "" }
          : kind === "unknown" ? " " : { ...filled(text), timeline: "短" };
        if (kind === "wrong") return { shotId: "other", fields: { timeline: "短" } };
        return { shotId, fields: { timeline: "短" } };
      }, kind === "duplicate");
      await expect(f.run(true)).rejects.toThrow("FUSION_");
      expect(f.prompts).toHaveLength(["four", "unknown"].includes(kind) ? 1 : kind === "still-short" ? 3 : 2);
    });

  it("does not apply an unrequested field rewrite from a directed fill", async () => {
    const timeline = "纸船随波纹漂浮。".repeat(30);
    const f = fusion((text, i) => i === 1 ? { ...filled(text), timeline: "短" }
      : { shotId, fields: { timeline, scene: "改写后的场景" } });
    const result = await f.run();
    expect(result.shots[0].fields.timeline).toBe(timeline);
    expect(result.shots[0].fields.scene).not.toBe("改写后的场景");
  });

  it("ignores a harmless extra key in a directed fill and keeps the requested field", async () => {
    const timeline = "纸船随波纹漂浮。".repeat(30);
    const f = fusion((text, i) => i === 1 ? { ...filled(text), timeline: "短" }
      : { shotId, fields: { timeline, unexpectedExtraKey: "别的" } });
    const result = await f.run();
    expect(result.shots[0].fields.timeline).toBe(timeline);
    expect(result.shots[0].fields).not.toHaveProperty("unexpectedExtraKey");
    expect(f.prompts).toHaveLength(2);
  });
});
