import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withRequirementContractScope } from "./requirement-contract-bridge.js";
import { NarrativePortraitTiming } from "./narrative-portrait.js";
import type { ArchivedPortraitCharacters } from "./portrait-runtime.js";
import { resolveSpeechDirection } from "./speech-direction.js";
import { installVendorDurationProjectionBridge, withVendorDurationProjectionScope } from "./vendor-compat.js";

const native = createRequire(import.meta.url);
const { ScriptGenerator } = native("../../../vendor/supermickey/hyperreality-system/engines/script-engine/core/script-generator.js");
const { ScriptBlueprintAdapter } = native("../../../vendor/supermickey/hyperreality-system/engines/script-engine/core/adapter.js");
const { ProductionEngine } = native("../../../vendor/supermickey/hyperreality-system/engines/production-engine/production-engine.js");
const { ShotNormalizer } = native("../../../vendor/supermickey/hyperreality-system/engines/production-engine/utils/shot-normalizer.js");
const template = { structure: { acts: [] } };
const actor = { id: "actor-a", name: "甲", builtinCharacterSource: { profilePath: "sample", profileSha256: "fixture" } };
const archive = {
  characters: [{ ...actor, version: 2, authorization: { status: "real-authorized" },
    profile: { path: "sample", sha256: "fixture" }, files: { front: {}, threeQuarter: {}, closeup: {}, side: {} } }],
  realPersonConsent: { modelId: "happywan" }, approvedSelection: { selectedVersion: 2, expectedPortraits: 4 },
} as unknown as ArchivedPortraitCharacters;

function fixture() {
  const shots = ["先听风。", "树梢还挂着雪。", "听，水声。", "天光落在水里。"].map((line, i) => ({
    shotId: "S0" + (i + 1), duration: [9, 7, 5, 9][i]!, subject: i ? "树" : "甲", cast: i === 0,
    scene: "冬日河岸", action: i ? "树枝晃动" : "甲抬手", speech: "voiceover", line,
  }));
  const metadata = { pipelineRoute: { kind: "narrative" }, brief: { videoModelId: "happywan", duration: "30" },
    characters: [actor], shotControlPlan: { version: 1, shots } };
  const scenes = shots.map((s, i) => ({
    id: ["opening", "scene-1", "scene-2", "ending"][i], duration: s.duration, purpose: s.action,
    actions: [{ actorId: s.cast ? actor.id : "$scene", description: s.action }],
  }));
  const script = { meta: { title: "河岸" },
    structure: { scenes: shots.map(({ shotId, line, duration, cast, action }, i) => {
      const start = shots.slice(0, i).reduce((sum, item) => sum + item.duration, 0);
      const speaker = i === 2 ? "旁白" : actor.id;
      const emotion = ["warmly", "softly", "quietly", "calmly"][i]!;
      return { scene_id: shotId, source_scene_id: scenes[i]!.id, timing: { start, duration, end: start + duration },
        scene_type: ["opening", "establishing", "emotional_climax", "resolution"][i], characters: cast ? [actor.id] : [],
        dialogue: { has_dialogue: true, lines: [{ speaker, text: line, emotion }],
          blocks: [{ speaker, line, emotion, type: "monologue", trigger: action, manner: "画外音" }] } };
    }) } };
  const intent = { metadata: { characters: [actor], title: "河岸", target_duration: 30,
    _prd: { scenePlan: { scenes: scenes.map((s, i) => ({ sceneId: s.id, dialogue: shots[i]!.line })) } } },
    parsed: { primary_mode: "dramatic" }, constraints: {} };
  const generate = vi.fn(async (_prompt: string) => ({ success: true, content: JSON.stringify(script) }));
  const generator = Object.assign(Object.create(ScriptGenerator.prototype), { config: { timeout: 5000 }, llmEngine: { generate } });
  const engine = Object.assign(Object.create(ProductionEngine.prototype), { shotNormalizer: new ShotNormalizer({}) });
  const timing = new NarrativePortraitTiming(() => ({ scenes, cast: { characters: [actor] } }), archive);
  const run = <T>(operation: () => T | Promise<T>) => withVendorDurationProjectionScope({
    narrativeTiming: timing, speechDirection: resolveSpeechDirection({}), minShotSeconds: 2, maxShotSeconds: 45,
  }, () => withRequirementContractScope(metadata, operation));
  const create = async () => new ScriptBlueprintAdapter().adapt(await generator.generate(intent, template));
  return { run, generate, create, script, shots, engine, metadata, intent };
}

let restore: () => void;
beforeEach(() => { restore = installVendorDurationProjectionBridge(); });
afterEach(() => { vi.useRealTimers(); restore(); });

describe("explicit narrative voiceover", () => {
  it.each(["both", "blocks", "lines"])("keeps original speech with %s through the native writer, adapter and extractor", async mode => {
    const f = fixture();
    const dialogue = f.script.structure.scenes[0]!.dialogue;
    if (mode === "blocks") dialogue.lines = [];
    if (mode === "lines") dialogue.blocks = [];
    const original = structuredClone(f.script);
    await f.run(async () => {
      const blueprint = await f.create();
      const { shots } = f.engine._extractScenes(blueprint);
      for (const [i, shot] of f.shots.entries()) {
        const { line, shotId, duration, cast } = shot;
        const emotion = ["warmly", "softly", "quietly", "calmly"][i];
        const role = { speaker: "旁白", type: "narration", emotion };
        expect(blueprint.scenes[i].dialogue).toMatchObject({ has_dialogue: true,
          lines: [{ ...role, text: line }], blocks: [{ ...role, line }] });
        expect(blueprint.dialogues[i]).toMatchObject({ ...role, text: line });
        expect(shots[i]).toMatchObject({ shotId, duration, characters: cast ? [actor.id] : [], dialogueText: line,
          dialogueBlocks: [{ ...role, line }], dialogue: "旁白|narration|" + emotion + "|" + line + "|LIP_SYNC:NO" });
      }
      expect(f.engine._normalizeDurations(shots, 30)).toEqual(shots);
    });
    expect(f.generate).toHaveBeenCalledOnce();
    const [prompt] = f.generate.mock.calls[0]!;
    expect(prompt).toContain("lines[0].text");
    expect(prompt).toContain("blocks[0].line");
    expect(prompt).toContain('speaker="旁白"');
    for (const { shotId, line } of f.shots) expect(prompt).toContain(JSON.stringify({ shotId, line }));
    expect(f.script).toEqual(original);
  });

  it("uses this run's G3 cast only when host characters are absent", async () => {
    const f = fixture();
    Reflect.deleteProperty(f.metadata, "characters");
    Object.assign(f.metadata, { _workloomRequirementContract: { cast: { characters: [actor] } } });
    await f.run(async () => {
      const { shots } = f.engine._extractScenes(await f.create());
      expect(shots.every((s: { dialogue: string }) => s.dialogue.endsWith("LIP_SYNC:NO"))).toBe(true);
    });
  });

  it.each(["line", "block", "alias", "null-alias", "duplicate", "speaker", "stray", "silent", "empty", "transport", "syntax", "duplicate-key", "no-cast"])(
    "stops after a single request on %s conflict", async issue => {
      const f = fixture();
      const scene = f.script.structure.scenes[2]!, d = scene.dialogue;
      if (issue === "line") d.lines[0]!.text += "又一句";
      if (issue === "block") d.blocks[0]!.line += "又一句";
      if (issue === "alias") Object.assign(d.blocks[0]!, { text: "额外台词" });
      if (issue === "null-alias") Object.assign(d.blocks[0]!, { text: null });
      if (issue === "duplicate") d.blocks.push({ ...d.blocks[0]! });
      if (issue === "speaker") d.lines[0]!.speaker = "未知演员";
      if (issue === "no-cast") {
        f.metadata.characters = [];
        Object.assign(f.metadata, { _workloomRequirementContract: { cast: { characters: [actor] } } });
      }
      if (issue === "stray") Object.assign(scene, { narration: "额外台词" });
      if (issue === "silent") d.has_dialogue = false;
      if (issue === "empty") { d.lines = []; d.blocks = []; }
      if (issue === "transport") f.generate.mockRejectedValue(new Error("request failed"));
      if (issue === "syntax") f.generate.mockResolvedValue({ success: true, content: "{" });
      if (issue === "duplicate-key") f.generate.mockResolvedValue({ success: true,
        content: JSON.stringify(f.script).replace('"speaker":', '"speaker":"unknown","speaker":') });
      vi.useFakeTimers();
      const rejected = expect(f.run(f.create)).rejects.toThrow(
        issue === "transport" ? /request failed/ : issue === "syntax" ? /SCRIPT_MODEL_JSON_INVALID/ : /CONTROL_VOICEOVER/);
      await vi.runAllTimersAsync();
      await rejected;
      expect(f.generate).toHaveBeenCalledOnce();
    });

  it.each(["wire", "block", "text", "source", "emotion"])("rejects %s drift without partially rewriting extracted shots", async issue => {
    const f = fixture();
    await f.run(async () => {
      const blueprint = await f.create();
      const normalize = f.engine._normalizeDurations;
      f.engine._normalizeDurations = (rows: unknown[]) => rows;
      const { shots } = f.engine._extractScenes(blueprint);
      const shot = shots.at(-1);
      if (issue === "wire") shot.dialogue += "|其他";
      if (issue === "source") shot._blueprint.scenes.at(-1).dialogue.lines[0].text = "其他";
      if (issue === "block") shot.dialogueBlocks[0].line = "其他";
      if (issue === "text") shot.dialogueText = "其他";
      if (issue === "emotion") shot.dialogueBlocks[0].emotion += "|其他";
      const original = structuredClone(shots);
      expect(() => normalize(shots, 30)).toThrow("CONTROL_VOICEOVER");
      expect(shots).toEqual(original);
    });
  });
  it("does not change sync dialogue in a mixed plan", async () => {
    const f = fixture();
    f.shots[0]!.speech = "sync";
    await f.run(async () => {
      const { shots } = f.engine._extractScenes(await f.create());
      expect(shots[0].dialogue).toBe(actor.id + "|monologue|warmly|" + f.shots[0]!.line + "|LIP_SYNC:YES");
      expect(shots[1].dialogue).toMatch(/\|LIP_SYNC:NO$/);
      expect(f.generate.mock.calls[0]![0]).not.toContain(JSON.stringify({ shotId: "S01", line: f.shots[0]!.line }));
    });
  });
});
