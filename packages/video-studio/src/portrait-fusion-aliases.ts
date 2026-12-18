import { isDeepStrictEqual } from "node:util";
import { nativeFieldRepairSynchronizer } from "./native-field-repair-sync.js";
import type { FusionVoiceovers } from "./fusion-voiceover.js";
import { promptFieldPolicy, SHOT_FIELD_SCHEMA_V2 } from "./prompt-contract.js";

type Row = Record<string, unknown>;
type Fields = Record<string, string>;
const row = (v: unknown): v is Row => v !== null && typeof v === "object" && !Array.isArray(v);
const keys = promptFieldPolicy(SHOT_FIELD_SCHEMA_V2, false).fields.map(f => f.key);
const repairs = new Set(["lighting", "color_palette", "camera_movement", "bright_constraint",
  "depth_of_field", "character", "audio", "transition", "director_instruction"]);

function requireMatch(ok: unknown, field: string): asserts ok {
  if (!ok) throw new Error("FUSION_ALIAS_UNVERIFIED:" + field);
}

function snapshot(fields: unknown): Fields {
  requireMatch(row(fields) && Object.keys(fields).length === keys.length
    && keys.every(key => Object.hasOwn(fields, key) && typeof fields[key] === "string" && fields[key].trim()), "fields");
  return { ...fields } as Fields;
}

interface RecordOfAssembly {
  id: string;
  original: Fields;
  corrected?: Fields;
  assembled?: Fields;
  prompt?: string;
}

/** Native _fuseSingleShot expands a copy before consistency checks. Track the
 * actual checked object through each synchronous mutation and into finalization.
 * A loaded draft, alternate object or unobserved edit has no such provenance. */
export function bindPortraitFusionAliases(scoped: Row, voiceovers: FusionVoiceovers) {
  const ensure = scoped._ensureFieldCompleteness;
  const assemble = scoped._assembleStandardPrompt;
  const finalize = scoped._finalizeShotResult;
  const native = scoped.consistencyChecker;
  requireMatch(typeof ensure === "function" && typeof assemble === "function" && typeof finalize === "function"
    && row(native) && voiceovers.size > 0, "agent");
  const fix = native.autoFix, audio = native._checkDialogueAudio, costume = native._checkCharacterCostume;
  requireMatch(typeof fix === "function" && typeof audio === "function" && typeof costume === "function", "checker");
  const records = new WeakMap<Row, RecordOfAssembly>();
  const checker = Object.create(native) as Row;
  scoped.consistencyChecker = checker;
  scoped._ensureFieldCompleteness = async (shot: Row, ...args: unknown[]) => {
    const result = await Reflect.apply(ensure, scoped, [shot, ...args]);
    requireMatch(typeof shot.shotId === "string" && row(result?.fields) && !records.has(result.fields), "scope");
    const original = snapshot(result.fields);
    const locked = voiceovers.get(shot.shotId);
    if (locked) requireMatch(original.dialogue === locked.line, "dialogue");
    records.set(result.fields, { id: shot.shotId, original });
    return result;
  };

  // The native rule looks for 人声 or 对话 and otherwise inserts a dialogue
  // direction. Only a bound voiceover explicitly named in this sound field
  // qualifies as speech. The checker's view never changes the authored audio.
  checker._checkDialogueAudio = (fields: Row, ...args: unknown[]) => {
    const record = records.get(fields);
    const lock = record && voiceovers.get(record.id);
    const view = lock && lock.line === fields.dialogue && typeof fields.audio === "string"
      && /旁白|画外音/u.test(fields.audio) ? { ...fields, audio: "人声，" + fields.audio } : fields;
    return Reflect.apply(audio, checker, [view, ...args]);
  };
  checker._checkCharacterCostume = (fields: Row, ...args: unknown[]) => {
    const record = records.get(fields);
    const lock = record && voiceovers.get(record.id);
    const absent = lock?.cast === false && typeof fields.character === "string"
      && fields.character.startsWith("无人物出场，")
      && (fields.portraits === "NONE" || fields.portraits === "无角色出场，不适用")
      && ["costume", "makeup"].every(key => fields[key] === "无角色出场，不适用");
    return Reflect.apply(costume, checker, [absent ? { ...fields, costume: "" } : fields, ...args]);
  };
  checker.autoFix = (shot: Row, ...args: unknown[]) => {
    const record = row(shot.fields) && records.get(shot.fields);
    requireMatch(record && record.id === shot.shotId && !record.corrected && !record.assembled
      && isDeepStrictEqual(record.original, shot.fields), "before-fix");
    const result = Reflect.apply(fix, checker, [shot, ...args]);
    const corrected = snapshot(result?.fields);
    for (const key of keys) requireMatch(repairs.has(key) || corrected[key] === record.original[key], key);
    record.corrected = corrected;
    return result;
  };
  scoped._assembleStandardPrompt = (shot: Row, fields: Row, ...args: unknown[]) => {
    const record = records.get(fields);
    requireMatch(record && record.id === shot.shotId && !record.assembled
      && isDeepStrictEqual(record.corrected ?? record.original, fields), "before-assembly");
    const before = record.corrected ?? record.original;
    const prompt = Reflect.apply(assemble, scoped, [shot, fields, ...args]);
    requireMatch(typeof prompt === "string" && prompt.trim(), "prompt");
    const assembled = snapshot(fields);
    for (const key of keys) requireMatch(key === "audio" || assembled[key] === before[key], key);
    record.assembled = assembled;
    record.prompt = prompt;
    return prompt;
  };
  scoped._finalizeShotResult = (shot: Row, result: Row, ...args: unknown[]) => {
    const record = row(result.fields) && records.get(result.fields);
    requireMatch(record && record.assembled && shot.shotId === record.id && result.shotId === record.id
      && result.prompt === record.prompt && isDeepStrictEqual(result.fields, record.assembled), "finalize");
    records.delete(result.fields as Row);
    const current = { ...result };
    for (const key of keys) {
      requireMatch(result[key] === record.original[key], key);
      current[key] = record.assembled[key];
    }
    return Reflect.apply(finalize, scoped, [shot, current, ...args]);
  };
}

/** The native merge copies snake_case, leaving Phase 2's camelCase values on
 * the wrapper. Replace only demonstrably inherited values before timing runs. */
export function projectPortraitFusionAliases(merged: Row[], previous: Row[]): Row[] {
  requireMatch(merged.length > 0 && previous.length === merged.length, "count");
  const seen = new Set<string>();
  return merged.map((shot, index) => {
    const source = previous[index]!;
    const id = shot.shotId;
    requireMatch(typeof id === "string" && id.trim() && !seen.has(id) && source.shotId === id
      && [shot, source].every(item => item.shot_id === undefined || item.shot_id === id)
      && shot.duration === source.duration, "shot");
    seen.add(id);
    const fields = snapshot(shot.fields);
    const projected = { ...shot };
    for (const key of keys) {
      requireMatch(shot[key] === fields[key], key);
      const alias = key.replace(/_([a-z])/gu, (_, letter: string) => letter.toUpperCase());
      if (key === alias || !Object.hasOwn(shot, alias) || shot[alias] === fields[key]) continue;
      requireMatch(Object.hasOwn(source, alias) && isDeepStrictEqual(shot[alias], source[alias]), key);
      projected[alias] = fields[key];
    }
    return projected;
  });
}

/** Phase 3.5 normally writes one top-level alias only. Verify the native
 * parser and action log for this exact batch before updating sibling fields. */
export function portraitRepairAliases(shot: unknown, requested: unknown) {
  return nativeFieldRepairSynchronizer(shot, requested, keys);
}
