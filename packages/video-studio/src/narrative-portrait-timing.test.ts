import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { NarrativePortraitTiming } from "./narrative-portrait.js";
import { assertNarrativeRhythm } from "./narrative-timing.js";
import { REQUIRED_ANGLES } from "./portrait-runtime.js";
import { installVendorDurationProjectionBridge, withVendorDurationProjectionScope, type DurationProjectionEvent } from "./vendor-compat.js";

const vendor = createRequire(import.meta.url);
const { ScriptGenerator } = vendor("../../../vendor/supermickey/hyperreality-system/engines/script-engine/core/script-generator.js");
const { ProductionEngine } = vendor("../../../vendor/supermickey/hyperreality-system/engines/production-engine/production-engine.js");
const { ShotNormalizer } = vendor("../../../vendor/supermickey/hyperreality-system/engines/production-engine/utils/shot-normalizer.js");
const { Phase3PromptFusion } = vendor("../../../vendor/supermickey/hyperreality-system/engines/production-engine/phases/phase-3-prompt-fusion.js");
const { DurationConstraintManager } = vendor("../../../vendor/supermickey/hyperreality-system/engines/duration-constraint/duration-constraint-manager.js");
const seconds = [5, 7, 8, 6, 4];
const actor = { id: "actor", name: "示例甲" };
const file = (path: string) => ({ path, realPath: path, sha256: "1".repeat(64), bytes: 2048 });
const profile = file("/fixture/profile");

function fixture() {
  const scenes = seconds.map((duration, i) => ({
    id: i === 0 ? "opening" : i === seconds.length - 1 ? "ending" : "scene-" + i,
    duration, purpose: i === 1 ? "启程。全片无台词，只有脚步声。" : "脚步停住",
    actions: [{ actorId: i ? actor.id : "$scene", description: i ? "示例甲看向水面" : "水滴落下" }],
  }));
  const contract = { cast: { characters: [{ ...actor, builtinCharacterSource: {
    profileSha256: profile.sha256, profilePath: profile.path } }] }, scenes };
  const timing = new NarrativePortraitTiming(() => contract, {
    manifestPath: "/fixture/manifest", manifestSha256: "e".repeat(64),
    realPersonConsent: { schemaVersion: "workloom.real-portrait-consent/v1", taskId: "offline", tenantId: "test",
      workspaceId: "test", modelId: "happywan", purpose: "video-reference-only", ownerStatement: "仅离线单元测试" },
    approvedSelection: { schemaVersion: "workloom.portrait-reuse-selection/v1", rawIntent: "单人叙事",
      selectedVersion: 1, expectedPortraits: 4, selectedAt: "2026-12-16T00:00:00Z" },
    characters: [{ ...actor, version: 1, authorization: { status: "real-authorized" }, profile,
      files: Object.fromEntries(REQUIRED_ANGLES.map(angle => [angle, file("/fixture/" + angle)])) }],
  });
  const plan = scenes.map((s, i) => ({ sceneId: s.id, sequence: i + 1, duration: s.duration,
    audioRequirements: "水声，无对白、无人声、无音乐", dialogue: "" }));
  const prd = { scenePlan: { scenes: plan } };
  const bind = () => timing.bindApprovedPortraitSpeech(prd, { approved: true, prd, suggestions: [] }, "单人叙事");
  const script = { meta: {}, voice_system: { global_voice_policy: "no_speech", voice_profiles: [] },
    structure: { scenes: scenes.map(({ id, duration }, i) => {
      const start = seconds.slice(0, i).reduce((a, b) => a + b, 0);
      return { scene_id: "S" + i, source_scene_id: id, characters: i ? [actor.id] : [],
        timing: { start, duration, end: start + duration }, dialogue: { has_dialogue: false, lines: [], blocks: [] } };
    }) } };
  return { timing, scenes, plan, prd, bind, script };
}

describe("真人叙事的已审声音与逐镜节奏", () => {
  it("在同一个投影作用域内收到 G4 后启用原生零对白核验，保持剧本和制作归一节奏", async () => {
    const { timing, bind, script } = fixture();
    const events: DurationProjectionEvent[] = [];
    const restore = installVendorDurationProjectionBridge();
    try {
      await withVendorDurationProjectionScope({ narrativeTiming: timing, minShotSeconds: 2, maxShotSeconds: 45,
        onEvent: e => events.push(e) }, async () => {
        const generator = Object.create(ScriptGenerator.prototype);
        expect(timing.approvedNoDialogue).toBe(false);
        bind();
        expect(timing.approvedNoDialogue).toBe(true);
        const args = { metadata: { target_duration: 30, characters: [actor] } };
        const blueprint = generator._parseLLMResponse(JSON.stringify(script), args);
        const engine = Object.create(ProductionEngine.prototype);
        engine.shotNormalizer = new ShotNormalizer({});
        const adapted = { scenes: blueprint.structure.scenes, config: { target_duration: 30 } };
        const { shots } = engine._extractScenes(adapted);
        for (const shot of shots) shot.dialogue = "无台词。";
        await Phase3PromptFusion.prototype._checkDialogueTiming.call({ log: () => undefined }, shots, adapted);
        new DurationConstraintManager().constrain(blueprint.structure.scenes, { targetDuration: 30 });
        expect(events.map(e => e.source)).toEqual(["script-generator", "production-engine.normalize", "phase-3", "dcm.constrain"]);
        for (const event of events) {
          expect(event.shots.map(s => s.seconds)).toEqual(seconds);
          expect(event.shots.map(s => s.voiceFloorSeconds)).toEqual([0, 0, 0, 0, 0]);
        }
        script.structure.scenes[0]!.dialogue.has_dialogue = true;
        expect(() => generator._parseLLMResponse(JSON.stringify(script), args)).toThrow(/零对白/);
        expect(() => engine._normalizeDurations([{ shotId: "S0", duration: 5, dialogue: "我回来了。" }], 5)).toThrow(/SPEECH_CONFLICT/);
      });
    } finally { restore(); }
  });

  it.each([
    "结尾以克制的停顿把热望留给观众，不做任何字幕卡或旁白。",
    "全片不加字幕、旁白和对白。",
    "不出现标题卡及画外音。只留山风。",
    "禁止任何旁白、画外音或可辨识人声。",
    "本场无人物声、无器物声、无人声。",
    "无对白、无旁白、无人声，字幕与配乐仅在后期另列。",
    "不做人声模仿。",
    "不做任何画外应答或背景人声。",
  ])("完整否定列表不产生发声要求 %s", purpose => {
    const { timing, scenes, plan, bind } = fixture();
    scenes.at(-1)!.purpose = purpose;
    plan[0]!.audioRequirements = "风声为底，本场无人物声、无器物声、无人声";
    bind();
    expect(timing.approvedNoDialogue).toBe(true);
    expect(scenes.at(-1)!.purpose).toBe(purpose);
  });

  it("names the field that triggered a speech-conflict rejection", () => {
    const { timing, scenes, plan, bind } = fixture();
    scenes.at(-1)!.purpose = "不做字幕卡，但保留对白。";
    expect(bind).toThrow("触发字段：scenes[4].purpose");
    plan[0]!.audioRequirements = "无对白，但加一段旁白";
    scenes.at(-1)!.purpose = "正常";
    expect(bind).toThrow("触发字段：scenePlan.scenes.audioRequirements[0]");
    expect(timing.approvedNoDialogue).toBe(false);
  });

  it.each([
    "不做任何字幕卡或旁白，随后他开口说出原句。",
    "不做字幕卡或旁白，但保留对白。",
    "不做字幕卡或加一段旁白。",
    "不做任何字幕卡、旁白：我回来了。",
    "无对白、旁白由主角朗读。",
    "无台词，随后说：“我回来了。”",
    "不做任何字幕卡或旁白以外的配音。",
    "不做旁白解释，切入一段画外音。",
  ])("否定句不能掩盖同句或下一句中的真实发声 %s", purpose => {
    const { timing, scenes, bind } = fixture();
    scenes.at(-1)!.purpose = purpose;
    expect(bind).toThrow(/SPEECH_CONFLICT/);
    expect(timing.approvedNoDialogue).toBe(false);
  });

  it.each(["sceneId", "sequence", "duration", "missing", "alias", "actions", "audio", "customer", "regeneration", "identity"])(
    "拒绝不一致或缺失的授权 %s", problem => {
      const { timing, scenes, plan, bind, prd } = fixture();
      if (problem === "sceneId") plan[0]!.sceneId = "ending";
      if (problem === "sequence") plan[0]!.sequence = 2;
      if (problem === "duration") plan[0]!.duration = 7;
      if (problem === "missing") Reflect.deleteProperty(plan[0]!, "dialogue");
      if (problem === "alias") Object.assign(plan[0]!, { voice_over: "我回来了" });
      if (problem === "actions") scenes[1]!.actions[0]!.description = "示例甲低声说：“我回来了。”";
      if (problem === "audio") plan[0]!.audioRequirements = "水声，无对白，但加一段旁白";
      const attempt = ["regeneration", "identity", "customer"].includes(problem) ? () => timing.bindApprovedPortraitSpeech(prd, {
        approved: true, prd: problem === "identity" ? structuredClone(prd) : prd,
        suggestions: problem === "regeneration" ? ["修改"] : [],
      }, problem === "customer" ? "保留原话，一字不改地说出“我回来了”" : "") : bind;
      expect(attempt).toThrow(/SPEECH_CONFLICT/);
      expect(timing.approvedNoDialogue).toBe(false);
    });

  it("保留正式台词的语速下限，审批拒绝不产生无人声许可", async () => {
    const { timing, scenes, plan, prd, bind, script } = fixture();
    timing.bindApprovedPortraitSpeech(prd, { approved: false, prd }, "");
    expect(timing.approvedNoDialogue).toBe(false);
    const text = "这段台词要逐字念完再停下来听听风里传来的动静。";
    scenes[1]!.purpose = "示例甲说出原句";
    plan[1]!.dialogue = text;
    plan[1]!.audioRequirements = "同期人声";
    bind();
    expect(timing.approvedNoDialogue).toBe(false);
    Object.assign(script.structure.scenes[1]!, { dialogue: { has_dialogue: true, lines: [{ text }] } });
    const events: DurationProjectionEvent[] = [];
    const restore = installVendorDurationProjectionBridge();
    try {
      await withVendorDurationProjectionScope({ narrativeTiming: timing, minShotSeconds: 2, maxShotSeconds: 45,
        onEvent: e => events.push(e) }, () => {
        ScriptGenerator.prototype._enforceTargetDuration(script, 30);
      });
      expect(events[0]!.shots[1]!.voiceFloorSeconds).toBeGreaterThan(0);
    } finally { restore(); }
  });

  it("用原生作品校验拦截五镜等长，保留两镜同长与正常的非均分节奏", () => {
    const shots = (values: number[]) => values.map((duration, i) => ({ shotId: "S" + i, duration }));
    expect(() => assertNarrativeRhythm(shots([6, 6, 6, 6, 6]))).toThrow(/全部5个镜头时长相同/);
    expect(() => assertNarrativeRhythm(shots(seconds))).not.toThrow();
    expect(() => assertNarrativeRhythm(shots([6, 6]))).not.toThrow();
    expect(() => assertNarrativeRhythm(shots([6, 0, 6]))).toThrow(/DURATION/);
  });
});
