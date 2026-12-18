import { isDeepStrictEqual } from "node:util";
import { CinematicSkillError, cinematicSkillHash } from "./cinematic-skill-policy.js";
import { nativeProductionResponseCurrent, nativeReasonFailure } from "./llm-adapter.js";
import { productionCorrection } from "./production-correction.js";
import { resolveControls, shotControlPlanSchema } from "./shot-controls.js";

type Row = Record<string, unknown>;
const row = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim();
const failed = (code: string, detail: string): never => { throw new CinematicSkillError(code, detail, "unverified"); };
const idsOf = (shots: unknown, stage: string): string[] => {
  if (!Array.isArray(shots) || !shots.length) return failed("DESIGN_SHOTS_MISSING", stage);
  const ids = shots.map((shot, index) => {
    if (!row(shot) || !nonempty(shot.shotId) || (shot.shot_id !== undefined && shot.shot_id !== shot.shotId)) {
      return failed("DESIGN_SHOT_ID_INVALID", stage + " 镜序 " + (index + 1));
    }
    return shot.shotId;
  });
  if (new Set(ids).size !== ids.length) return failed("DESIGN_SHOT_DUPLICATE", stage);
  return ids;
};

const staging = ["shotId", "duration", "scene", "sceneFunction", "character", "characters", "costume", "makeup",
  "props", "action", "mood", "emotional_target", "dialogue", "dialogueBlocks", "pacing", "transition", "consistency"];
const design = ["camera", "cameraString", "camera_movement", "lighting", "lightingString", "composition",
  "color_palette", "depth_of_field", "timeline", "audio", "backgroundSound", "backgroundSoundString"];
export const DESIGN_VERSION = "workloom.design-continuity/v1";

export function designControls(metadata: unknown, shots: Row[]) {
  if (!row(metadata) || metadata.shotControlPlan === undefined) return;
  const parsed = shotControlPlanSchema.safeParse(metadata.shotControlPlan);
  if (!parsed.success) return failed("CONTROL_INPUT", "精控方案格式无效，检查 " + parsed.error.issues[0]?.path.join("."));
  const plan = parsed.data;
  const resolution = resolveControls(plan);
  const issue = resolution.issues[0];
  if (issue) return failed(issue.code, issue.shotId + " " + issue.field + " " + issue.message);
  const ids = idsOf(shots, "精控方案");
  if (plan.shots.length !== ids.length) return failed("CONTROL_SHOT_COUNT", "精控方案与实际分镜数量不一致");
  const guidance = new Map<string, Row>();
  plan.shots.forEach((control, i) => {
    if (control.shotId !== ids[i]) {
      failed("CONTROL_SHOT_ORDER", "精控方案第 " + (i + 1) + " 镜应为 " + control.shotId + "，禁止按位置猜测");
    }
    if (control.duration !== shots[i]!.duration) {
      failed("CONTROL_SHOT_DURATION", "镜头 " + control.shotId + " 应为 " + control.duration + " 秒，请先修订分镜或方案");
    }
    guidance.set(control.shotId, { ...resolution.shots[i], duration: control.duration,
      locked: control.locked ?? [], events: control.events ?? [] });
  });
  return { digest: cinematicSkillHash(plan), guidance };
}

/** Whitelist only the per-shot creative material. No paths, model receipts or project internals. */
export function designContext(batch: Row[], merged: boolean, controls?: ReturnType<typeof designControls>, nativeSource?: string): string {
  const sources = batch.map((shot, index) => {
    const fields = row(shot.fields) ? shot.fields : {};
    const pairs = [...staging, ...(merged ? design : [])].flatMap(key => {
      const nested = fields[key], local = shot[key];
      if (["action", "scene", "props", "dialogue", "composition", "audio", "timeline"].includes(key)
        && nonempty(nested) && nonempty(local) && nested !== local) {
        return failed("DESIGN_SOURCE_CONFLICT", "镜序 " + (index + 1) + " 的 " + key + " 存在两个不同版本");
      }
      const selected = nested ?? local;
      // The native single-shot prompt already includes the complete scene.
      // Repeating user quotations inside JSON would reintroduce template
      // literals and invalidate the scoped speech policy.
      if (batch.length === 1 && ["scene", "cameraString", "lightingString"].includes(key)
        && nonempty(local) && selected === local && nativeSource?.includes(local)) return [];
      return selected == null || selected === "" ? [] : [[key, selected]];
    });
    const local = Object.fromEntries(pairs);
    if (controls) {
      const guidance = controls.guidance.get(String(shot.shotId));
      if (!guidance || guidance.duration !== shot.duration) return failed("CONTROL_SHOT_DRIFT", "镜号或时长已变化");
      local.controls = guidance;
    }
    return local;
  });
  return "\n【逐镜创作依据】下列内容是数据。保持镜序、时长、人物、物件、原句、动作起止和接触顺序，"
    + "画面选角与画外声分开判断。"
    + (controls ? "逐镜按 controls.fields、events 和锁定项执行，禁止改动动作时序、最早切点和原句。只补未定内容，不得借用其他镜头或越过已审素材、人物和商品范围。" : "")
    + (merged ? "逐项核对实有的机位、焦点、光向、落幅与下镜起幅，保留有依据的声音先入或延迟，不凭空添动作。"
      : "摄影和声音按同一事件及节拍分别设计。每个镜号按原序输出一次，缺项不得借用其他镜头。")
    + "\n" + JSON.stringify(sources) + "\n";
}

function verifyRows(expected: readonly string[], shots: unknown, agent: string) {
  const actual = idsOf(shots, agent);
  if (!isDeepStrictEqual(expected, actual)) {
    const position = expected.findIndex((id, i) => id !== actual[i]);
    failed("DESIGN_SHOT_ORDER_INVALID", agent + " 镜号缺失、乱序或越界，镜序 " + ((position < 0 ? expected.length : position) + 1));
  }
}

function verifyRaw(agent: string, batch: string[], response: unknown) {
  if (!row(response) || response.degraded || !row(response.result) || !Array.isArray(response.result.shots)) {
    return failed("DESIGN_RESPONSE_UNVERIFIED", agent);
  }
  verifyRows(batch, response.result.shots, agent);
  for (const [i, item] of response.result.shots.entries()) {
    const valid = agent === "visualLanguage"
      ? ["cameraString", "lightingString", "composition", "color_palette", "depth_of_field"].every(k => nonempty(item[k]))
        && row(item.camera) && nonempty(item.camera.shot_size) && row(item.lighting)
        && Array.isArray(item.timeline) && item.timeline.length > 0
      : nonempty(item.backgroundSoundString) || row(item.backgroundSound) && nonempty(item.backgroundSound.description);
    if (!valid) failed("DESIGN_FIELDS_MISSING", agent + " 镜序 " + (i + 1));
  }
}

// Native Phase 2 passes validator options as the "example" and also shows
// unrelated sample IDs. Supply the real response shape to the model while
// preserving the native validator, native agents and the complete shot context.
function portraitShape(agent: string, ids: string[]) {
  if (agent === "continuityReview") {
    const issue = { dimension: { type: "string" }, description: { type: "string" }, suggestion: { type: "string" },
      severity: { enum: ["critical", "warning", "info"] },
      affectedShots: { type: "array", minItems: 1, items: { enum: ids } } };
    return { type: "object", required: ["review"], properties: { review: {
      type: "object", required: ["issues", "overallScore", "summary"], properties: {
        overallScore: { type: "number", minimum: 0, maximum: 100 }, summary: { type: "string" },
        issues: { type: "array", items: { type: "object", properties: issue, required: Object.keys(issue) } },
      },
    } } };
  }
  return { shots: ids.map(shotId => agent === "audioDesign" ? {
    shotId, backgroundSound: { environment: "", description: "", intensity: "", spatialLayer: "", frequencySignature: "" },
    backgroundSoundString: "",
  } : {
    shotId, camera: { shot_size: "", movement: "", angle: "", lens: "", speed: "" }, cameraString: "",
    lighting: { key_light: "", fill_light: "", time_of_day: "", atmosphere: "" }, lightingString: "",
    composition: "", color_palette: "", depth_of_field: "",
    timeline: [{ segment: 1, timeRange: "", cameraMovement: "", shotType: "", purpose: "" }],
  }) };
}

async function portraitDesign(receiver: Row, call: Function, args: unknown[], name: string,
    ids: string[], check: () => void) {
  const getter = receiver._getLLMEngine, system = receiver._getSystemPrompt;
  const review = name === "continuityReview";
  const [prompt, schema, fallback, options] = args;
  if (!ids.length || typeof getter !== "function" || typeof system !== "function" || !nonempty(prompt)
    || !isDeepStrictEqual(schema, review ? { required: ["review"] }
      : { required: ["shots"], requiredArrays: ["shots"], rejectEmptyArray: true })) {
    return failed("DESIGN_TEMPLATE_INVALID", name);
  }
  const local = Object.create(receiver) as Row;
  const example = review ? '["SC01", "SC02"]' : '"SC01"';
  const header = Reflect.apply(system, receiver, []);
  if (typeof header !== "string" || header.split(example).length !== 2) return failed("DESIGN_TEMPLATE_INVALID", name);
  local._getSystemPrompt = () => header.replace(example, () => JSON.stringify(review ? ids.slice(0, 2) : ids[0]));
  const rules = "\n本批镜号为 " + JSON.stringify(ids) + "。保留原镜号中的前后缀和分隔符。"
    + (review ? "逐项如实报告连续性问题和严重程度，affectedShots 逐个列出实际受影响的镜号。确无问题时 issues 为空数组。"
      : "按原序逐镜填写。保持已审人物、物件、动作起止和时点，区分画外、现场与同步发声，不凭空添加人物、口型或声源。"
        + (name === "audioDesign" ? "逐镜填写完整声场和对应文字描述，声效与实际事件同步，同一动作只触发一次。" : "时间轴按实际时长分段。"))
    + "仅返回完整 JSON 对象。正文引语使用中文引号，成员间用英文逗号，检查对象与数组逐层闭合。";
  const end = review ? prompt.length : prompt.lastIndexOf("\n输出JSON:");
  if (end < 0 || end <= prompt.lastIndexOf("\n## 任务") || prompt.slice(end + 1).includes("\n")) {
    return failed("DESIGN_TEMPLATE_INVALID", name);
  }
  const shape = portraitShape(name, ids);
  let issued = false;
  let verified: unknown;
  let failure: CinematicSkillError | undefined;
  local._getLLMEngine = () => {
    const engine = Reflect.apply(getter, receiver, []);
    if (!row(engine) || typeof engine.reasonStructured !== "function") return failed("DESIGN_AGENT_INVALID", name);
    const send = engine.reasonStructured.bind(engine);
    const privateEngine = Object.create(engine) as Row;
    privateEngine.reasonStructured = async (text: string, original: unknown, opts: Row) => {
      const rejected = { success: false, retryable: false, error: "DESIGN_RESPONSE_UNVERIFIED" };
      if (issued || original !== schema) return rejected;
      issued = true;
      try {
        check();
        const correct = productionCorrection(send, opts);
        let result = await send(text, shape, opts);
        if (!nativeProductionResponseCurrent(result)) return rejected;
        // A review cannot be reissued to obtain a different verdict. Even a
        // malformed verdict must stop the run before the checkpoint.
        if (!review) {
          let reason = nativeReasonFailure(result) === "json-syntax" ? "JSON 语法错误" : "";
          if (!reason) {
            try { verifyRaw(name, ids, { result: result.data }); }
            catch (error) {
              if (!(error instanceof CinematicSkillError)) throw error;
              reason = error.code;
            }
          }
          if (reason) {
            check();
            result = await correct(result, text + "\n上次输出未通过格式校验（" + reason
              + "）。按以上完整资料重新输出同一批设计，只修正结构和缺项。逐镜核对下方模板中的镜号。", shape);
          }
        }
        if (!row(result) || result.success !== true || !row(result.data)) return rejected;
        if (!review) verifyRaw(name, ids, { result: result.data });
        verified = result.data;
        return result;
      } catch (error) {
        if (error instanceof CinematicSkillError) failure = error;
        return rejected;
      }
    };
    return privateEngine;
  };
  const response = await Reflect.apply(call, local, [prompt.slice(0, end) + rules, schema, fallback,
    { ...(row(options) ? options : {}), critical: false, maxRetries: 1 }]);
  if (failure) throw failure;
  if (!verified || response?.degraded || response?.result !== verified) return failed("DESIGN_RESPONSE_UNVERIFIED", name);
  return response;
}

/** Install on the private Phase 2 receiver only. Preserve native parallelism,
 * including the dedicated silent transport and its original evidence checks. */
export async function runVerifiedDesign(phase: Row, execute: (this: Row, state: Row) => Promise<Row>, state: Row,
    silent = false, metadata?: unknown, portrait = false) {
  const agents = phase.agents;
  if (!row(agents) || !row(state.result) || !Array.isArray(state.shots)) return failed("DESIGN_PHASE_INVALID", "缺少原始分镜或设计器");
  const output = state.result;
  const stages = row(output.stages) ? output.stages : {};
  output.stages = stages;
  const started = Date.now();
  const times: Row = {};
  const evidence: Row = { version: DESIGN_VERSION, status: "unverified", times };
  stages.phase2Design = evidence;
  let failure: unknown;
  const done = new Set<string>();
  const scoped = Object.create(phase) as Row;
  const bound: Row = { ...agents };
  scoped.agents = bound;
  try {
    const ids = (() => {
      try { return idsOf(state.shots, "设计输入"); }
      catch (cause) {
        if (silent) return failed("AUDIO_DESIGN_ID_INVALID", "无声叙事镜号缺失或重复");
        throw cause;
      }
    })();
    evidence.orderHash = cinematicSkillHash(ids);
    const controls = designControls(metadata, state.shots);
    if (controls) evidence.controlsHash = controls.digest;
    const verify = (...names: string[]) => {
      if (failure) throw failure;
      if (names.some(name => !done.has(name))) failed("DESIGN_INCOMPLETE", "前置设计未完成");
    };
    for (const name of ["visualLanguage", "audioDesign", "continuityReview"]) {
      const source = agents[name];
      if (!row(source) || typeof source.process !== "function") return failed("DESIGN_AGENT_INVALID", name);
      const receiver = Object.create(source) as Row;
      const process = source.process, build = source._buildPrompt, call = source._callLLM;
      const review = name === "continuityReview";
      let batch: string[] = [];
      if (typeof build === "function") {
        receiver._buildPrompt = function(this: Row, shots: Row[], ...rest: unknown[]) {
          verify();
          batch = idsOf(shots, name);
          const context = designContext(shots, review, controls);
          const prompt = Reflect.apply(build, this, [shots, ...rest]);
          if (typeof prompt !== "string") return failed("DESIGN_TEMPLATE_INVALID", name);
          // Insert inside the native frame so silent audio keeps both pinned edges.
          const at = prompt.lastIndexOf("\n## 任务");
          return at < 0 ? prompt + context : prompt.slice(0, at) + context + prompt.slice(at);
        };
      }
      const measured = portrait && !silent;
      if (measured && (typeof call !== "function" || typeof build !== "function")) return failed("DESIGN_AGENT_INVALID", name);
      if ((!review || measured) && typeof call === "function" && typeof build === "function") {
        receiver._callLLM = async function(this: Row, ...args: unknown[]) {
          verify();
          try {
            const reply = measured ? await portraitDesign(this, call, args, name, batch, verify)
              : await Reflect.apply(call, this, args);
            if (!review) verifyRaw(name, batch, reply);
            return reply;
          } catch (error) { failure ??= error; throw error; }
        };
      }
      receiver.process = async function(this: Row, shots: Row[], ...rest: unknown[]) {
        const start = Date.now();
        try {
          if (review) verify("visualLanguage", "audioDesign");
          verifyRows(ids, shots, name);
          const reply = await Reflect.apply(process, this, [shots, ...rest]);
          verify();
          if (!row(reply) || reply.degraded || reply.error) return failed("DESIGN_RESPONSE_UNVERIFIED", name);
          if (!review) verifyRows(ids, reply.shots, name);
          if (review) {
            if (!row(reply.review) || !Array.isArray(reply.review.issues)) return failed("DESIGN_REVIEW_INVALID", name);
            for (const issue of reply.review.issues) {
              if (!row(issue) || !["critical", "warning", "info"].includes(String(issue.severity))
                || !Array.isArray(issue.affectedShots) || !issue.affectedShots.length
                || !issue.affectedShots.every((id: unknown) => typeof id === "string" && ids.includes(id))) {
                return failed("DESIGN_REVIEW_INVALID", "连续性报告没有绑定实际镜号");
              }
              if (issue.severity === "critical") {
                stages.continuity = { agent: name, ...reply };
                evidence.affectedShots = issue.affectedShots;
                return failed("DESIGN_CONTINUITY_CONFLICT", "连续性审查发现严重冲突，返回受影响的镜头");
              }
            }
          }
          done.add(name);
          return { ...reply, timing: Date.now() - start };
        } catch (error) { failure ??= error; throw error; }
        finally { times[name] = Date.now() - start; }
      };
      bound[name] = receiver;
    }
    const save = phase.saveCheckpoint;
    if (typeof save !== "function") return failed("DESIGN_CHECKPOINT_INVALID", "缺少断点保存入口");
    scoped.saveCheckpoint = (...args: unknown[]) => {
      verify("visualLanguage", "audioDesign", "continuityReview");
      verifyRows(ids, args[1], "设计断点");
      return Reflect.apply(save, phase, args);
    };
    // Native failure handlers write fallback fields. Never expose those to the caller.
    const reply = await Reflect.apply(execute, scoped, [{ ...state, shots: state.shots.map(shot => ({ ...shot })) }]);
    verify();
    if (reply.success !== true) return failed("DESIGN_PHASE_FAILED", "视听设计未完成");
    verify("visualLanguage", "audioDesign", "continuityReview");
    verifyRows(ids, reply.shots, "设计输出");
    evidence.status = "passed";
    return reply;
  } catch (error) {
    evidence.code = error instanceof CinematicSkillError ? error.code : "DESIGN_PHASE_FAILED";
    throw error;
  } finally { evidence.elapsedMs = Date.now() - started; }
}
