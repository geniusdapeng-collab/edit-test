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
