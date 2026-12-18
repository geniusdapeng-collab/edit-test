import { normalizeExplicitBriefDuration } from "./prd-authority.js";
import { RequirementContractError, requirementRecord, structuredSceneTiming, type RequirementRecord, type RequirementScene } from "./requirement-contract.js";
import { resolveControls, shotControlPlanSchema, type ControlShot } from "./shot-controls.js";

/** Only an explicitly selected plan on this run can replace autonomous cuts.
 * The editor's optional sceneId names an inheritance layer, never a G3 ID. */
export function narrativeShotControls(metadata: RequirementRecord): ControlShot[] | undefined {
  if (metadata.shotControlPlan === undefined
    || (metadata.pipelineRoute as RequirementRecord | undefined)?.kind !== "narrative"
    || (metadata.brief as RequirementRecord | undefined)?.videoModelId !== "happywan") return;
  const parsed = shotControlPlanSchema.safeParse(metadata.shotControlPlan);
  if (!parsed.success) throw new RequirementContractError("CONTROL_INPUT", "精控方案格式无效");
  const issue = resolveControls(parsed.data).issues[0];
  if (issue) throw new RequirementContractError(issue.code, [issue.shotId, issue.field, issue.message].join(" "));
  const shots = parsed.data.shots;
  const duration = normalizeExplicitBriefDuration(requirementRecord(metadata.brief, "逐镜精控 Brief").duration);
  if (duration !== undefined && shots.reduce((sum, shot) => sum + shot.duration, 0) !== duration) {
    throw new RequirementContractError("CONTROL_SHOT_DURATION", "精控镜长之和与本次 Brief 不一致");
  }
  return shots;
}

/** Narrow only the current host's copy. Keep the native limits, including
 * opening and ending, and check each variable middle duration on read-back. */
export function constrainSceneControls(schema: RequirementRecord, shots: ControlShot[], target: number): void {
  const bounds = structuredSceneTiming(schema, target);
  const count = shots.length - 2;
  if (count < bounds.middleCount.minimum || count > bounds.middleCount.maximum) {
    throw new RequirementContractError("CONTROL_SHOT_COUNT", "精控镜数超出本次 G3 可用范围，开场与结尾各需一镜");
  }
  for (const [i, shot] of shots.entries()) {
    const rule = i === 0 ? bounds.opening : i === shots.length - 1 ? bounds.ending : bounds.middle;
    if (shot.duration < rule.minimum || shot.duration > rule.maximum) {
      throw new RequirementContractError("CONTROL_SHOT_DURATION", shot.shotId + " 超出本次 G3 时长范围");
    }
  }
  const fields = requirementRecord(schema.properties, "逐镜精控场景属性");
  Object.assign(requirementRecord(fields.scenes, "主体场景"), { minItems: count, maxItems: count });
  const fixed = (field: unknown, value: number) =>
    Object.assign(requirementRecord(field, "逐镜精控数值边界"), { minimum: value, maximum: value });
  fixed(fields.totalDuration, target);
  fixed(fields.sceneCount, shots.length);
  for (const [key, shot] of [["opening", shots[0]!], ["ending", shots.at(-1)!]] as const) {
    const node = requirementRecord(fields[key], key);
    fixed(requirementRecord(node.properties, key + " 属性").duration, shot.duration);
  }
}

export function sceneControlInstructions(shots: ControlShot[]): string {
  const slots = shots.map(({ shotId, duration, cast, subject, scene, action, line, speech, purpose, sound, voice }, i) => ({
    slot: i === 0 ? "opening" : i === shots.length - 1 ? "ending" : "scenes[" + (i - 1) + "]",
    shotId, duration, cast, subject, scene, action, line, speech, purpose, sound, voice,
  }));
  return "逐镜精控已指定 " + shots.length + " 镜。按下列顺序一镜一个节点，逐项保留镜长、主体、场景、动作和原句。"
    + "cast 为 false 的场景不安排人物入画。按原有授权与台词来源执行，不新增人物、对白或旁白。"
    + "按每镜 purpose 和 sound 确定声源、先后和留白。全片环境声只在对应镜头出现，不能自动逐镜铺满。"
    + "voiceover 为镜外旁白，人物不对口型。空镜的画外音只标旁白，不在人物或动作栏添加说话人。"
    + "只输出场景 schema 内的字段，slot 与 shotId 为定位信息。不得拆镜、合镜、调序或重新分配时长。\n"
    + JSON.stringify(slots) + "\n";
}

export function verifySceneControls(shots: ControlShot[], scenes: RequirementScene[], response: unknown): void {
  const middle = requirementRecord(response, "逐镜精控场景").scenes;
  if (!Array.isArray(middle) || shots.length !== scenes.length || middle.length !== shots.length - 2) {
    throw new RequirementContractError("CONTROL_SHOT_COUNT", "逐镜精控与 G3 场景数不一致");
  }
  for (const [i, shot] of shots.entries()) {
    const scene = scenes[i]!;
    if (scene.duration !== shot.duration || (i > 0 && i < shots.length - 1 && middle[i - 1]?.index !== i)) {
      throw new RequirementContractError("CONTROL_SHOT_DURATION", "G3 场景索引或时长与精控不符");
    }
    if (scene.actions.some(action => !["$scene", "$product"].includes(action.actorId)) !== shot.cast) {
      throw new RequirementContractError("CONTROL_SHOT_CAST", "G3 场景出镜主体与精控不符");
    }
  }
}
