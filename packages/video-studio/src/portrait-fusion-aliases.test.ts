import { withRequirementContractScope } from "./requirement-contract-bridge.js";
import { NarrativePortraitTiming } from "./narrative-portrait.js";
import { resolveSpeechDirection } from "./speech-direction.js";
import { installVendorFieldQualityBridge, withVendorDurationProjectionScope } from "./vendor-compat.js";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { bindPortraitFusionAliases, portraitRepairAliases, projectPortraitFusionAliases } from "./portrait-fusion-aliases.js";
import { controlledCompile, controlledHandoff, controlReceipt, projectControlSources } from "./control-projection.js";
import { compilePromptShot, type PromptCompileOptions, type PromptCompileShot } from "./prompt-compiler.js";
import { promptFieldPolicy, samePromptContractBinding, SHOT_FIELD_SCHEMA_V2 } from "./prompt-contract.js";

const require = createRequire(import.meta.url);
const base = "../../../vendor/supermickey/hyperreality-system/engines/production-engine/";
const { PromptFusionAgent } = require(base + "agents/prompt-fusion-agent.js");
const { explicitlyUnoccupied } = require(base + "../field-quality/field-check-agent.js");
const { ProductionEngine } = require(base + "production-engine.js");
type Row = Record<string, unknown>;
const keys = promptFieldPolicy(SHOT_FIELD_SCHEMA_V2, false).fields.map(field => field.key);
const line = "再听一声。";
const shotId = "V01";
const locked = (cast: boolean) => new Map([[shotId, { line, cast }]]);

function fixture(cast: boolean) {
  const control = { shotId, cast, line, duration: 6, subject: cast ? "向导" : "钟摆",
    speech: "voiceover" as const, voice: "普通话男声画外旁白", sound: "先听旁白，再听钟声。",
    scene: "室外钟楼", action: "钟摆摆动一次" };
  const shot = { shotId, characterRef: cast ? "lead" : "NONE", characters: cast ? ["lead"] : [],
    scene: control.scene, duration: control.duration, cameraMovement: { speed: "slow" },
    action: control.action, dialogueText: line, dialogueBlocks: [{ type: "narration", speaker: "旁白",
      line, trigger: "摆动前", emotion: "平静" }] };
  const absent = "无角色出场，不适用";
  const fields: Record<string, string> = {
    ...Object.fromEntries(keys.map(k => [k, "沿着原来的方向"])),
    dialogue: line, scene: control.scene, audio: control.voice + "；" + control.sound,
    character: cast ? "向导侧身站在走廊里" : "无人物出场，钟摆", costume: cast ? "蓝色夹克" : absent,
    makeup: cast ? "淡妆" : absent, portraits: cast ? "图1" : "NONE", lighting: "侧面柔光",
    constraint: "16:9画幅，480p分辨率，24fps，MP4格式", timeline: "0至6秒，钟摆摆动一次",
    camera_movement: "固定机位", action: control.action,
  };
  const view = new PromptFusionAgent({ semanticRefinement: false });
  view._callLLM = async () => ({ result: { shots: [{ shotId, fields }] } });
  // The bound single-shot adapter already checks the exact 25 values before this layer.
  view._ensureFieldCompleteness = async (_shot: Row, actual: Row) => ({ fields: actual, usedRuleFallback: false });
  return { view, shot, fields, plan: { version: 1 as const, shots: [control] } };
}

const options: PromptCompileOptions = {
  titleCard: false,
  delivery: { resolution: "480p", aspectRatio: "16:9", fps: 24, format: "mp4", generateAudio: true },
  model: { modelId: "happywan", provider: "happywan", providerModel: "happywan", version: "offline",
    modes: ["r2v", "t2v"], durationSec: { min: 2, max: 15 }, aspectRatios: ["16:9"], resolutions: ["480p"],
    maxReferenceImages: 4, maxPromptChars: 4000, cameraFixedSupported: false },
};

describe("measured portrait fusion aliases", () => {
  it.each([true, false])("binds the native copy to the checked assembly through control and contract replay, cast=%s", async cast => {
    const { view, shot, fields, plan } = fixture(cast);
    const nativeChecker = view.consistencyChecker;
    bindPortraitFusionAliases(view, locked(cast));
    const raw = await view._fuseSingleShot(shot, "16:9", [], {});
    expect(raw.fields.lighting).not.toBe(fields.lighting);
    expect(raw.fields.audio).toBe(fields.audio);
    expect(raw.fields.character).toBe(cast ? fields.character + "（着装与服装字段一致）" : fields.character);
    expect(nativeChecker._checkDialogueAudio(fields)).toHaveLength(1);
    for (const key of keys) expect(raw[key]).toBe(raw.fields[key]);
    const engine = Object.create(ProductionEngine.prototype);
    engine.log = () => "offline";
    const merged = engine._mergeShotsByShotId([shot], [raw], ["fields", "prompt", ...keys]);
    expect(() => projectControlSources(plan, merged, false)).toThrow("CONTROL_ALIAS_CONFLICT");
    const [projected] = projectPortraitFusionAliases(merged, [shot]);
    expect(explicitlyUnoccupied(projected)).toBe(!cast);
    expect(explicitlyUnoccupied({ ...projected, characters: ["other"] })).toBe(false);
    expect(projected?.cameraMovement).toBe(fields.camera_movement);
    expect(merged[0].cameraMovement).toEqual({ speed: "slow" });
    const [bound] = projectControlSources(plan, [projected!], false);
    const settings: PromptCompileOptions = { ...options, assets: cast ? [{ field: "portraits", role: "reference_image",
      sha256: "c".repeat(64), bytes: 1024, mediaType: "image/jpeg" }] : [] };
    const input = bound!.source as PromptCompileShot;
    const g6 = compilePromptShot(input, controlledCompile(settings, bound!.required));
    expect(g6.hardErrors).toEqual([]);
    const g7 = compilePromptShot({ ...input, fields: g6.fieldValues, prompt: g6.prompt }, settings);
    expect(g7.hardErrors).toEqual([]);
    expect(samePromptContractBinding(g6.contract, g7.contract)).toBe(true);
    expect(controlReceipt(plan, [g7.contract])).toEqual(controlReceipt(plan, [g6.contract]));
    expect(controlledHandoff(plan, [input])[0]!.dialogue).toEqual([{ text: line }]);
    expect(() => projectControlSources(plan, [{ ...projected, audio: "另一声源" }], false)).toThrow("CONTROL_ALIAS_CONFLICT");
  });

  it.each(["top", "nested", "id", "prompt", "new-object", "replayed", "line", "missing", "extra", "unseen"])(
    "rejects unbound %s changes", async kind => {
      const { view, shot, fields } = fixture(true);
      bindPortraitFusionAliases(view, locked(true));
      const nested = { ...fields };
      if (kind === "line") nested.dialogue = "另一句";
      if (kind === "missing") delete nested.audio;
      if (kind === "extra") nested.unapproved = "其他";
      const run = async () => {
        if (kind !== "unseen") await view._ensureFieldCompleteness(shot, nested);
        const prompt = view._assembleStandardPrompt(shot, nested, "16:9");
        const raw = { ...shot, ...fields, fields: nested, prompt };
        if (kind === "top") Object.assign(raw, { audio: "其他" });
        if (kind === "nested") nested.lighting = "其他";
        if (kind === "id") raw.shotId = "V02";
        if (kind === "prompt") raw.prompt += "其他";
        if (kind === "new-object") raw.fields = { ...nested };
        if (kind === "replayed") await view._finalizeShotResult(shot, raw);
        return view._finalizeShotResult(shot, raw);
      };
      await expect(run()).rejects.toThrow("FUSION_ALIAS_UNVERIFIED");
    });

  it.each(["new", "changed", "canonical", "duplicate", "timing", "unknown"])("rejects %s aliases after merge", kind => {
    const { shot, fields } = fixture(false);
    const raw: Row = { ...shot, ...fields, fields };
    if (kind === "new") raw.depthOfField = "其他";
    if (kind === "changed") raw.cameraMovement = { speed: "fast" };
    if (kind === "canonical") raw.lighting = "其他";
    if (kind === "timing") raw.duration = 8;
    if (kind === "unknown") raw.shotId = "other";
    expect(() => projectPortraitFusionAliases(kind === "duplicate" ? [raw, raw] : [raw],
      kind === "duplicate" ? [shot, shot] : [shot])).toThrow("FUSION_ALIAS_UNVERIFIED");
  });
});

const { LLMRepairer } = require(base + "../field-quality/field-repair-agent.js");
describe("portrait voiceover field quality repairs", () => {
  it.each(["camera_movement", "cameraMovement", "lighting", "costume"])(
    "synchronizes only the current native repair of %s", async name => {
      const { shot, fields } = fixture(true);
      const source = { ...shot, ...fields, fields, cameraMovement: fields.camera_movement };
      const before = structuredClone(source);
      const key = name === "cameraMovement" ? "camera_movement" : name;
      const change = { [name]: "根据镜头实况润色的完整正文" };
      const sync = portraitRepairAliases(source, [key]);
      const repairer = new LLMRepairer({ reason: async () => {
        sync.observeNativeFields(change);
        return { success: true, content: JSON.stringify({ repaired_fields: change }) };
      } });
      const result = await repairer._repairBatch(source, [], [key], null, 2000, 1, 1);
      expect(result.actions).toHaveLength(1);
      const after = result.actions[0].after;
      expect(result.repaired.fields[key]).not.toEqual(after);
      expect(sync.finish(result)).toBe(result);
      expect(result.repaired.fields[key]).toBe(after);
      expect(result.repaired[key]).toBe(after);
      if (key === "camera_movement") expect(result.repaired.cameraMovement).toBe(after);
      expect(source).toEqual(before);
    });
  it("cannot promote an unaudited edit to a canonical field", () => {
    const { shot, fields } = fixture(true);
    const source = { ...shot, ...fields, fields };
    const sync = portraitRepairAliases(source, ["lighting"]);
    expect(() => sync.observeNativeFields({ dialogue: "另一句" })).toThrow("PRD_FIELD_REPAIR_SCOPE");
    expect(() => sync.finish({ repaired: { ...source, lighting: "新灯光" },
      actions: [{ method: "llm", fieldEn: "lighting", before: fields.lighting, after: "新灯光" }] }))
      .toThrow("PRD_FIELD_REPAIR_SCOPE");
  });
});

describe("native rule and model repair boundaries for controlled voiceovers", () => {
  const { PRD, RuleRepairer } = require(base + "../field-quality/field-repair-agent.js");
  const { Severity, IssueType } = require(base + "../field-quality/field-check-agent.js");
  const issue = (fieldEn: unknown, issueType = IssueType.CONFLICT) => ({
    fieldEn, severity: Severity.MAJOR, issueType, description: "核对内容", suggestion: "保持一致",
  });
  it.each([false, true])("isolates actual batched writes and preserves the diagnostic report, cast=%s", async cast => {
    const { shot, fields, plan } = fixture(cast);
    const card = { ...shot, ...fields, fields, cameraMovement: fields.camera_movement };
    const metadata = { pipelineRoute: { kind: "narrative" }, brief: { videoModelId: "happywan", duration: "6" }, shotControlPlan: plan };
    const timing = Object.create(NarrativePortraitTiming.prototype, { controlled: { value: true }, approvedNoDialogue: { value: false } });
    const original = LLMRepairer.prototype.repair;
    const restore = installVendorFieldQualityBridge();
    try {
      await withVendorDurationProjectionScope({ narrativeTiming: timing, speechDirection: resolveSpeechDirection({}) },
        () => withRequirementContractScope(metadata, async () => {
          const report = { issues: [
            issue("fields.cameraMovement"), issue("camera_movement"), issue("lighting, scene"),
            issue(["shot.colorPalette", "timeline"]), issue("portraits", IssueType.FORMAT_ERROR),
            issue("dialogue"), issue("character"), issue("shot.duration"), issue("fields.fields.negative"),
            issue("constructor"), issue("props,unknown"), issue("action"), issue("audio"), issue("constraint"),
          ] };
          const before = structuredClone(report);
          const prd = new PRD({ characters: [{ name: "另一人", nameEn: "demo" }], styleDirection: "浓郁油画" });
          const first = new RuleRepairer().repair(card, report, prd);
          expect(first.repaired.portraits).toEqual(fields.portraits);
          expect(first.repaired.scene).toEqual(fields.scene);
          expect(first.repaired.character).toEqual(fields.character);
          const calls: string[] = [];
          const llm = new LLMRepairer({ reason: async (prompt: string) => {
            calls.push(prompt);
            return { success: true, content: JSON.stringify({ repaired_fields: {
              "fields.cameraMovement": "机位保持不动，拍摄风吹过时的光影变化", lighting: "侧面亮光",
              color_palette: "冷调", dialogue: "错词", portraits: "other", character: "其他人", scene: "其他景",
              action: "转身", negative: "错", props: "多余", audio: "对白", constraint: "720p",
            } }) };
          } });
          const result = await llm.repair(first.repaired, report, prd);
          expect(calls).toHaveLength(1);
          expect(result.actions.map((a: Row) => a.fieldEn)).toEqual(["camera_movement", "lighting", "color_palette"]);
          expect(result.repaired.fields.camera_movement).toBe(result.repaired.cameraMovement);
          for (const key of ["scene", "dialogue", "portraits", "character", "audio", "negative", "props", "action", "constraint"]) {
            expect(result.repaired.fields[key]).toBe(fields[key]);
          }
          expect(report).toEqual(before);
          expect(projectControlSources(plan, [result.repaired], false)).toHaveLength(1);
          await llm.repair(card, { issues: [issue("dialogue"), issue(["unknown", "props"]), issue("__proto__")] }, prd);
          expect(calls).toHaveLength(1);
          await expect(llm._repairBatch(card, [], ["dialogue"], prd, 100, 1, 1)).rejects.toThrow("PRD_FIELD_REPAIR_SCOPE");
          expect(() => new RuleRepairer().repair({ ...card, duration: 10 }, report, prd)).toThrow("FUSION_ALIAS_UNVERIFIED");
        }));
    } finally { restore(); }
    expect(LLMRepairer.prototype.repair).toBe(original);
  });
});
