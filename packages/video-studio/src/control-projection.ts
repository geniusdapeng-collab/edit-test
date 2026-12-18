import { isDeepStrictEqual } from "node:util";
import { resolveControls, type ControlShot, type ShotControlPlan } from "./shot-controls.js";
import { isNoSpeechDeclaration } from "./dialogue-contract.js";
import { readCinematicDirectives } from "./cinematic-skill-policy.js";
import { negativePortrait } from "./no-cast-projection.js";
import { promptFieldPolicy, sha256Json, SHOT_FIELD_SCHEMA_V2, type PromptContract } from "./prompt-contract.js";
import type { PromptCompileOptions } from "./prompt-compiler.js";

type Row = Record<string, unknown>;
const record = (o: unknown): o is Row => !!o && typeof o === "object" && !Array.isArray(o);
const asCamel = (name: string) => name.replace(/_(\w)/gu, (_, c: string) => c.toUpperCase());
function fail(code: string, id: string, field: string): never {
  throw new Error([code, id, field].join(":"));
}

function assertLine(s: ControlShot, source: Row, fields: Row) {
  const check = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.length === 0 ? s.line === null : value.length === 1 && check(value[0]);
    if (record(value)) return check(value.text ?? value.line ?? value.string ?? value.blocks);
    if (typeof value !== "string") return false;
    const text = value.trim();
    if (s.line === null) return !text || isNoSpeechDeclaration(text);
    if (text === s.line) return true;
    const quotes = Array.from(text.matchAll(/[“「"]([^”」"]+)[”」"]/gu));
    return (
      quotes.length === 1 &&
      quotes[0]?.[1] === s.line &&
      text.endsWith(quotes[0]![0]) &&
      !/[“「"”」]/u.test(text.slice(0, quotes[0]?.index))
    );
  };
  if (!check(fields.dialogue)) fail("CONTROL_DIALOGUE_MISMATCH", s.shotId, "dialogue");
  for (const node of [source, fields])
    for (const key of ["dialogueBlocks", "dialogue_blocks", "dialogueText", "dialogue"]) {
      if (node[key] !== undefined && !check(node[key])) fail("CONTROL_DIALOGUE_MISMATCH", s.shotId, key);
    }
}

/** No implicit order rematching, no metadata substitution, no rewriting of reference bytes or delivery. */
export function projectControlSources(plan: ShotControlPlan, sources: readonly Row[], titleCard?: boolean) {
  const resolved = resolveControls(plan);
  const issue = resolved.issues[0];
  if (issue) fail(issue.code, issue.shotId, issue.field);
  if (sources.length !== plan.shots.length) fail("CONTROL_ORDER_DRIFT", "project", "count");
  return sources.map((original, index) => {
    const s = plan.shots[index]!;
    const source = structuredClone(original);
    const id = s.shotId;
    if ((source.shotId ?? source.shot_id) !== id || (source.shot_id !== undefined && source.shot_id !== id))
      fail("CONTROL_ORDER_DRIFT", id, "shotId");
    if (source.duration !== s.duration) fail("CONTROL_TIMING_UNSAT", id, "duration");
    const opening = titleCard !== false && (source.sceneType === "opening" || /^S?C?00(?:$|[-_])/i.test(id));
    if (opening !== !!s.opening) fail("CONTROL_OPENING_CONFLICT", id, "opening");
    if (!record(source.fields)) fail("CONTROL_SOURCE_MISSING", id, "fields");
    const fields = source.fields;
    const control = resolved.shots[index]!;
    const policy = promptFieldPolicy(SHOT_FIELD_SCHEMA_V2, opening);
    // Mixed spelling or an explicit empty canonical value cannot resurrect a stale alias.
    for (const { key } of policy.fields) {
      const alias = asCamel(key);
      if (alias !== key && Object.hasOwn(fields, alias)) {
        if (Object.hasOwn(fields, key) && !isDeepStrictEqual(fields[key], fields[alias]))
          fail("CONTROL_ALIAS_CONFLICT", id, key);
        fields[key] = fields[alias];
        delete fields[alias];
      }
      if (key === "dialogue") continue;
      const present = [fields[key], source[key], source[alias]].filter((v) => v !== undefined);
      if (present.some((v) => !isDeepStrictEqual(v, present[0]))) fail("CONTROL_ALIAS_CONFLICT", id, key);
      if (!Object.hasOwn(fields, key) && present.length) fields[key] = present[0];
      if (
        Object.hasOwn(fields, key) &&
        (fields[key] === null || fields[key] === undefined || String(fields[key]).trim() === "")
      ) {
        if (!(!s.cast && ["makeup", "costume", "portraits"].includes(key))) fail("CONTROL_EMPTY_FIELD", id, key);
      }
    }
    assertLine(s, source, fields);
    const personAbsent =
      source.noPeople === true ||
      /^(?:本镜|画面|全片)?(?:无人(?:物)?|无角色|无任何人物|无任何角色|no people|product-only)/iu.test(
        String(fields.character ?? ""),
      );
    if (personAbsent === s.cast) fail("CONTROL_CAST_MISMATCH", id, "character");
    if (!s.cast) {
      const portrait = fields.portraits;
      if (
        portrait !== undefined &&
        !negativePortrait(portrait) &&
        !(Array.isArray(portrait) && !portrait.length) &&
        !["无", "NA", "NOT_APPLICABLE"].includes(String(portrait))
      )
        fail("CONTROL_ASSET_MISMATCH", id, "portraits");
      for (const k of ["costume", "makeup"]) {
        if (
          fields[k] &&
          !/^(?:无(?:角色|人物)(?:出场|出镜)?[，,]?)?(?:本字段)?不适用[。.]?$|^(?:NONE|无|N\/A)$/iu.test(
            String(fields[k]),
          )
        )
          fail("CONTROL_CAST_MISMATCH", id, k);
      }
    } else if (!fields.character || negativePortrait(fields.portraits))
      fail("CONTROL_CAST_MISMATCH", id, "portraits");
    const required: Record<string, string> = {};
    for (const [key, value] of Object.entries(control.fields)) {
      let text = value;
      if (key === "portraits" && s.cast) fail("CONTROL_ASSET_MISMATCH", id, key);
      if (["negative", "character_constraint", "consistency"].includes(key) || (key === "character" && s.cast)) {
        const previous = fields[key];
        if (typeof previous !== "string" || !previous.trim()) fail("CONTROL_SOURCE_MISSING", id, key);
        text = previous.includes(value) ? previous : previous + "；" + value;
      }
      if (key === "director_instruction") {
        // Preserve the verified technique from Phase 3 when rebinding the
        // director's purpose. Missing selection evidence still blocks G6.
        for (const directive of readCinematicDirectives(source)) {
          if (typeof fields[key] !== "string" || !fields[key].includes(directive.instruction))
            fail("CONTROL_DIRECTIVE_LOST", id, key);
          if (!text.includes(directive.instruction)) text += " " + directive.instruction;
        }
      }
      fields[key] = text;
      if (key !== "dialogue" && key !== "portraits") {
        for (const alias of [key, asCamel(key)]) if (Object.hasOwn(source, alias)) source[alias] = text;
      }
      required[key] = text;
    }
    source.shotId = id;
    return { source, required, previousSha256: sha256Json(original.fields), control };
  });
}

export function controlledCompile(
  options: PromptCompileOptions,
  required: Record<string, string>,
): PromptCompileOptions {
  return { ...options, requiredControls: { ...required } };
}

/** Every authored value is checked inside its own numbered line. Reviewer changes cannot relocate it. */
export function controlReceipt(plan: ShotControlPlan, contracts: readonly PromptContract[]) {
  const resolved = resolveControls(plan);
  if (resolved.issues.length || contracts.length !== plan.shots.length)
    fail("CONTROL_PROOF_MISMATCH", "project", "plan");
  let start = 0;
  const shots = contracts.map((c, i) => {
    const s = plan.shots[i]!,
      r = resolved.shots[i]!;
    const count = s.opening ? 30 : 25;
    if (c.shotId !== s.shotId || c.fieldCount !== count || c.request.parameters.duration_sec !== s.duration)
      fail("CONTROL_PROOF_MISMATCH", s.shotId, "contract");
    const at = start;
    start += s.duration;
    const fields = c.bindings.map((binding) => {
      const { field, promptSpan, assetApplicability, assets } = binding;
      const required = r.fields[field];
      if (required !== undefined) {
        const line = promptSpan && c.prompt.slice(promptSpan.start, promptSpan.end);
        if (
          field === "portraits"
            ? assetApplicability !== "not_applicable" || assets?.length
            : !line || !line.slice(line.indexOf("】") + 1).includes(required)
        )
          fail("CONTROL_NOT_DELIVERED", c.shotId, field);
      }
      return {
        field,
        from: r.sources[field] ?? (field === "constraint" ? "交付配置" : assets ? "档案" : "原生分镜"),
        locked: s.locked?.includes(field) ?? false,
        sha256: binding.valueSha256,
        span: promptSpan,
        channels: binding.channels,
        requestKeys: binding.requestKeys,
        downstream: binding.downstreamSpec,
        assetHashes: assets?.map((a) => a.sha256),
      };
    });
    if (Object.keys(r.fields).some((k) => !fields.some((f) => f.field === k)))
      fail("CONTROL_NOT_DELIVERED", c.shotId, "binding");
    return {
      shotId: s.shotId,
      at,
      duration: s.duration,
      earliestCut: r.earliestCut,
      fields,
      promptSha256: c.promptSha256,
      requestSha256: c.requestSha256,
      fieldsSha256: c.fieldsSha256,
      events: (s.events ?? []).map((e) => ({
        id: e.id,
        begin: at + e.start,
        end: at + e.end,
        protected: !!e.protectCut,
        sha256: sha256Json(e),
      })),
    };
  });
  return { schema: "edit.control-projection/v1", planSha256: sha256Json(plan), shots };
}

/** Preserve speaker and timing metadata. Never fabricate a second line or an approval. */
export function controlledHandoff(plan: ShotControlPlan, shots: Row[]) {
  if (shots.length !== plan.shots.length) fail("CONTROL_ORDER_DRIFT", "project", "handoff");
  return shots.map((shot, i) => {
    const s = plan.shots[i]!;
    if (shot.shotId !== s.shotId || shot.duration !== s.duration || !record(shot.fields))
      fail("CONTROL_ORDER_DRIFT", s.shotId, "handoff");
    assertLine(s, shot, shot.fields);
    const original = Array.isArray(shot.dialogue) ? shot.dialogue[0] : shot.dialogue;
    const dialogue = s.line === null ? [] : [{ ...(record(original) ? original : {}), text: s.line }];
    const old = shot.protectedRanges;
    if (old !== undefined && !Array.isArray(old)) fail("CONTROL_RANGE_INVALID", s.shotId, "protectedRanges");
    const ranges = (s.events ?? [])
      .filter((e) => e.protectCut)
      .map((e) => ({ inSeconds: e.start, outSeconds: e.end }));
    const out: Row = { ...shot, dialogue, protectedRanges: [...(old ?? []), ...ranges] };
    for (const key of Object.keys(shot.fields)) {
      if (["portraits", "dialogue", "sceneReferences"].includes(key)) continue;
      for (const alias of [key, asCamel(key)])
        if (Object.hasOwn(out, alias)) out[alias] = structuredClone(shot.fields[key]);
    }
    return out;
  });
}
