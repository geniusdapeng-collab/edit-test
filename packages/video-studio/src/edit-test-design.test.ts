import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { designContext, designControls } from "./design-evidence.js";
import { bindFusionStop, singleShotRequest } from "./single-shot-fusion.js";
import { bindSilentNarrativeFusion } from "./silent-fusion.js";
import { bindNoCastFusion } from "./no-cast-projection.js";
import { installVendorFieldQualityBridge, installVendorPhase3FusionBridge } from "./vendor-compat.js";

const native = createRequire(import.meta.url);
const root = "../../../vendor/supermickey/hyperreality-system/engines/";
const agent = (name: string) => native(root+"production-engine/agents/"+name+"-agent.js");
const { VisualLanguageAgent } = agent("visual-language");
const { AudioDesignAgent } = agent("audio-design");
const { ContinuityReviewAgent } = agent("continuity-review");
const { PromptFusionAgent } = agent("prompt-fusion");
const { Phase2VisualAudio } = native(root+"production-engine/phases/phase-2-visual-audio.js");
const { Phase3PromptFusion } = native(root+"production-engine/phases/phase-3-prompt-fusion.js");
const { FieldQualityPipeline } = native(root+"field-quality/field-quality-pipeline.js");
type Row = Record<string, unknown>;
const shots = ["SC01","SC02"].map((shotId, i) => ({
  shotId, duration: 5, action: "既定原句".repeat(18) + "最终触点"+i, props: "蓝色方块",
  scene: "雾中悬桥", mood:"紧张", sceneType:"conflict",
}));
const controls = { version: 1, shots: shots.map(({shotId, duration}, i) => ({
  shotId, duration, action: "飞出"+i, subject: "滑块", scene:"云间悬桥", cast: false, line:null, locked:["action"],
  events: [{id:"go", start:0, end:4, action:"接触桥面", sound:"接触声"+i, protectCut:true, locked:["window"]}],
})) };
const fixture = () => {
  const metadata = { shotControlPlan: structuredClone(controls) };
  const camera = new VisualLanguageAgent(), audio = new AudioDesignAgent(), review = new ContinuityReviewAgent();
  const optics = shots.map(({shotId}) => ({
    shotId, camera: { shot_size: "MS" }, cameraString: "低角度横移", lighting: { key_light: "晨曦" },
    lightingString: "侧逆光", composition: "桥面右下角", color_palette:"钴蓝色", depth_of_field:"焦点移动",
    timeline:[{segment:1,timeRange:"0s-5s",purpose:"落幅保持"}],
  }));
  const sounds = shots.map(({shotId}) => ({shotId, backgroundSoundString:"石块挤压声"}));
  camera._callLLM = vi.fn(async () => ({ result:{ shots:optics }, degraded:false }));
  audio._callLLM = vi.fn(async () => ({ result:{shots:sounds}, degraded:false }));
  review._callLLM = vi.fn(async () => ({ result:{review:{issues:[]}}, degraded:false }));
  const state = { shots:structuredClone(shots), result:{ stages:{}, llmStats:{} }, adaptedBlueprint:{} };
  const saveCheckpoint = vi.fn(async () => undefined);
  const phase = new Phase2VisualAudio({
    agents:{ visualLanguage:camera, audioDesign:audio, continuityReview:review },
    logFn:vi.fn(), cloneShots:structuredClone, saveCheckpoint,
    mergeShots: (base:Row[], updates:Row[], keys:string[]) => base.map((shot,i) => ({
      ...shot,...Object.fromEntries(keys.filter(key=>updates[i]?.[key]!==undefined).map(key=>[key,updates[i]![key]])),
    })),
  });
  const restore = installVendorPhase3FusionBridge({ currentMetadata: () => metadata });
  return { phase, metadata, state, saveCheckpoint, camera, audio, review, optics, sounds, restore };
};
afterEach(() => { vi.restoreAllMocks(); });

describe("Edit design handoff", () => {
  it("binds the full action, review, shot-specific event and lock to the real native prompts", async () => {
    const f = fixture();
    try {
      const reply = await f.phase.execute(f.state);
      expect(reply.success).toBe(true);
      expect(f.saveCheckpoint).toHaveBeenCalledOnce();
      for (const source of [f.camera, f.audio, f.review]) {
        const prompt = source._callLLM.mock.calls[0][0];
        for (const value of ["最终触点0", "蓝色方块", "接触声1", "不得早于4秒切出"]) expect(prompt).toContain(value);
      }
      for (const value of ["石块挤压声","焦点移动","低角度横移","桥面右下角","钴蓝色","落幅保持"]) {
        expect(f.review._callLLM.mock.calls[0][0]).toContain(value);
      }
      expect(reply.result.stages.phase2Design).toMatchObject({status:"passed",controlsHash:expect.any(String),
        times:{audioDesign:expect.any(Number),visualLanguage:expect.any(Number),continuityReview:expect.any(Number)}});
      const binding = designControls(f.metadata,reply.shots);
      const prompt = designContext([reply.shots[1]], true, binding);
      expect(prompt).toContain("接触声1");
      expect(prompt).not.toContain("接触声0");
      expect(designControls({}, reply.shots)).toBeUndefined();
      expect(f.state.shots).toEqual(shots);
    } finally { f.restore(); }
  });

  it.each(["missing","duplicate","reverse","incomplete","degraded","missing-sound"])("blocks %s before review or checkpoint", async kind => {
    const f = fixture();
    try {
      if (kind === "missing") f.optics.pop();
      if (kind === "duplicate") f.optics[1]!.shotId = "SC01";
      if (kind === "reverse") f.optics.reverse();
      if (kind === "incomplete") f.optics[0]!.cameraString = " ";
      if (kind === "degraded") f.camera._callLLM.mockResolvedValue({degraded:true});
      if (kind === "missing-sound") f.sounds.shift();
      await expect(f.phase.execute(f.state)).rejects.toThrow("DESIGN_");
      expect(f.state.shots).toEqual(shots);
      expect(f.review._callLLM).not.toHaveBeenCalled();
      expect(f.saveCheckpoint).not.toHaveBeenCalled();
      expect(f.state.result.stages).toMatchObject({phase2Design:{status:"unverified",code:expect.stringMatching(/^DESIGN_/)}});
    } finally { f.restore(); }
  });

  it.each(["missing","order","duration","invalid"])("stops %s controls before even the first design or skill call", async kind => {
    const f = fixture();
    try {
      const plan = f.metadata.shotControlPlan;
      if (kind === "missing") plan.shots.pop();
      if (kind === "order") plan.shots.reverse();
      if (kind === "duration") plan.shots[0]!.duration++;
      if (kind === "invalid") plan.shots[0]!.subject = "";
      await expect(f.phase.execute(f.state)).rejects.toThrow("CONTROL_");
      const promptFusion = new PromptFusionAgent();
      promptFusion._callLLM = vi.fn(); promptFusion.process = vi.fn();
      const fusion = new Phase3PromptFusion({agents:{promptFusion}, cloneShots:structuredClone,
        logFn:vi.fn(), budgetRemaining:()=>100_000});
      await expect(fusion.execute(f.state)).rejects.toThrow("CONTROL_");
      for (const method of [f.camera._callLLM, f.audio._callLLM, promptFusion._callLLM, promptFusion.process]) {
        expect(method).not.toHaveBeenCalled();
      }
    } finally { f.restore(); }
  });
  it.each([["critical","SC01","DESIGN_CONTINUITY_CONFLICT"],["warning","SC99","DESIGN_REVIEW_INVALID"]])(
    "keeps continuity evidence and rejects %s on %s", async (severity, id, code) => {
      const f = fixture();
      try {
        f.review._callLLM.mockResolvedValue({result:{review:{issues:[{severity,affectedShots:[id]}]}}});
        await expect(f.phase.execute(f.state)).rejects.toThrow(code);
        expect(f.saveCheckpoint).not.toHaveBeenCalled();
        if (severity==="critical") expect(f.state.result.stages).toMatchObject({phase2Design:{affectedShots:["SC01"]}});
      } finally { f.restore(); }
    });
  it("detects contradictory top-level and nested data and ignores receipt objects", () => {
    expect(()=>designContext([{...shots[0],fields:{action:"别的动作"}}],true)).toThrow("DESIGN_SOURCE_CONFLICT");
    expect(designContext([{...shots[0],filePath:"private-path",proof:{secret:crypto.randomUUID(),path:"private-proof"}}],true)).not.toContain("private");
  });
});

describe("Edit fusion stop and absence", () => {
  it("keeps one length contract, rechecks short fills and stops before the next shot", async () => {
    const instance = new PromptFusionAgent({ semanticRefinement:false, maxDegradeBudgetPerShot:40_000 });
    const send = vi.fn(async (_prompt:string, schema:Row) => {
      if (Array.isArray(schema.shots)) {
        const fields = Object.fromEntries(Object.keys(schema.shots[0].fields).map(k=>[k,"实".repeat(220)]));
        fields.timeline = "片".repeat(100);
        return {result:{shots:[{shotId:"SC01",fields}]},degraded:false};
      }
      return {result:{shotId:"SC01",fields:{timeline:"太短"}},degraded:false};
    });
    instance._callLLM = send;
    bindFusionStop(instance,false);
    await expect(instance.process(structuredClone(shots),{})).rejects.toThrow("FUSION_FILL_TOO_SHORT");
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]![0]).not.toContain("timeline ≥ 100");
    expect(send.mock.calls[1]![1]).toEqual({shotId:"SC01",fields:{timeline:""}});
  });
  it("does not retry unknown dispatch, fallback or subsequent shots", async () => {
    const instance = new PromptFusionAgent({semanticRefinement:false,maxDegradeBudgetPerShot:40_000});
    const send=vi.fn().mockRejectedValue(new Error("transport_unknown"));
    instance._callLLM=send;
    bindFusionStop(instance,false);
    await expect(instance.process(structuredClone(shots),{})).rejects.toThrow("transport_unknown");
    expect(send).toHaveBeenCalledOnce();
  });
  it("derives only the four exact declarations after verified no-cast and no-speech bindings", async () => {
    const view=Object.create(new PromptFusionAgent());
    bindSilentNarrativeFusion(view);
    bindNoCastFusion(view,{pipelineRoute:{kind:"narrative"},builtinCharacterSelection:{mode:"none"},characters:[],
      brief:{character:"none",videoModelId:"happywan"}});
    view._callLLM=async(prompt:string,schema:Row)=>{
      const request=singleShotRequest(view._getSystemPrompt()+"\n\n"+prompt,schema,true);
      expect(Object.keys(request.schema)).toHaveLength(22);
      expect(request.schema).not.toHaveProperty("portraits");
      const data=Object.fromEntries(Object.keys(request.schema).map(k=>[k,k==="shotId"?"SC01":"镜内原文"]));
      const assembled=request.unpack({success:true,data,content:JSON.stringify(data)});
      expect(Object.keys(assembled.data.shots[0]!.fields)).toHaveLength(25);
      expect(assembled.data.shots[0]!.fields).toMatchObject({portraits:"无角色出场，不适用",dialogue:"无台词"});
      const altered={...data,dialogue:"越权"};
      expect(()=>request.unpack({success:true,data:altered,content:JSON.stringify(altered)})).toThrow("FUSION_SINGLE_EXTRA_KEY");
      throw new Error("captured");
    };
    await expect(view._fuseSingleShot(shots[0],"16:9",[],{})).rejects.toThrow("captured");
  });
});

describe("Edit quality receipts", () => {
  it("performs exactly one local check and never repairs or calls a model in rules-only mode",async()=>{
    const dispose=installVendorFieldQualityBridge();
    try {
      const p=new FieldQualityPipeline({maxRounds:0});
      p.checker.ruleChecker.check=vi.fn().mockReturnValue([]);
      p.checker.llmChecker.llm={reason:vi.fn()};
      const output=await p.runAll([shots[0]]);
      expect(output.allReports).toMatchObject([{passed:true,semantic:"not_run"}]);
      expect(p.checker.ruleChecker.check).toHaveBeenCalledOnce();
      expect(p.checker.llmChecker.llm.reason).not.toHaveBeenCalled();
    } finally {dispose();}
  });
  it("preserves checker's first error through the native batch catch",async()=>{
    const dispose=installVendorFieldQualityBridge();
    try {
      const p=new FieldQualityPipeline({maxRounds:0});
      const cause=new Error("fixture_first");
      p.checker.check=vi.fn().mockRejectedValue(cause);
      for(const operation of [()=>p.run(shots[0],"SC01"),()=>p.runAll([shots[0]])]){
        await expect(operation()).rejects.toMatchObject({message:"FIELD_QUALITY_CHECK_FAILED: SC01",cause});
      }
    } finally {dispose();}
  });
  it.each([{success:false},{success:true,content:"{}"}])("rejects a swallowed semantic failure",async reply=>{
    const dispose=installVendorFieldQualityBridge();
    try{
      const p=new FieldQualityPipeline({maxRounds:1});
      p.checker.ruleChecker.check=vi.fn().mockReturnValue([]);
      p.checker.llmChecker.llm={reason:vi.fn().mockResolvedValue(reply)};
      await expect(p.runAll([shots[0]])).rejects.toMatchObject({cause:{message:"FIELD_QUALITY_SEMANTIC_UNVERIFIED"}});
    } finally {dispose();}
  });
});
