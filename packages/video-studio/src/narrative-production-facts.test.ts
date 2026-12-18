import { describe, expect, it } from "vitest";
import { narrativeBriefDirections, narrativeDelivery, masterDuration, controlTime, speechBudget } from "./narrative-production-facts.js";
import { normalizeNarrativePrdContract } from "./narrative-prd-contract.js";

const brief = { platform: "抖音", aspectRatio: "9:16", duration: 30, videoModelId: "happywan", productionRequirements: {
  resolution: "480p", frameRate: 24, subtitleMode: "both", nativeAudio: true, openWithCover: true,
  coverDelivery: "standalone", coverIntroSeconds: 0.6, titleCard: false, durationToleranceFrames: 1,
} };
const control = { subject: "水面", cast: false, scene: "清晨湖边", action: "水面泛起涟漪", line: null };
const metadata = { pipelineRoute: { kind: "narrative" }, brief,
  shotControlPlan: { version: 1, shots: ["A1", "A2", "A3"].map((shotId, i) => ({ ...control, shotId, duration: 9 + i })) },
  _workloomRequirementContract: { scenes: ["opening", "scene-1", "ending"].map((id, i) => ({ id, duration: 9+i })) } };
const source = { deliveryStandard: { deliverables: [{ item: "video_master", spec: "MP4/H.264, 1080p" }] },
  scenePlan: {
    scenes: ["SC03", "SC01", "SC02"].map(sceneId => ({ sceneId, timeOfDay: "下午", dialogue: "虚构的原句" })),
    shotMapping: ["SC02", "SC01", "SC03"].map(sceneId => ({ sceneId, estimatedShots: 2, shotBreakdownHint: ["wide","medium"] })),
  },
  productionConstraints: { businessConstraints: ["合计三十秒，成片时长为三百秒的要求容差一帧", "用户要求: 成片时长为300秒"] } };

describe("one production brief before G4", () => {
  it("binds declared cuts by reviewed source ID, includes post timing and preserves raw output", () => {
    const original = structuredClone(source);
    const result = normalizeNarrativePrdContract(source, metadata);
    const d = result.prd as typeof source;
    expect(d.scenePlan.shotMapping.map(s => [s.sceneId, s.estimatedShots])).toEqual([["opening",1],["scene-1",1],["ending",1]]);
    for (const s of d.scenePlan.scenes) expect(s).toMatchObject({timeOfDay:"清晨",dialogue:""});
    expect(d.productionConstraints.businessConstraints).toEqual(["合计三十秒，成片时长为30秒的要求容差一帧","用户要求: 成片时长为300秒"]);
    expect(d.deliveryStandard.deliverables.find(x=>x.item==="cover_overlay")?.spec).toContain("0.6 秒");
    expect(d.deliveryStandard.deliverables.find(x=>x.item==="subtitle_policy")?.spec).toContain("后期烧录");
    expect(source).toEqual(original);
    const repeated = normalizeNarrativePrdContract(d, metadata).prd;
    expect(repeated.deliveryStandard).toEqual(d.deliveryStandard);
  });
  it("refuses missing, drifted or ambiguous authority", () => {
    const data = structuredClone(metadata);
    data._workloomRequirementContract.scenes[0]!.duration++;
    expect(() => normalizeNarrativePrdContract(source, data)).toThrow("NARRATIVE_SCENE_BINDING_INVALID");
    const bad = structuredClone(source);
    bad.deliveryStandard.deliverables.push({ item: "cover_overlay", spec: "前插" });
    expect(() => normalizeNarrativePrdContract(bad, metadata)).toThrow("NARRATIVE_DELIVERY_CONFLICT");
  });
  it("does not force independent cuts, times or words on a free scene plan", () => {
    const d = normalizeNarrativePrdContract(source, { ...metadata, shotControlPlan: undefined }).prd as typeof source;
    expect(d.scenePlan.shotMapping.map(s => s.estimatedShots)).toEqual([2,2,2]);
    expect(d.scenePlan.scenes[0]).toMatchObject({timeOfDay:"下午",dialogue:"虚构的原句"});
  });
  it.each(["第一镜时长为四秒","成片时长为30秒至60秒","台词“成片时长为三百秒”","不要求成片时长为300秒","总时长为300秒前的故事"])("preserves %s", s => {
    expect(masterDuration(s, 30)).toBe(s);
  });
  it.each(["从清晨到下午","禁止夜晚","清晨或正午",""])("does not invent a time: %s", s => expect(controlTime(s)).toBeUndefined());
  it("only projects the creative fields and reads the platform table", () => {
    const a = narrativeBriefDirections({ description: "场景甲", requirements: ["风声", "原文\n原句"], path: "/private" });
    expect(a).toContain("风声"); expect(a).not.toContain("/private");
    expect(a).not.toEqual(narrativeBriefDirections({description:"场景甲", requirements:"雨声"}));
    expect(narrativeBriefDirections({})).toBe("");
    expect(narrativeDelivery(brief, "").pace).toContain("4.8 字/秒");
    expect(narrativeDelivery({ ...brief, audio:false }, "").pace).not.toContain("配音");
    expect(narrativeDelivery({ ...brief, productionRequirements:{...brief.productionRequirements, titleCard:true} }, "").overlay).toBe("");
  });
});

describe("explicit local audio cues", () => {
  const shot = { shotId: "A1", duration: 6, line: "看，雨停了！", sound: "近处雨声轻落。镜内发声窗为1.5至4秒。尾声留白。" };
  it("uses local milliseconds, skips punctuation, rounds up and accounts for both quiet parts", () => {
    expect(speechBudget(shot, "抖音")).toContain("首尾人声留白各1.5和2秒，可用2.5秒，4字，按4.8字/秒估需0.834秒，窗内余量1.666秒");
    expect(speechBudget({ ...shot, sound: "镜内发声窗为0至0.834秒" }, "抖音")).toContain("窗内余量0秒");
    expect(speechBudget({ ...shot, sound: "脚步声", line: null }, "抖音")).toContain("无台词");
    expect(speechBudget({ ...shot, line: "镜内发声窗为1至5秒", sound: "风声" }, "抖音")).not.toContain("窗内余量");
  });
  it.each(["0至0.833秒", "6至7秒", "1.2至1.2秒", "3至2秒", "-1至2秒", "一至五秒", "1至2秒。镜内发声窗为2至3秒"])(
    "rejects an ambiguous or impossible cue %s", window => {
      expect(() => speechBudget({ ...shot, sound: "镜内发声窗为" + window }, "抖音")).toThrow("CONTROL_SPEECH_WINDOW");
    });
  it("never fabricates speech for a silent line", () => {
    expect(() => speechBudget({ ...shot, line: null }, "抖音")).toThrow("CONTROL_SPEECH_WINDOW");
  });
  it("renders the approved sound by shot without contaminating adjacent shots or changing source", () => {
    const data = { ...metadata, shotControlPlan: { version: 1, shots: metadata.shotControlPlan.shots.map((s, i) => ({
      ...s, line: shot.line, speech: "voiceover", sound: shot.sound + "声场" + i,
    })) } };
    const input = { ...source, productionConstraints: { technicalConstraints: ["规则1","规则2","规则3","规则4","规则5"] },
      audioSpecification: { soundDesign: "错误的跨镜声源" } };
    const result = normalizeNarrativePrdContract(input, data).prd;
    expect(result.audioSpecification).toMatchObject({ soundDesign: expect.stringContaining("A1 近处雨声") });
    expect(result.audioSpecification).toMatchObject({ audioReferences: [expect.stringContaining("声场2")] });
    expect(result.productionConstraints).toMatchObject({ technicalConstraints: ["规则1","规则2","规则3","规则4",expect.stringContaining("规则5")] });
    expect(JSON.stringify(result.scenePlan)).toContain("窗内余量1.666秒");
    expect(JSON.stringify(result.productionConstraints)).toContain("A2（scene-1）");
    expect(JSON.stringify(result)).not.toContain("错误的跨镜声源");
    expect(JSON.stringify(input)).toContain("错误的跨镜声源");
    expect(normalizeNarrativePrdContract(result,data).prd.productionConstraints).toEqual(result.productionConstraints);
  });
});

describe("G4 selected visual requirements", () => {
  const input = { ...source, visualSpecification: { cameraLanguage: "统一浅景深", lightingDirection: "逆光" } };
  const shots = metadata.shotControlPlan.shots.map((s, i) => ({
    ...s, camera: i === 0 ? "平视，3秒内停在树下" : "静止",
    overrides: { depth_of_field: i === 1 ? "浅景深" : "深景深", ...(i === 2 ? { lighting: "局部反光" } : {}) },
  }));
  it("keeps complete columns in cut order and preserves local, inherited and original facts", () => {
    const data = { ...metadata, shotControlPlan: { version: 1, shots, defaults: { lighting: "薄云漫射" } },
      _workloomRequirementContract: { scenes: metadata._workloomRequirementContract.scenes.map(s => ({
        ...s, keyElements: ["甲", "乙", "丙"], actions: [{ description: "先抬手" }, { description: "再放下" }],
      })) } };
    const result = normalizeNarrativePrdContract(input, data).prd;
    expect(result.visualSpecification).toEqual({ cameraLanguage: "A1 平视，3秒内停在树下 深景深；A2 静止 浅景深；A3 静止 深景深",
      lightingDirection: "A1 薄云漫射；A2 薄云漫射；A3 局部反光" });
    const plan = result.scenePlan as { scenes: { visualRequirements: string[] }[] };
    expect(plan.scenes[0]!.visualRequirements).toEqual(["甲", "乙", "丙", "先抬手", expect.stringContaining("再放下；A1 本镜指定画面")]);
    expect(plan.scenes[0]!.visualRequirements.join("")).not.toContain("局部反光");
    expect(plan.scenes[2]!.visualRequirements.join("")).toContain("局部反光");
    expect(input.visualSpecification.cameraLanguage).toBe("统一浅景深");
    const replay = normalizeNarrativePrdContract(result, data).prd;
    expect(replay.visualSpecification).toEqual(result.visualSpecification);
    expect(replay.scenePlan).toEqual(result.scenePlan);
  });
  it("never fills a missing shot from a neighbour", () => {
    const data = { ...metadata, shotControlPlan: { version: 1, shots: [metadata.shotControlPlan.shots[0]!, ...shots.slice(1)] } };
    const result = normalizeNarrativePrdContract(input, data).prd;
    expect(result.visualSpecification).toEqual(input.visualSpecification);
    const plan = result.scenePlan as { scenes: { visualRequirements: string[] }[] };
    expect(plan.scenes[0]!.visualRequirements).toEqual([]);
    expect(plan.scenes[1]!.visualRequirements.join("")).toContain("静止");
  });
});

describe("G4 review cues on the original shot", () => {
  it("shows standalone transitions in scene order, including overrides, without changing a neighbour", () => {
    const [first, second, third] = metadata.shotControlPlan.shots;
    const data = { ...metadata, shotControlPlan: { version: 1, scenes: { riverside: { transition: "风停硬切" } },
      shots: [{ ...first, sceneId: "riverside" }, second,
        { ...third, sceneId: "riverside", overrides: { transition: "长留收尾" } }] } };
    const result = normalizeNarrativePrdContract(source, data).prd;
    const scenes = (result.scenePlan as { scenes: { visualRequirements: string[] }[] }).scenes;
    expect(scenes.map(s => s.visualRequirements.join(""))).toEqual([
      expect.stringContaining("A1 指定转场 风停硬切"), "", expect.stringContaining("A3 指定转场 长留收尾"),
    ]);
    expect(scenes[2]!.visualRequirements.join("")).not.toContain("风停");
    expect(normalizeNarrativePrdContract(result, data).prd.scenePlan).toEqual(result.scenePlan);
  });
  it("retains the actual cue and distinguishes spoken bounds from action and ambience", () => {
    const sound = "镜内发声窗为1至4秒。0.5秒水声，5秒脚步。";
    const data = { ...metadata, shotControlPlan: { version: 1, shots: metadata.shotControlPlan.shots.map(s =>
      ({ ...s, sound, line: "看看这边。", speech: "voiceover" })) } };
    const result = normalizeNarrativePrdContract(source, data).prd;
    expect(JSON.stringify(result.scenePlan)).toContain(sound);
    expect(JSON.stringify(result.productionConstraints)).toContain("发声窗只限定人声");
    expect(JSON.stringify(result.productionConstraints)).toContain("现场声和动作声");
    expect(JSON.stringify(normalizeNarrativePrdContract(source, metadata).prd)).not.toContain("发声窗只限定人声");
  });
  it("shows the verified cast ID on the native consistency line without exposing the private digest", () => {
    const actor = { name: "带路人", id: "guide-2", kind: "authorized-real",
      builtinCharacterSource: { profileSha256: "b".repeat(64) } };
    const data = { ...metadata, characters: [actor], brief: { ...brief, constraints: { portraitReuseSha256: "a".repeat(64) } },
      _workloomRequirementContract: { cast: { mode: "builtin", characters: [actor] },
        scenes: metadata._workloomRequirementContract.scenes.map((s,i) =>
          ({ ...s, actions: [{ actorId: i ? "$scene" : actor.id, description: "移动" }] })) },
      shotControlPlan: undefined };
    const raw = { ...source, productionConstraints: { modelCapabilityBounds: { consistencyStrategy: "hybrid" } } };
    const result = normalizeNarrativePrdContract(raw, data).prd;
    const system = result.characterSystem as { characters: { consistencyRequirements: string }[] };
    expect(system.characters[0]!.consistencyRequirements).toContain("角色编号 guide-2");
    expect(system.characters[0]!.consistencyRequirements).not.toContain("b".repeat(64));
    expect(normalizeNarrativePrdContract(result, data).prd.characterSystem).toEqual(system);
  });
});
