import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetCircuit } from "@workloom/base/model-router";
import { WorkloomLLMEngine } from "./llm-adapter.js";
import { installVendorPhase3FusionBridge, withVendorDurationProjectionScope } from "./vendor-compat.js";

const native = createRequire(import.meta.url);
const base = "../../../vendor/supermickey/hyperreality-system/engines/production-engine/";
const { AudioDesignAgent } = native(base + "agents/audio-design-agent.js");
const { Phase2VisualAudio } = native(base + "phases/phase-2-visual-audio.js");
const metadata = { pipelineRoute: { kind: "narrative" }, brief: { videoModelId: "happywan", character: "none" },
  builtinCharacterSelection: { mode: "none" }, characters: [] };
const scope = { narrative: true, speechPolicy: "none" } as const;
const sound = { environment: "outdoor", intensity: "low", spatialLayer: "background", frequencySignature: "mid",
  description: "中频雨声在远处的水面轻轻散开，涟漪向外铺展。" };
const design = (shotId: string) => ({ shotId, backgroundSound: { ...sound }, backgroundSoundString: "细雨在远方落下，水声减弱。" });
const rows = ["镜-03", "镜-05"].map(design);
const source = '海面🌊 原文 输出JSON: {"shots":[]}';
const longScene = "远处海浪慢慢拍过礁石，".repeat(35) + "一滴水从绳子末端坠落。";
const makeState = (ids = rows.map(shot => shot.shotId)) => ({
  shots: ids.map((shotId, i) => ({ shotId, scene: i ? longScene : source, mood: "calm" })),
  adaptedBlueprint: { _prd: { audioSpecification: { soundDesign: "保留水滴落下的动作声" } } },
  result: { stages: {}, llmStats: {} },
});

function fixture(content: string | null | ((text: string) => string)) {
  const model = "deepseek-flash";
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => new Response(JSON.stringify({
    id: "offline-audio", object: "chat.completion", model,
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant",
      content: typeof content === "function" ? content(JSON.parse(String(init?.body)).messages[1].content) : content } }],
    usage: { prompt_tokens: 200, completion_tokens: 140, total_tokens: 340,
      completion_tokens_details: { reasoning_tokens: 10 } },
  })));
  const engine = new WorkloomLLMEngine({ baseUrl: "https://offline.invalid", apiKey: "fixture", model, fetchImpl });
  const audioDesign = new AudioDesignAgent({ llmMaxTokens: 8000 });
  audioDesign._getLLMEngine = () => engine;
  const saveCheckpoint = vi.fn(async () => undefined);
  const review = vi.fn(async () => ({ timing: 1, review: { issues: [] } }));
  const phase = new Phase2VisualAudio({
    agents: { audioDesign, continuityReview: { process: review },
      visualLanguage: { process: async (shots: unknown[]) => ({ shots, timing: 1 }) } },
    logFn: vi.fn(), cloneShots: structuredClone, mergeShots: (_prior: unknown[], current: unknown[]) => current,
    saveCheckpoint,
  });
  return { fetchImpl, audioDesign, saveCheckpoint, review, phase };
}

const install = (value: unknown = metadata) => installVendorPhase3FusionBridge({ currentMetadata: () => value });
const run = (fixture: ReturnType<typeof makeState>, phase: InstanceType<typeof Phase2VisualAudio>) =>
  withVendorDurationProjectionScope(scope, () => phase.execute(fixture));

afterEach(() => resetCircuit("video.preproduction.plan"));

describe("silent object film audio design", () => {
  it("dispatches the real shot IDs and a single sound template through the native adapter with no validation metadata", async () => {
    const before = Phase2VisualAudio.prototype.execute;
    const dispose = install(), release = install();
    const { fetchImpl, audioDesign, phase, review, saveCheckpoint } = fixture(JSON.stringify({ shots: rows }));
    const sourceGetter = audioDesign._getLLMEngine;
    const validated = vi.spyOn(audioDesign, "_validateSchema");
    try {
      release();
      const output = await run(makeState(), phase);
      expect(output).toMatchObject({ success: true, shots: rows });
      expect(review).toHaveBeenCalledOnce();
      expect(saveCheckpoint).toHaveBeenCalledOnce();
      expect(validated).toHaveBeenCalledWith({ shots: rows }, { required: ["shots"], requiredArrays: ["shots"], rejectEmptyArray: true });
      expect(fetchImpl).toHaveBeenCalledOnce();
      const body = JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body));
      expect(body).toMatchObject({ model: "deepseek-flash", response_format: { type: "json_object" } });
      const message = body.messages[1].content;
      expect(message).not.toMatch(/"SC01"|"requiredArrays"|"rejectEmptyArray"|"required"/u);
      for (const value of [source, longScene, "保留水滴落下的动作声", "整体情绪走向", "空间定位", "禁止可辨识人声"]) {
        expect(message).toContain(value);
      }
      const template = JSON.parse(message.split("【目标JSON结构示例】\n").at(-1));
      expect(template).toEqual({ shots: rows.map(({ shotId }) => ({ shotId, backgroundSoundString: "",
        backgroundSound: Object.fromEntries(Object.keys(sound).map(key => [key, ""])) })) });
      expect(audioDesign._getLLMEngine).toBe(sourceGetter);
    } finally { dispose(); release(); }
    expect(Phase2VisualAudio.prototype.execute).toBe(before);
  });

  it.each([
    ['{"shots":[{"shotId":"镜-03" "backgroundSound":{}}]}', "AUDIO_DESIGN_JSON_SYNTAX"],
    [" ", "AUDIO_DESIGN_BLANK_JSON"],
    [null, "AUDIO_DESIGN_UNAVAILABLE"],
    [JSON.stringify({ shots: rows }).replace('"intensity":', '"intensity":"high","intensity":'), "AUDIO_DESIGN_RAW_MISMATCH"],
    [JSON.stringify({ shots: rows, extra: true }), "AUDIO_DESIGN_SHOTS_INVALID"],
    [JSON.stringify({ shots: [] }), "AUDIO_DESIGN_SHOTS_INVALID"],
    [JSON.stringify({ shots: rows.slice(1) }), "AUDIO_DESIGN_SHOTS_INVALID"],
    [JSON.stringify({ shots: [rows[0], rows[0]] }), "AUDIO_DESIGN_FIELDS_INVALID"],
    [JSON.stringify({ shots: rows.slice().reverse() }), "AUDIO_DESIGN_FIELDS_INVALID"],
    [JSON.stringify({ shots: [{ ...rows[0], extra: 1 }, rows[1]] }), "AUDIO_DESIGN_FIELDS_INVALID"],
    [JSON.stringify({ shots: [{ ...rows[0], backgroundSound: { ...sound, extra: 1 } }, rows[1]] }), "AUDIO_DESIGN_FIELDS_INVALID"],
    [JSON.stringify({ shots: [{ ...rows[0], backgroundSoundString: " " }, rows[1]] }), "AUDIO_DESIGN_VALUE_INVALID"],
    [JSON.stringify({ shots: [{ ...rows[0], backgroundSound: { ...sound, intensity: "low/high" } }, rows[1]] }), "AUDIO_DESIGN_VALUE_INVALID"],
  ])("does not retry, review or save invalid audio (#%#)", async (content, expected) => {
    const dispose = install();
    const { fetchImpl, phase, saveCheckpoint, review } = fixture(content);
    const state = makeState();
    try { await expect(run(state, phase)).rejects.toThrow(expected); }
    finally { dispose(); }
    expect(state.shots).toEqual(makeState().shots);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(review).not.toHaveBeenCalled();
    expect(saveCheckpoint).not.toHaveBeenCalled();
  });

  it("stops before dispatch on invalid IDs or native template drift", async () => {
    const dispose = install();
    const { fetchImpl, audioDesign, phase } = fixture(null);
    try {
      for (const ids of [[], [""], ["A", "A"]]) await expect(run(makeState(ids), phase)).rejects.toThrow("AUDIO_DESIGN_ID_INVALID");
      audioDesign._buildPrompt = () => "changed";
      await expect(run(makeState(), phase)).rejects.toThrow("AUDIO_DESIGN_TEMPLATE_CHANGED");
      audioDesign._getSystemPrompt = () => "changed";
      await expect(run(makeState(), phase)).rejects.toThrow("AUDIO_DESIGN_TEMPLATE_CHANGED");
    } finally { dispose(); }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("isolates concurrent batches sharing an agent and keeps incompatible routes untouched", async () => {
    const dispose = install();
    const { fetchImpl, phase } = fixture(message => JSON.stringify({
      shots: message.includes("镜-03") ? rows : [design(message.includes("镜-A") ? "镜-A" : "镜-B")],
    }));
    try {
      const results = await Promise.all(["镜-A", "镜-B"].map(id => run(makeState([id]), phase)));
      expect(results).toMatchObject([{ shots: [design("镜-A")] }, { shots: [design("镜-B")] }]);
      await phase.execute(makeState());
    } finally { dispose(); }
    const restore = install({ ...metadata, characters: [{}] });
    try { await run(makeState(), phase); } finally { restore(); }
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    for (const [, init] of fetchImpl.mock.calls.slice(2)) {
      expect(JSON.parse(String(init?.body)).messages[1].content).toContain('"requiredArrays"');
    }
  });
});
