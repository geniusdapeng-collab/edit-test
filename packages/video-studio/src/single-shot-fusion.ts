import type { FusionVoiceovers } from "./fusion-voiceover.js";
import { isDeepStrictEqual } from "node:util";
import { nativeProductionResponseCurrent, nativeReasonBlankJson, nativeReasonFailure } from "./llm-adapter.js";
import { productionCorrection } from "./production-correction.js";
import { parseStrictSceneJsonObject } from "./scene-json-comma-recovery.js";

type Row = Record<string, unknown>;
const row = (v: unknown): v is Row => Boolean(v && typeof v === "object" && !Array.isArray(v));
const example = '{"shots":[{"shotId":"SC01","fields":{...}}]}';
const flat = "只输出一个扁平 JSON 对象。以【目标JSON结构示例】为唯一输出模板，按原键逐一填写非空字符串，每键恰好一次。"
  + "时间轴、排除项和转场动机都写在对应的字符串内，不添加键、数组或嵌套对象。"
  + "相邻字段用英文逗号分隔，正文引语用中文引号，英文双引号、反斜杠和换行须转义，最后一项不加逗号。"
  + "核对结尾的双引号和右花括号。相邻镜头、制作资料与审核记录仅供取材，不复制其键名。";

const lowerLimits = ` scene ≥ 100 | lighting ≥ 100 | composition ≥ 80 | action ≥ 100
 camera_movement ≥ 60 | timeline ≥ 100 | director_instruction ≥ 60
 color_palette ≥ 60 | depth_of_field ≥ 60 | audio ≥ 60`;
const labels = "2. 按标准字段输出:【约束】【基础】【场景】【灯光/照明】【构图】【色彩/色调】【景深】【运镜】【角色】【服装】【化妆】【动作】【道具】【定妆照】【台词】【时间轴】【情绪】【节奏】【转场】【音频】【负面约束】【明亮约束】【角色约束】【导演指令】【角色一致性】";

function replaceRule(text: string, rule: string, replacement: string) {
  const parts = text.split("\n" + rule + "\n");
  if (parts.length !== 2) throw new Error("FUSION_SINGLE_TEMPLATE_CHANGED");
  return parts.join("\n" + replacement + "\n");
}

export function unifyFusionLimits(footer: string): string {
  return replaceRule(footer, lowerLimits, " 字符数采用上方【最低字符数要求】的较高下限。")
    .replace("其余字段 ≥ 30 字符\n", "其余字段按实有内容填写，已定原句、规格和不适用声明不扩写。\n");
}

/** A serial fusion dispatch has exactly one authoritative ID. Preserve every
 * value and the original response content. Only adapt the JSON envelope. */
export function singleShotRequest(prompt: unknown, schema: Row, deriveAbsence = false,
    decisions?: ReadonlyMap<string, Row>, voiceovers?: FusionVoiceovers) {
  if (typeof prompt !== "string" || !Array.isArray(schema.shots) || schema.shots.length !== 1
    || !row(schema.shots[0]) || !row(schema.shots[0].fields) || typeof schema.shots[0].shotId !== "string"
    || !schema.shots[0].shotId.trim() || !isDeepStrictEqual(schema.required, ["shots"])
    || !isDeepStrictEqual(schema.requiredArrays, ["shots"]) || schema.rejectEmptyArray !== true) {
    throw new Error("FUSION_SINGLE_SCHEMA_INVALID");
  }
  const { shotId, fields } = schema.shots[0];
  const nativeKeys = Object.keys(fields);
  if (nativeKeys.length !== 25 || nativeKeys.some(k => !/^[a-z_]+$/u.test(k) || fields[k] !== "")
    || !["portraits", "timeline", "action", "constraint", "dialogue"].every(k => nativeKeys.includes(k))) {
    throw new Error("FUSION_SINGLE_FIELDS_INVALID");
  }
  // Keep the original material between the system and the pinned batch footer
  // intact. The native numbered list, Chinese labels and schema differ in order.
  const system = "输出严格JSON:" + example;
  const end = "\n输出:" + example;
  const a = prompt.indexOf(system), b = prompt.lastIndexOf(end);
  const list = prompt.indexOf("【25个字段】按此顺序:");
  const limits = prompt.indexOf("【最低字符数要求】");
  const footer = prompt.lastIndexOf("\n【字段最低字符数 - 硬性要求", b);
  if (a < 0 || list < a + system.length || limits <= list || footer <= limits || b <= footer) {
    throw new Error("FUSION_SINGLE_TEMPLATE_CHANGED");
  }
  const entries = [...prompt.slice(list, limits).matchAll(/^(\d+)\. ([a-z_]+): /gmu)];
  const keys = entries.map(match => match[2]!);
  if (new Set(keys).size !== 25 || keys.length !== 25
    || entries.some((match, i) => Number(match[1]) !== i + 1 || !nativeKeys.includes(match[2]!))) {
    throw new Error("FUSION_SINGLE_FIELDS_INVALID");
  }
  const template: Record<string, string> = { shotId, ...Object.fromEntries(keys.map(k => [k, ""])) };
  const header = prompt.slice(0, limits);
  const fixed: Record<string, string> = {};
  if (header.includes('14. portraits: 固定为"无角色出场，不适用"')
    && header.includes('15. dialogue: 固定输出"无台词"。')) {
    const markers = { costume: "无角色出场，不适用", makeup: "无角色出场，不适用",
      portraits: "无角色出场，不适用", dialogue: "无台词" };
    if (!deriveAbsence) Object.assign(template, markers);
    else {
      Object.assign(fixed, markers);
      for (const key of Object.keys(fixed)) delete template[key];
    }
  }
  if (deriveAbsence && !Object.keys(fixed).length) throw new Error("FUSION_SINGLE_ABSENCE_UNVERIFIED");
  // Only approved creative values are removed. The native model still sees
  // the complete shot and supplies its own cross-check of cast, dialogue,
  // assets and restrictions. None can be manufactured from the draft.
  if (decisions) {
    const resolved = decisions.get(shotId)?.fields;
    if (!row(resolved)) throw new Error("FUSION_SINGLE_UNKNOWN_SHOT");
    const retain = new Set(["character", "costume", "makeup", "portraits", "constraint", "dialogue",
      "character_constraint", "consistency", "negative"]);
    for (const key of keys) {
      if (retain.has(key) || !Object.hasOwn(resolved, key)) continue;
      const value = resolved[key];
      if (typeof value !== "string" || !value.trim()) throw new Error("FUSION_SINGLE_EMPTY_DECISION");
      fixed[key] = value;
      delete template[key];
    }
  }
  const spoken = voiceovers?.get(shotId);
  if (spoken) {
    const resolved = decisions?.get(shotId)?.fields;
    if (deriveAbsence || !row(resolved) || !spoken.line || resolved.dialogue !== "仅画外旁白：「" + spoken.line + "」") {
      throw new Error("FUSION_SINGLE_VOICEOVER_CONFLICT");
    }
    fixed.dialogue = spoken.line;
    delete template.dialogue;
    if (!spoken.cast) {
      if (resolved.portraits !== "NONE") throw new Error("FUSION_SINGLE_VOICEOVER_CONFLICT");
      for (const key of ["costume", "makeup", "portraits"]) {
        fixed[key] = key === "portraits" ? resolved.portraits : "无角色出场，不适用";
        delete template[key];
      }
    }
  }
  const dynamic = keys.filter(key => !Object.hasOwn(fixed, key));
  let rules = unifyFusionLimits(prompt.slice(footer, b));
  rules = replaceRule(rules, labels, "2. 只用模板中的英文键名。中文字段标题只说明内容。");
  rules = replaceRule(rules, " 全部 25 个字段必须全部输出,禁止省略任何一个。", " 本次模板内各项均不得省略。");
  let source = prompt.slice(a + system.length, footer);
  if (decisions) {
    // Replace only the pinned template region. Preserve the rest byte for byte,
    // especially quotations and numbers that happen to resemble template rules.
    const lineEnd = prompt.indexOf("\n", prompt.indexOf("\n", limits) + 1);
    if (lineEnd <= limits || lineEnd >= footer || !prompt.slice(limits, lineEnd).includes("scene≥120")) {
      throw new Error("FUSION_SINGLE_TEMPLATE_CHANGED");
    }
    source = prompt.slice(a + system.length, list) + "【本次待创作字段】\n"
      + entries.filter(match => dynamic.includes(match[2]!)).map(match => {
        const begin = list + match.index!;
        return prompt.slice(begin, prompt.indexOf("\n", begin));
      }).join("\n") + "\n按可见动作、镜内关系与声画要求表达，禁止凑字。" + prompt.slice(lineEnd, footer);
    rules = rules.replace("【字段最低字符数 - 硬性要求,不达标会被打回重写】", "【本镜完整性要求】")
      .replace("字符数采用上方【最低字符数要求】的较高下限。", "按实际内容核验，不按字数补写。")
      .replace("【精炼要求 - 与字符数同等重要,违反同样打回】", "【精炼要求】");
    rules += "\n本镜以下决定由程序还原，禁止重复输出、替换或缩写这些键及其内容。" + JSON.stringify(fixed);
  }
  const context = prompt.slice(0, a) + flat + source + rules
    + prompt.slice(b + end.length) + "\n本次唯一镜号为 " + JSON.stringify(shotId)
    + "。没有后镜也要写清落幅、环境音如何结束及与上镜的衔接。";
  const text = context + (deriveAbsence ? "\n服装、妆造、定妆照和台词由本次无人、无台词合同给定。不要输出这些键。" : "")
    + (spoken ? "\n本镜已审原句仅作画外旁白，人物不开口。发声时点和语气属于音频说明。不得另写台词或重复输出已定字段。" : "")
    + "\n只返回 shotId 及本镜 " + dynamic.length + " 个字段，共 " + (dynamic.length + 1) + " 个键。";
  function verify(result: unknown, allowed: readonly string[]) {
    if (nativeReasonFailure(result) === "json-syntax") throw new Error("FUSION_SINGLE_JSON_SYNTAX");
    if (nativeReasonBlankJson(result)) throw new Error("FUSION_SINGLE_BLANK_JSON");
    if (!row(result) || result.success !== true || typeof result.content !== "string") throw new Error("FUSION_SINGLE_UNAVAILABLE");
    const parsed = parseStrictSceneJsonObject(result.content);
    if (!parsed || !isDeepStrictEqual(parsed, result.data)) throw new Error("FUSION_SINGLE_RAW_MISMATCH");
    if (parsed.shotId !== shotId) throw new Error("FUSION_SINGLE_ID_MISMATCH");
    for (const [key, value] of Object.entries(parsed)) {
      if (key !== "shotId" && !allowed.includes(key)) throw new Error("FUSION_SINGLE_EXTRA_KEY");
      if (typeof value !== "string") throw new Error("FUSION_SINGLE_FIELD_TYPE");
    }
    const missing = allowed.filter(key => !Object.hasOwn(parsed, key) || !(parsed[key] as string).trim());
    return { result, parsed, missing };
  }
  function assemble(primary: ReturnType<typeof verify>, completion?: ReturnType<typeof verify>) {
    const values = { ...primary.parsed, ...completion?.parsed, ...fixed };
    if (keys.some(key => typeof values[key] !== "string" || !values[key].trim())) throw new Error("FUSION_SINGLE_INCOMPLETE");
    const fields = Object.fromEntries(keys.map(key => [key, values[key]]));
    return { ...primary.result, content: primary.result.content, ...(deriveAbsence || decisions ? { derivedFields: fixed } : {}),
      ...(completion ? { completion: completion.result } : {}), data: { shots: [{ shotId, fields }] } };
  }
  return {
    prompt: text, schema: template, shotId,
    unpack(result: unknown) { return assemble(verify(result, dynamic)); },
    async complete(result: unknown, fill: (text: string, shape: Row) => Promise<unknown>) {
      const primary = verify(result, dynamic);
      const { missing } = primary;
      if (!missing.length) return assemble(primary);
      if (missing.length > 3) throw new Error("FUSION_SINGLE_INCOMPLETE");
      // A separate content request, scoped to absent text. Never resend the
      // original, override a value, or use a parser exception as authorization.
      const shape = { shotId, ...Object.fromEntries(missing.map(k => [k, template[k]])) };
      const message = context + "\n【本镜已生成的原文，仅供参照】\n" + primary.result.content
        + "\n【本次只输出缺少的字段】保持相同 shotId。仅生成 " + JSON.stringify(missing)
        + " 的新内容。上文的完整字段清单仅作要求参考。仅返回末尾小模板内的键，禁止重复已有正文。";
      const completion = verify(await fill(message, shape), missing);
      if (completion.missing.length) throw new Error("FUSION_SINGLE_FILL_INCOMPLETE");
      return assemble(primary, completion);
    },
  };
}

/** Applied only to the current no-cast, portrait or explicitly controlled receiver, after the normal
 * deadline bridge. A failure must not cause the vendor's truncated fallback
 * or the following shot to issue another billable request. */
export function bindSingleShotFusion(scoped: Row, deriveAbsence = false, decisions?: ReadonlyMap<string, Row>, portrait = false,
    voiceovers?: FusionVoiceovers) {
  const getter = scoped._getLLMEngine;
  const process = scoped.process;
  if (typeof getter !== "function" || typeof process !== "function") throw new Error("FUSION_SINGLE_AGENT_INVALID");
  const call = scoped._callLLM;
  if (typeof call === "function") {
    scoped._callLLM = (prompt: unknown, schema: unknown, fallback: unknown, options: unknown) => {
      // Native critical recovery discards most of the shot brief and can also
      // send via another engine. A single-shot envelope has no such recovery.
      const bound = row(schema) && Object.hasOwn(schema, "shots")
        ? { ...(row(options) ? options : {}), critical: false, maxRetries: 1 } : options;
      return Reflect.apply(call, scoped, [prompt, schema, fallback, bound]);
    };
  }
  const verified = new Map<string, Record<string, unknown>>();
  if (decisions) {
    if (typeof scoped._ensureFieldCompleteness !== "function") throw new Error("FUSION_SINGLE_AGENT_INVALID");
    // The strict parser above already verified every key and completed at
    // most three missing values. The old minimum-length fill would ask the
    // model for the locked text a second time. Require the very same 25 values.
    scoped._ensureFieldCompleteness = async (shot: Row, fields: unknown) => {
      const id = String(shot.shotId);
      const checked = verified.get(id);
      if (!checked || !isDeepStrictEqual(checked, fields)) throw new Error("FUSION_SINGLE_REASSEMBLY_MISMATCH");
      verified.delete(id);
      return { fields, usedRuleFallback: false };
    };
  }
  const sent = new Set<string>();
  let failure: Error | undefined;
  const rejected = () => ({ success: false, retryable: false, error: failure?.message ?? "FUSION_SINGLE_STOPPED" });
  scoped._getLLMEngine = () => {
    const engine = Reflect.apply(getter, scoped, []);
    if (!row(engine) || typeof engine.reasonStructured !== "function") return engine;
    const send = engine.reasonStructured;
    const privateEngine = Object.create(engine) as Row;
    privateEngine.reasonStructured = async (prompt: unknown, schema: unknown, options: unknown) => {
      if (failure) return rejected();
      const targeted = portrait && row(schema) && typeof schema.shotId === "string" && row(schema.fields);
      if (!row(schema) || !Object.hasOwn(schema, "shots") && !targeted) return Reflect.apply(send, engine, [prompt, schema, options]);
      try {
        const dispatch = (text: string, shape: Row, opts: Row) => Reflect.apply(send, engine, [text, shape, opts]);
        if (targeted) {
          const id = String(schema.shotId);
          const baseline = verified.get(id);
          if (!baseline || typeof prompt !== "string" || !row(options)) throw new Error("FUSION_SINGLE_FILL_UNBOUND");
          verified.delete(id);
          return await portraitFill(dispatch, prompt, id, schema.fields as Row, baseline, options);
        }
        const request = singleShotRequest(prompt, schema, deriveAbsence, decisions, voiceovers);
        if (sent.has(request.shotId)) throw new Error("FUSION_SINGLE_DUPLICATE");
        sent.add(request.shotId);
        const opts = row(options) ? options : {};
        const correct = portrait ? productionCorrection(dispatch, opts) : undefined;
        const result = await dispatch(request.prompt, request.schema, opts);
        if (portrait && !nativeProductionResponseCurrent(result)) throw new Error("FUSION_SINGLE_UNMEASURED");
        const full = correct && nativeReasonFailure(result) === "json-syntax"
          ? request.unpack(await correct(result, request.prompt + "\n上次 JSON 语法错误。仅修正格式，逐键检查引号、逗号和闭合符号。", request.schema))
          : await request.complete(result, (text, shape) => correct
            ? correct(result, text, shape) : dispatch(text, shape, { ...opts, maxRetries: 1 }));
        if (decisions || portrait) verified.set(request.shotId, structuredClone(full.data.shots[0]!.fields));
        return full;
      } catch (error) {
        const code = error instanceof Error && /^FUSION_SINGLE_[A-Z_]+$/u.test(error.message)
          ? error.message : "FUSION_SINGLE_UNAVAILABLE";
        failure = new Error(code + ": 单镜生成未核实，停止本批后续请求");
        return rejected();
      }
    };
    return privateEngine;
  };
  scoped.process = async (...args: unknown[]) => {
    const result = await Reflect.apply(process, scoped, args);
    if (failure) throw failure;
    return result;
  };
}

const minimum = {
  scene: 120, lighting: 150, composition: 100, action: 120, camera_movement: 100,
  timeline: 200, director_instruction: 80, color_palette: 80, depth_of_field: 80, audio: 100,
};

// Native completeness still selects the fields that need length repair.
// The batch example in its system prefix contradicts the targeted schema.
// Adapt just that prefix and keep the supplied shot and all portrait rules.
async function portraitFill(send: (text: string, shape: Row, opts: Row) => Promise<unknown>, prompt: string,
    shotId: string, fields: Row, baseline: Row, options: Row) {
  const limits: Record<string, number> = minimum;
  const short = (key: string, value: unknown) => typeof value !== "string" || value.trim().length < (limits[key] ?? 1);
  const keys = Object.keys(fields);
  if (!keys.length || keys.some(key => fields[key] !== "" || !Object.hasOwn(baseline, key) || !short(key, baseline[key]))) {
    throw new Error("FUSION_SINGLE_FILL_SCOPE");
  }
  const marker = "输出严格JSON:" + example;
  const at = prompt.indexOf(marker);
  if (at < 0 || at > prompt.indexOf("【25个字段】按此顺序:")) throw new Error("FUSION_SINGLE_TEMPLATE_CHANGED");
  const instruction = "本次按末尾模板只补一个镜头。顶层只有 shotId 和 fields。fields 内每个键填写一个非空字符串，"
    + "时间轴也只写字符串。下方字段定义只供参考。保留本镜人物、动作、声源和已审原句。";
  const source = prompt.slice(0, at) + instruction + prompt.slice(at + marker.length);
  const message = (scope: string[]) => source + "\n只返回镜号 " + JSON.stringify(shotId)
    + " 及下列 fields。各项最低字符数为 " + JSON.stringify(Object.fromEntries(scope.map(key => [key, limits[key] ?? 1])))
    + "。按镜内可见细节与声画关系写足，禁止复制凑字，禁止多填键。";
  const check = (response: unknown, scope: string[]) => {
    if (!nativeProductionResponseCurrent(response) || !row(response) || response.success !== true
      || !row(response.data) || response.data.shotId !== shotId || Object.keys(response.data).length !== 2
      || !row(response.data.fields)) throw new Error("FUSION_SINGLE_FILL_UNVERIFIED");
    const source = response.data.fields;
    // The fill consumer reads only the requested missing fields. A model that
    // adds another harmless key must not poison the whole batch: project the
    // response to the requested scope and validate exactly those values.
    const values = Object.fromEntries(scope.map(key => [key, source[key]]));
    if (scope.some(key => Object.hasOwn(source, key) && typeof source[key] !== "string")) {
      throw new Error("FUSION_SINGLE_FILL_SCOPE");
    }
    return { values, missing: scope.filter(key => short(key, values[key])) };
  };
  const correct = productionCorrection(send, options);
  const result = await send(message(keys), { shotId, fields }, options);
  const first = check(result, keys);
  if (!first.missing.length) return { ...result as Row, data: { shotId, fields: first.values } };
  if (first.missing.length > 3) throw new Error("FUSION_SINGLE_FILL_INCOMPLETE");
  const shape = { shotId, fields: Object.fromEntries(first.missing.map(key => [key, ""])) };
  const completion = await correct(result, message(first.missing) + "\n上次仅这些字段缺失或不足字数。只修正末尾模板列出的项。", shape);
  const last = check(completion, first.missing);
  if (last.missing.length) throw new Error("FUSION_SINGLE_FILL_INCOMPLETE");
  return { ...result as Row, completion, data: { shotId, fields: { ...first.values, ...last.values } } };
}

/** A rejected native shot invalidates the batch even if native catch handlers
 * later recover it. Stop before repeat dispatch or writing a rejected draft.
 * Inside one primary request the existing authority still owns any proven,
 * bounded syntax correction and its receipts. */
export function bindFusionStop(scoped: Row, flatEnvelope: boolean, portrait = false): void {
  if (portrait && !flatEnvelope) {
    bindSingleShotFusion(scoped, false, undefined, true);
    flatEnvelope = true;
  }
  const batch = scoped._buildBatchPrompt, ensure = scoped._ensureFieldCompleteness;
  const process = scoped.process, fuse = scoped._fuseSingleShot, call = scoped._callLLM;
  if (typeof batch !== "function" || typeof ensure !== "function" || typeof process !== "function"
    || typeof fuse !== "function" || typeof call !== "function") return;
  if (!flatEnvelope) scoped._buildBatchPrompt = (...args: unknown[]) => {
    const text = Reflect.apply(batch, scoped, args);
    const at = typeof text === "string" ? text.lastIndexOf("\n【字段最低字符数 - 硬性要求") : -1;
    if (at < 0) throw new Error("FUSION_SINGLE_TEMPLATE_CHANGED");
    return text.slice(0, at) + unifyFusionLimits(text.slice(at));
  };
  let stopped: Error | undefined;
  function stop(error: unknown): never {
    stopped ??= error instanceof Error ? error : new Error("FUSION_DISPATCH_UNVERIFIED");
    throw stopped;
  }
  const check = () => { if (stopped) throw stopped; };
  scoped._callLLM = async (prompt: unknown, schema: unknown, fallback: unknown, options: unknown) => {
    check();
    const targeted = row(schema) && typeof schema.shotId === "string" && row(schema.fields);
    const reply = await Reflect.apply(call, scoped, [prompt, schema, fallback,
      targeted ? { ...(row(options) ? options : {}), maxRetries: 1 } : options]);
    if (targeted) {
      const fields = reply?.result?.fields;
      if (reply?.degraded || reply?.result?.shotId !== schema.shotId || !row(fields)
        || !isDeepStrictEqual(Object.keys(fields).sort(), Object.keys(schema.fields as Row).sort())) {
        return stop(new Error("FUSION_FILL_SCOPE_INVALID"));
      }
    }
    return reply;
  };
  // This method is reached only after the vendor has marked the result
  // irreversibly degraded. No additional grouped or default fill is useful.
  scoped._batchMinimalLLMDegradation = () => stop(new Error("FUSION_FILL_INCOMPLETE"));
  scoped._ensureFieldCompleteness = async (...args: unknown[]) => {
    check();
    const result = await Reflect.apply(ensure, scoped, args);
    check();
    if (result?.usedRuleFallback || !row(result?.fields)) return stop(new Error("FUSION_FILL_INCOMPLETE"));
    const fields = result.fields;
    const insufficient = Object.entries(minimum).filter(([key, limit]) =>
      result.missingFields?.includes(key) && (typeof fields[key] !== "string" || fields[key].trim().length < limit));
    if (insufficient.length) return stop(new Error("FUSION_FILL_TOO_SHORT: " + insufficient.map(([key]) => key).join(",")));
    return result;
  };
  scoped._fuseSingleShotWithDeadline = async (shot: Row, ratio: unknown, cast: unknown, blueprint: unknown,
      deadline: number, track?: () => void) => {
    check();
    try {
      const budget = deadline - Date.now();
      if (!Number.isFinite(budget) || budget < 30_000) return stop(new Error("FUSION_SHOT_BUDGET_EXHAUSTED"));
      track?.();
      const result = await Reflect.apply(fuse, scoped, [shot, ratio, cast, blueprint, budget]);
      check();
      if (!result || result.degraded || result.error || result.degradeReason || result.shotId !== shot.shotId) {
        return stop(new Error("FUSION_SHOT_UNVERIFIED"));
      }
      return result;
    } catch (error) { return stop(error); }
  };
  for (const key of ["_fillMissingFieldsWithRetry", "_extractFieldsFromShot", "_fastFallback",
    "_saveSubCheckpoint", "_clearSubCheckpoint"]) {
    const original = scoped[key];
    if (typeof original === "function") scoped[key] = (...args: unknown[]) => {
      check();
      return Reflect.apply(original, scoped, args);
    };
  }
  scoped.process = async (...args: unknown[]) => {
    const output = await Reflect.apply(process, scoped, args);
    check();
    return output;
  };
}
