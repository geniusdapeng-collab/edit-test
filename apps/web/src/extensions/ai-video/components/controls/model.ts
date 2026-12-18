import {
  CONTROL_FIELDS, OPENING_CONTROLS, resolveControls, controlImpact, controlLockIssues, shotControlPlanSchema, importCompactPlan,
  type ControlShot, type ShotControlPlan, type ControlEvent,
} from "../../../../../../../packages/video-studio/src/shot-controls";

export { CONTROL_FIELDS, OPENING_CONTROLS, resolveControls, controlImpact, controlLockIssues };
export type { ControlShot, ControlEvent, ShotControlPlan };
export type Scope = "shot" | "scene" | "project";
export const precision = [
  ["purpose", "导演意图", "director_instruction", "这次动作要让观众看清什么"],
  ["framing", "构图", "composition", "景别、位置与画面留白"],
  ["camera", "机位与运镜", "camera_movement", "视高、移动方向与停机点"],
  ["lighting", "灯光", "lighting", "光源、方向与亮暗关系"],
  ["props", "道具", "props", "让动作指向同一个物件"],
  ["sound", "现场声音", "audio", "环境声、动作声与触发时机"],
] as const;
export const direct = [
  ...precision,
  ["subject", "画面主体", "character", "描述主体、数量和外观"],
  ["scene", "场景", "scene", "地点、时段与空间方位"],
  ["action", "动作", "action", "按发生顺序写出起点、过程和结果"],
  ["line", "台词原文", "dialogue", "保留逐字原文"],
] as const;
export const eventDetails = [
  ["lens", "镜头焦距", "50 mm，接近自然视角"],
  ["aperture", "光圈", "f/2.8，背景柔化"],
  ["path", "运动轨迹", "从左前方沿弧线靠近"],
  ["speed", "运镜速度", "匀速推进，末段减速"],
  ["landing", "落幅", "停在枝梢特写"],
  ["occlusion", "遮挡", "前景枝叶掠过画面左缘"],
  ["light", "光向与局部照明", "右后方轮廓光，眼神光微亮"],
  ["color", "区域色彩", "前景暖褐，远处冷绿"],
  ["pose", "姿态", "身体微倾，双肩放松"],
  ["gaze", "视线", "从对方转向手中物件"],
  ["enterState", "人物入镜状态", "甲侧身站立，右手持杯"],
  ["exitState", "人物出镜状态", "甲收回右手，掌心向上"],
  ["actorHand", "持物手", ""],
  ["recipientHand", "接物手", ""],
] as const;
export const handChoices = ["左手", "右手", "双手"] as const;
const eventLabel = (key:string) => {
  const parts = key.split(".");
  const detail = eventDetails.find(([name]) => name === parts.at(-1));
  if (detail) return parts.length > 2 ? "事件 " + parts.slice(1,-1).join(".") + " · " + detail[1] : detail[1];
};
export const fieldLabel = (key: string) =>
  [...CONTROL_FIELDS, ...OPENING_CONTROLS].find(f => f.key === key)?.label
  ?? direct.find(entry => entry[0] === key)?.[1] ?? eventLabel(key) ?? key;
export function nextId(prefix: string, ids: string[]) {
  const existing = new Set(ids);
  let index = 1;
  while (existing.has(prefix + String(index).padStart(2, "0"))) index++;
  return prefix + String(index).padStart(2, "0");
}
export function newShot(shots: ControlShot[]): ControlShot {
  return { shotId: nextId("S", shots.map(row => row.shotId)), duration: 0, subject: "",
    scene: "", action: "", line: "", cast: false };
}
export function emptyPlan(): ShotControlPlan {
  return { version: 1, shots: [newShot([])] };
}

/** The API trims authored values. Key order can differ after a DB round trip. */
export function canonical(input: ShotControlPlan|null): string {
  const result = input && shotControlPlanSchema.safeParse(input);
  return JSON.stringify(result?.success ? result.data : input, (_key,value:unknown) =>
    value && typeof value==="object" && !Array.isArray(value) ?
      Object.fromEntries(Object.entries(value).sort(([a],[b])=>a===b?0:a<b?-1:1)) : value);
}

/** Only import editable data. Never hydrate permissions, approvals or evidence. */
export function readPlan(text: string, limits?:{duration:number;min:number;max:number}): ShotControlPlan {
  if (text.length > 1_000_000) throw Error("计划超过 100 万字符，请分项目处理");
  const plan: unknown = JSON.parse(text, (key, value: unknown) => {
    if (["__proto__", "prototype", "constructor"].includes(key)) throw Error("计划含非法属性");
    return value;
  });
  if(limits)return importCompactPlan(plan,limits);
  const checked = shotControlPlanSchema.safeParse(plan);
  if (!checked.success) throw Error("计划格式不正确，请检查 " + checked.error.issues.slice(0, 3).map(i => i.path.join(".")).join("、"));
  const typed = checked.data;
  const result = resolveControls(typed);
  if (result.issues.length) throw Error(result.issues.map(i => i.shotId + " " + i.message).slice(0, 3).join(" · "));
  return typed;
}

export function scopeValues(plan: ShotControlPlan, shot: ControlShot, scope: Scope): Record<string,string> {
  if (scope === "project") return plan.defaults ?? {};
  if (scope === "scene") return (shot.sceneId && plan.scenes?.[shot.sceneId]) || {};
  return shot.overrides ?? {};
}

/** Remove a local override explicitly. An empty string is an unfinished value, not inheritance. */
export function setField(plan: ShotControlPlan, index: number, scope: Scope, key: string, value?: string): ShotControlPlan {
  const shot = plan.shots[index]!;
  const entries = { ...scopeValues(plan, shot, scope) };
  if (value === undefined) delete entries[key];
  else entries[key] = value;
  if (scope === "project") return { ...plan, defaults: entries };
  if (scope === "scene") {
    if (!shot.sceneId) throw Error("请先填写场景编号");
    return { ...plan, scenes: { ...plan.scenes, [shot.sceneId]: entries } };
  }
  return { ...plan, shots: plan.shots.map((s, i) => {
    if (i !== index) return s;
    const mapped = direct.find(d => d[2] === key)?.[0];
    if (!mapped) return {...s, overrides: entries};
    delete entries[key];
    return {...s, overrides: entries, [mapped]: value};
  }) };
}
export function textForScope(shot: ControlShot, key: string, scope: Scope, plan: ShotControlPlan) {
  const map = scopeValues(plan, shot, scope);
  if (scope !== "shot" || Object.hasOwn(map, key)) return map[key];
  const name = direct.find(d => d[2] === key)?.[0];
  return name ? shot[name] : undefined;
}
