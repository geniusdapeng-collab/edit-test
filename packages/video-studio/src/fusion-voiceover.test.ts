import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { fusionVoiceovers, checkFusedVoiceovers } from "./fusion-voiceover.js";
import { singleShotRequest } from "./single-shot-fusion.js";
import { designControls } from "./design-evidence.js";
import { controlledHandoff, projectControlSources } from "./control-projection.js";

const { PromptFusionAgent } = createRequire(import.meta.url)(
  "../../../vendor/supermickey/hyperreality-system/engines/production-engine/agents/prompt-fusion-agent.js");
const line = "雨停了，听！";
function fixture(cast = false) {
  const shotId = "S01";
  const control = { shotId, line, cast, duration: 7, speech: "voiceover" as const,
    subject: cast ? "向导" : "伞", scene: "沿河的长廊", action: "一滴水滑落", sound: "水声，发声后安静" };
  const plan = { version: 1 as const, shots: [control] };
  const metadata = { brief: { duration: 7, videoModelId: "happywan" },
    pipelineRoute: { kind: "narrative" }, shotControlPlan: plan };
  const shot = { shotId, duration: control.duration, scene: control.scene, action: control.action,
    characters: cast ? ["lead"] : [], characterRef: cast ? "向导: PENDING_GENERATION" : "NONE",
    dialogueBlocks: [{ line, speaker: "旁白", type: "narration", emotion: "轻声", trigger: "水滴滑落" }],
    dialogue: "旁白|narration|轻声|" + line + "|LIP_SYNC:NO", dialogueText: line };
  const { guidance } = designControls(metadata, [shot])!;
  const verify = () => fusionVoiceovers(metadata, [shot], guidance)!;
  return { plan, metadata, shot, guidance, verify };
}

describe("explicit per-shot offscreen speech", () => {
  it.each([true, false])("locks only the exact spoken line and checks the original native envelope, cast=%s", async cast => {
    const { shot, plan, guidance, verify } = fixture(cast);
    const locked = verify();
    const agent = new PromptFusionAgent();
    let seen = false;
    agent._callLLM = (prompt: string, schema: Record<string, unknown>) => {
      const request = singleShotRequest(agent._getSystemPrompt() + "\n" + prompt, schema, false, guidance, locked);
      expect(request.schema).not.toHaveProperty("dialogue");
      expect(request.schema).toHaveProperty("character");
      expect(Object.hasOwn(request.schema, "portraits")).toBe(cast);
      const data = { ...Object.fromEntries(Object.keys(request.schema).map(k => [k, "光影与水声"])),
        shotId: shot.shotId, character: cast ? "向导站在屋檐下" : "无人物出场，水滴" };
      const unpack = (o: typeof data) => request.unpack({ success: true, data: o, content: JSON.stringify(o) });
      expect(() => unpack(Object.assign({}, data, { dialogue: "多说一句" }))).toThrow("FUSION_SINGLE_EXTRA_KEY");
      const fields = unpack(data).data.shots[0]!.fields;
      expect(Object.keys(fields)).toHaveLength(25);
      expect(fields.dialogue).toBe(line);
      if (!cast) expect(fields.portraits).toBe("NONE");
      const fused = { ...shot, ...fields, fields, dialogue: fields.dialogue };
      checkFusedVoiceovers(locked, [fused]);
      expect(() => checkFusedVoiceovers(locked, [{ ...fused, dialogue: line + "语气舒缓" }])).toThrow("DRIFT");
      expect(() => checkFusedVoiceovers(locked, [])).toThrow("COUNT");
      expect(() => checkFusedVoiceovers(locked, [fused, fused])).toThrow("DRIFT");
      const [projection] = projectControlSources(plan, [fused], false);
      expect(projection!.required.dialogue).toBe("仅画外旁白：「" + line + "」");
      expect(controlledHandoff(plan, [projection!.source])[0]!.dialogue).toEqual([{ text: line }]);
      seen = true;
      throw new Error("fixture complete");
    };
    await expect(agent._fuseSingleShot(shot, "9:16", [], {})).rejects.toThrow("fixture complete");
    expect(seen).toBe(true);
  });

  it.each(["speaker", "line", "duplicate", "lip", "picture", "cast", "timing", "wire", "extra"])(
    "blocks %s conflicts before dispatch", changed => {
      const { shot, verify } = fixture();
      if (changed === "speaker") shot.dialogueBlocks[0]!.speaker = "其他人";
      if (changed === "line") shot.dialogueBlocks[0]!.line += "再见";
      if (changed === "duplicate") shot.dialogueBlocks.push(shot.dialogueBlocks[0]!);
      if (changed === "lip") shot.dialogue = shot.dialogue.replace(":NO", ":YES");
      if (changed === "picture") shot.characterRef = "错误的演员";
      if (changed === "cast") shot.characters.push("other");
      if (changed === "timing") shot.duration++;
      if (changed === "wire") shot.dialogueText = "不同台词";
      if (changed === "extra") Object.assign(shot.dialogueBlocks[0]!, { text: "不同台词" });
      expect(verify).toThrow("FUSION_VOICEOVER_SOURCE");
    });
  it("leaves other routes, implicit voice and sync dialogue untouched", () => {
    const { metadata, verify } = fixture(true);
    metadata.pipelineRoute.kind = "marketing";
    expect(verify()).toBeUndefined();
    metadata.pipelineRoute.kind = "narrative";
    Object.assign(metadata.shotControlPlan.shots[0]!, { speech: "sync" });
    expect(verify()).toBeUndefined();
    Reflect.deleteProperty(metadata.shotControlPlan.shots[0]!, "speech");
    expect(verify()).toBeUndefined();
  });
});
