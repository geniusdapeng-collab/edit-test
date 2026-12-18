import { createRequire } from "node:module";
import { it, expect, vi } from "vitest";
import { bindFusionStop, bindSingleShotFusion } from "./single-shot-fusion.js";
import { designControls } from "./design-evidence.js";
import { bindSilentNarrativeFusion } from "./silent-fusion.js";
import { bindNoCastFusion } from "./no-cast-projection.js";
import { bindNarrativeFusionCamera } from "./narrative-camera-plan.js";

const { PromptFusionAgent } = createRequire(import.meta.url)(
  "../../../vendor/supermickey/hyperreality-system/engines/production-engine/agents/prompt-fusion-agent.js",
);
const shot = { shotId: "S1", scene: "山坡", duration: 5, action: "小鹿回头", sceneType: "conflict" };
const fixed = { ...shot, subject: "梅花鹿", cast: false, line: null, camera: "固定机位", lighting: "左侧逆光" };
const { sceneType: _kind, ...draft } = fixed;

it.each(["silent", "normal", "partial", "extra", "wrong-id"])(
  "binds decisions before native serial fusion and prevents length refills: %s",
  async (mode) => {
    const metadata = {
      pipelineRoute: { kind: "narrative" },
      builtinCharacterSelection: { mode: "none" },
      characters: [],
      brief: { character: "none", videoModelId: "happywan" },
      shotControlPlan: { version: 1, shots: [draft] },
    };
    const view = Object.create(new PromptFusionAgent());
    const guidance = designControls(metadata, [shot])!.guidance;
    if (mode === "silent") {
      bindSilentNarrativeFusion(view);
      bindNoCastFusion(view, metadata);
      bindNarrativeFusionCamera(view, [shot]);
    }
    const send = vi.fn().mockImplementation(async (_prompt: string, schema: Record<string, unknown>) => {
      const data: Record<string, string> = Object.fromEntries(
        Object.keys(schema).map((k) => [
          k,
          k === "shotId"
            ? String(schema.shotId)
            : k === "character"
              ? "无人物出场，梅花鹿"
              : k === "dialogue"
                ? "无台词"
                : ["portraits", "costume", "makeup"].includes(k)
                  ? "无角色出场，不适用"
                  : "保留林间自然细节",
        ]),
      );
      if (mode === "extra") data.action = "错误覆盖";
      if (mode === "partial" && Object.keys(data).length > 2) delete data.composition;
      return { success: true, content: JSON.stringify(data), data };
    });
    if (mode === "wrong-id") guidance.clear();
    view._getLLMEngine = () => ({ reasonStructured: send });
    bindSingleShotFusion(view, mode === "silent", guidance);
    bindFusionStop(view, true);
    const result = view.process(structuredClone([shot]), {});
    if (mode === "extra" || mode === "wrong-id") {
      await expect(result).rejects.toThrow(/FUSION_SINGLE|FUSION_SHOT/);
      expect(send).toHaveBeenCalledTimes(mode === "extra" ? 1 : 0);
      return;
    }
    const actual = await result;
    expect(actual.shots[0].fields).toMatchObject({
      scene: "山坡",
      action: "小鹿回头",
      camera_movement: "固定机位",
      lighting: "左侧逆光",
    });
    expect(Object.keys(actual.shots[0].fields)).toHaveLength(25);
    expect(send).toHaveBeenCalledTimes(mode === "partial" ? 2 : 1);
    if (mode === "partial") expect(Object.keys(send.mock.calls[1]![1])).toEqual(["shotId", "composition"]);
    for (const [text, shape] of send.mock.calls) {
      expect(text).not.toMatch(/scene≥120|lighting ≥ 100/);
      expect(text).toContain("小鹿回头");
      for (const k of ["action", "scene", "lighting", "timeline", "camera_movement"])
        expect(shape).not.toHaveProperty(k);
    }
  },
);
