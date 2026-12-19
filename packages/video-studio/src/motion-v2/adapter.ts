/**
 * Edit Test integration for the Edit Mini advanced-motion v2 planner.
 *
 * Edit Test's native prompt package has 25 string fields.  The v2 planner was
 * written against Edit Mini's smaller "card" shape, so this adapter derives the
 * card from the already-normalised prompt package and writes the planner's
 * eight prompt fields back into it.  A project opts in with brief.motion.
 */
import { createHash } from "node:crypto";
import { coolQuota, planAdvancedMotion } from "./planner.js";
import { COOL_MIN_SHARE, MOTION_LIBRARY } from "./library.js";

export type Row = Record<string, unknown>;

export interface NarrativeMotionV2Application {
  schema: "edit-mini/motion-v2";
  library: string;
  digest: string;
  policy: {
    schema: "edit-mini/cool-quota-v1";
    minimumShare: number;
    total: number;
    minimum: number;
    count: number;
    share: number;
    satisfied: boolean;
    countedMotionIds: string[];
    excludedBasicIds: string[];
  };
  shots: Array<{ shotId: string; motionId: string; name: string; cool: boolean }>;
}

function object(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
}

function field(row: Row, key: string): string {
  const value = row[key];
  return typeof value === "string" ? value : "";
}

function needsMotionV2(brief: Row): boolean {
  return Boolean(object(brief.motion));
}

function motionLine(dialogue: string): string | null {
  if (!dialogue.trim() || /无台词|无对白|无人声|无人物|NONE|不适用/i.test(dialogue)) return null;
  const quoted = /[「『“"]([^」』”"]+)[」』”"]/u.exec(dialogue);
  if (quoted?.[1]?.trim()) return quoted[1].trim();
  const afterColon = /[：:]\s*(.+)$/u.exec(dialogue);
  return (afterColon?.[1] ?? dialogue).trim() || null;
}

function motionCast(row: Row, character: string): boolean {
  const portraits = row.portraits;
  if (Array.isArray(portraits)) return portraits.length > 0;
  if (typeof portraits === "string") {
    if (/^NONE|不绑定|无人物|不适用/u.test(portraits.trim())) return false;
    if (portraits.trim()) return true;
  }
  return Boolean(character.trim()) && !/^(无人物|无人出场|无人|NONE)/u.test(character.trim());
}

function motionFrame(shots: Row[], brief: Row, intent: string) {
  let cursor = 0;
  const beats: Row[] = [];
  const projected: Array<{ id: string; sourceId: string; start: number; seconds: number; card: Row }> = [];
  for (const [index, shot] of shots.entries()) {
    const sourceId = String(shot.shotId ?? shot.shot_id ?? "");
    if (!sourceId) throw new Error("MOTION_V2_SHOT_ID: missing");
    const id = "S" + String(index + 1).padStart(2, "0");
    const seconds = Number(shot.duration ?? shot.seconds);
    if (!Number.isSafeInteger(seconds) || seconds < 2 || seconds > 45) {
      throw new Error(`MOTION_V2_DURATION: ${id} must be a 2–45 second integer`);
    }
    const values = object(shot.fields);
    if (!values) throw new Error(`MOTION_V2_FIELDS: ${id} has no prompt fields`);
    const action = field(values, "action");
    const scene = field(values, "scene");
    const character = field(values, "character");
    const line = motionLine(field(values, "dialogue"));
    if (!action || !scene || !character) throw new Error(`MOTION_V2_FIELDS: ${id} lacks action/scene/character`);
    const cast = motionCast(values, character);
    const card: Row = {
      subject: character,
      cast,
      scene,
      action,
      line,
      purpose: field(values, "director_instruction"),
    };
    beats.push({ subject: character, cast, scene, action, line, purpose: card.purpose });
    projected.push({ id, sourceId, start: cursor, seconds, card });
    cursor += seconds;
  }
  const declared = Number(brief.duration);
  if (Number.isFinite(declared) && declared !== cursor) {
    throw new Error(`MOTION_V2_TOTAL: shots total ${cursor}s but brief.duration is ${declared}s`);
  }
  const style = field(object(brief) ?? {}, "style") || (object(shots[0]?.fields) ?? {}).baseline;
  const motion = object(brief.motion);
  if (!motion) throw new Error("MOTION_V2_CONFIG: brief.motion must be an object");
  const config = {
    language: typeof brief.language === "string" && brief.language ? brief.language : "zh",
    intent: intent || field(brief, "intent"),
    style: typeof style === "string" ? style : "",
    seconds: cursor,
    beats,
    motion,
  };
  return { config, shots: projected };
}

/**
 * Apply the same v2 picker and hard cool-quota to an Edit Test prompt package.
 * Returns null when the brief did not opt in.  A configured plan that cannot
 * satisfy the quota throws MOTION_COOL_QUOTA before the G6 review is created.
 */
export function applyNarrativeMotionV2(
  prompts: Row[],
  input: {
    brief: Row;
    intent: string;
    assemble: (shot: Row, fields: Row) => string;
  },
): NarrativeMotionV2Application | null {
  if (!needsMotionV2(input.brief)) return null;
  if (!Array.isArray(prompts) || !prompts.length) throw new Error("MOTION_V2_SHOTS: prompt package is empty");
  const prepared = motionFrame(prompts, input.brief, input.intent);
  const planned = planAdvancedMotion(prepared.config, prepared.shots) as {
    schema: string; library: string; policy: NarrativeMotionV2Application["policy"];
    shots: Array<{ shotId: string; motion_id: string; name: string; cool: boolean; fields: Row }>;
  };
  if (planned.schema !== "edit-mini/motion-v2") throw new Error("MOTION_V2_SCHEMA: planner returned an unrelated schema");
  const checked = coolQuota(planned.shots);
  if (!checked.satisfied || checked.count !== planned.policy.count || checked.minimum !== planned.policy.minimum) {
    throw new Error(`MOTION_COOL_QUOTA: ${checked.count}/${checked.total} is below ${checked.minimum}`);
  }
  const digest = createHash("sha256").update(JSON.stringify(planned.shots)).digest("hex");
  for (const [index, shot] of prompts.entries()) {
    const motion = planned.shots[index];
    const fields = object(shot.fields);
    const internalId = "S" + String(index + 1).padStart(2, "0");
    if (!motion || !fields || motion.shotId !== internalId) throw new Error("MOTION_V2_STALE: prompt/motion shot order differs");
    for (const key of [
      "director_instruction", "composition", "camera_movement", "action",
      "depth_of_field", "timeline", "pacing", "transition",
    ] as const) {
      const value = motion.fields[key];
      if (typeof value !== "string" || !value) throw new Error(`MOTION_V2_FIELDS: ${shot.shotId} ${key} missing`);
      fields[key] = value;
    }
    // Keep the motion certificate beside the prompt fields; the 25-field prompt
    // contract still binds only the established field names.
    shot._workloomMotionV2 = {
      schema: "edit-mini/motion-v2",
      digest,
      policy: planned.policy,
      motion_id: motion.motion_id,
      name: motion.name,
      cool: motion.cool,
    };
    shot.prompt = input.assemble(shot, fields);
    if (typeof shot.prompt !== "string" || !shot.prompt.trim()) throw new Error(`MOTION_V2_PROMPT: ${shot.shotId} is empty after re-assembly`);
  }
  return {
    schema: "edit-mini/motion-v2",
    library: planned.library,
    digest,
    policy: planned.policy,
    shots: planned.shots.map((shot, index) => ({
      shotId: String(prompts[index]?.shotId ?? prompts[index]?.shot_id ?? shot.shotId),
      motionId: shot.motion_id, name: shot.name, cool: shot.cool,
    })),
  };
}

/** The policy is a hard invariant, not a planning suggestion. */
export function assertCoolMotionV2(prompts: Row[]): NarrativeMotionV2Application["policy"] {
  const total = prompts.length;
  const minimum = Math.max(1, Math.ceil(total * COOL_MIN_SHARE));
  const counted = prompts.flatMap(shot => {
    const proof = object(shot._workloomMotionV2);
    return proof?.cool === true && proof.schema === "edit-mini/motion-v2" ? [String(proof.motion_id)] : [];
  });
  if (counted.length < minimum) {
    throw new Error(`MOTION_COOL_QUOTA: ${counted.length}/${total} is below ${minimum} (${Math.round(COOL_MIN_SHARE * 100)}% cool minimum)`);
  }
  return { schema: "edit-mini/cool-quota-v1", minimumShare: COOL_MIN_SHARE, total, minimum,
    count: counted.length, share: counted.length / total, satisfied: true,
    countedMotionIds: counted, excludedBasicIds: ["A1", "A2", "A3", "A8"] };
}

export const NARRATIVE_MOTION_V2_LIBRARY_VERSION = MOTION_LIBRARY.schema;
