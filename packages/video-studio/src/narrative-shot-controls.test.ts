import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withRequirementContractScope } from "./requirement-contract-bridge.js";
import { NarrativeTiming } from "./narrative-timing.js";
import { narrativeShotControls } from "./narrative-shot-controls.js";
import { resolveSpeechDirection } from "./speech-direction.js";
import { installVendorDurationProjectionBridge, withVendorDurationProjectionScope, type DurationProjectionEvent } from "./vendor-compat.js";

const native = createRequire(import.meta.url);
const { ScriptGenerator } = native("../../../vendor/supermickey/hyperreality-system/engines/script-engine/core/script-generator.js");
const { ProductionEngine } = native("../../../vendor/supermickey/hyperreality-system/engines/production-engine/production-engine.js");
const { ShotNormalizer } = native("../../../vendor/supermickey/hyperreality-system/engines/production-engine/utils/shot-normalizer.js");
const { DurationConstraintManager } = native("../../../vendor/supermickey/hyperreality-system/engines/duration-constraint/duration-constraint-manager.js");

const template = { structure: { acts: [] } };
function fixture() {
  const shots = ["A.7", "Z-1", "A_03"].map((shotId, i) => ({
    shotId, sceneId: "拍摄地", duration: [4, 9, 7][i]!, subject: "纸船", scene: "溪边", action: "纸船顺水而下",
    cast: false, line: null,
  }));
  const metadata = { pipelineRoute: { kind: "narrative" }, brief: { videoModelId: "happywan", duration: "20" },
    shotControlPlan: { version: 1, shots } };
  const scenes = shots.map(({ duration, action }, i) => ({
    id: ["opening", "scene-1", "ending"][i]!, duration, purpose: action, actions: [{ description: action }],
  }));
  const script = { meta: { title: "纸船", scenes_count: shots.length },
    voice_system: { global_voice_policy: "no_speech", voice_profiles: [] },
    structure: { scenes: shots.map(({ shotId, duration }, i) => {
      const start = shots.slice(0, i).reduce((sum, s) => sum + s.duration, 0);
      return { scene_id: shotId, source_scene_id: scenes[i]!.id, timing: { start, duration, end: start + duration },
        scene_type: ["opening", "emotional_climax", "resolution"][i], characters: [],
        dialogue: { has_dialogue: false, lines: [], blocks: [] } };
    }) } };
  const intent = { metadata: { title: "纸船", target_duration: 20, _originalStoryText: "保留故事正文\n场景数量建议 5-7 个" },
    parsed: { primary_mode: "dramatic" }, constraints: {} };
  const generate = vi.fn(async (_prompt: string, _request: { systemPrompt: string }) => ({
    success: true, content: JSON.stringify(script),
  }));
  const generator = Object.assign(Object.create(ScriptGenerator.prototype), { config: { timeout: 5000 }, llmEngine: { generate } });
  const timing = new NarrativeTiming(() => ({ scenes }));
  const ids = shots.map(s => s.shotId);
  const events: DurationProjectionEvent[] = [];
  const run = <T>(operation: () => T | Promise<T>, silent = true) =>
    withVendorDurationProjectionScope({ narrativeTiming: timing, minShotSeconds: 2, maxShotSeconds: 45,
      ...(silent ? { speechPolicy: "none" } : { speechDirection: resolveSpeechDirection({}) }),
      onEvent: event => events.push(event) }, () => withRequirementContractScope(metadata, operation));
  return { shots, metadata, scenes, script, intent, generate, generator, timing, ids, run, events };
}

let restore: () => void;
beforeEach(() => { restore = installVendorDurationProjectionBridge(); });
afterEach(() => { restore(); });

describe("selected narrative cuts", () => {
  it.each([true, false])("keeps the selected cut IDs, order and exact intervals through native production (silent=%s)", async silent => {
    const f = fixture();
    const expected = structuredClone(f.script.structure.scenes);
    await f.run(async () => {
      const blueprint = await f.generator.generate(f.intent, template);
      expect(f.generate).toHaveBeenCalledOnce();
      const [prompt, request] = f.generate.mock.calls[0]!;
      expect(prompt).toContain(f.intent.metadata._originalStoryText);
      expect(prompt).not.toContain("拍摄地");
      expect(prompt).toContain("必须恰好有 3 项");
      expect(prompt).not.toMatch(/允许按动作拆镜|自主决定镜数|无所谓的场景就合并|全场最长|按内容重要性/);
      expect(request.systemPrompt).toContain("逐镜精控");
      expect(request.systemPrompt).not.toContain("场景时长按情感权重分配");
      for (const { scene_id, source_scene_id, timing } of expected) {
        expect(prompt).toContain(JSON.stringify({ scene_id, source_scene_id, timing }));
      }
      const engine = Object.create(ProductionEngine.prototype);
      engine.shotNormalizer = new ShotNormalizer({});
      const { shots } = engine._extractScenes({ scenes: blueprint.structure.scenes, config: { target_duration: 20 } });
      new DurationConstraintManager().constrain(blueprint.structure.scenes, { targetDuration: 20 });
      expect(shots.map((s: { shotId: string }) => s.shotId)).toEqual(f.ids);
      expect(f.events.map(event => event.source)).toEqual(["script-generator", "production-engine.normalize", "dcm.constrain"]);
      for (const event of f.events) expect(event.shots).toMatchObject(expected.map(({ scene_id, source_scene_id, timing }) => ({
        shotId: scene_id, sourceSceneId: source_scene_id, seconds: timing.duration, startSeconds: timing.start, endSeconds: timing.end,
      })));
    }, silent);
  });

  it.each(["extra", "missing", "alias", "id", "source", "order", "start", "duration", "end", "top-level", "no-timing"])(
    "rejects %s on the native writer path before changing any shot", async issue => {
      const f = fixture(), rows = f.script.structure.scenes;
      const item = rows[1]!;
      if (issue === "extra") rows.push({ ...item, scene_id: "split" });
      if (issue === "missing") rows.pop();
      if (issue === "alias") Object.assign(item, { shot_id: "changed" });
      if (issue === "id") item.scene_id = "Z-2";
      if (issue === "source") item.source_scene_id = "opening";
      if (issue === "order") rows.reverse();
      if (issue === "start" || issue === "duration" || issue === "end") item.timing[issue]++;
      if (issue === "top-level") Object.assign(item, { duration: 8 });
      if (issue === "no-timing") Reflect.deleteProperty(item, "timing");
      const before = structuredClone(rows);
      await f.run(() => {
        expect(() => f.generator._enforceTargetDuration(f.script, 20)).toThrow("CONTROL_SHOT_");
        expect(rows).toEqual(before);
        expect(f.events).toHaveLength(0);
        expect(f.timing.singleSceneDuration(f.ids[0]!)).toBeUndefined();
      });
    });

  it("prevents later normalization from reallocating seconds or accepting a reorder", async () => {
    const f = fixture();
    await f.run(() => {
      f.generator._enforceTargetDuration(f.script, 20);
      const values = f.shots.map(({ shotId, duration }) => ({ shotId, duration }));
      const normalize = ProductionEngine.prototype._normalizeDurations;
      const reordered = [...values].reverse();
      expect(() => normalize(reordered, 20)).toThrow("CONTROL_SHOT_ORDER");
      expect(() => normalize(values, 19)).toThrow("CONTROL_SHOT_DURATION");
      expect(() => normalize(values.map(s => ({ ...s, duration: 2 * s.duration })), 20)).toThrow("CONTROL_SHOT_DURATION");
      expect(values.map(item => item.duration)).toEqual([4, 9, 7]);
    });
  });

  it("rejects impossible voice floors instead of temporarily ignoring them to make the cut fit", async () => {
    const f = fixture();
    const rows = f.script.structure.scenes;
    Object.assign(rows[0]!, { dialogue: { has_dialogue: true, lines: [{ text: "长句".repeat(180) }] } });
    const before = structuredClone(rows);
    await f.run(() => {
      expect(() => f.generator._enforceTargetDuration(f.script, 20)).toThrow("DURATION_PROJECTION_INFEASIBLE");
      expect(rows).toEqual(before);
      expect(f.events.map(event => event.kind)).toEqual(["infeasible"]);
    }, false);
  });

  it.each(["count", "duration", "target", "limits", "template"])("rejects %s mismatch before writer transport", async issue => {
    const f = fixture();
    if (issue === "count") f.scenes.splice(1, 1);
    if (issue === "duration") f.scenes[0]!.duration++;
    if (issue === "target") f.intent.metadata.target_duration++;
    if (issue === "template") f.intent.metadata._originalStoryText += "\n□ climax 场景时长是否全场最长？";
    await f.run(() => {
      expect(() => issue === "limits" ? f.timing.prompt("unreachable", 5, 45)
        : f.generator._buildGenerationPrompt(f.intent, template)).toThrow(/CONTROL_SHOT_|DURATION_PROMPT/);
      expect(f.generate).not.toHaveBeenCalled();
    });
  });

  it("keeps automatic splits independent of a concurrent explicit plan", async () => {
    const f = fixture();
    const free = new NarrativeTiming(() => ({ scenes: f.scenes }));
    const [controlled, automatic] = await Promise.all([
      f.run(async () => { await Promise.resolve(); return f.generator._buildGenerationPrompt(f.intent, template); }),
      withRequirementContractScope({ ...f.metadata, shotControlPlan: undefined }, () =>
        withVendorDurationProjectionScope({ narrativeTiming: free }, async () => {
          await Promise.resolve();
          const result = f.generator._buildGenerationPrompt(f.intent, template);
          const rows = [...f.script.structure.scenes];
          rows.splice(1, 0, { ...rows[1]!, scene_id: "extra" });
          free.link(rows, rows.map(shot => shot.scene_id));
          expect(free.describe("extra", 4, 8).sourceSceneId).toBe("scene-1");
          expect(free.singleSceneDuration("extra")).toBeUndefined();
          return result;
        })),
    ]);
    expect(controlled).toContain("逐镜精控");
    expect(automatic).toContain("自主决定镜数");
    expect(automatic).toContain("允许按动作拆镜");
    expect(automatic).not.toContain("逐镜精控");
  });

  it("leaves unrelated routes, deployments and missing plans unbound", () => {
    const { metadata } = fixture();
    expect(narrativeShotControls({ ...metadata, pipelineRoute: { kind: "marketing" } })).toBeUndefined();
    expect(narrativeShotControls({ ...metadata, brief: { videoModelId: "other" } })).toBeUndefined();
    expect(narrativeShotControls({ ...metadata, shotControlPlan: undefined })).toBeUndefined();
    expect(() => narrativeShotControls({ ...metadata, shotControlPlan: null })).toThrow("CONTROL_INPUT");
  });
});
