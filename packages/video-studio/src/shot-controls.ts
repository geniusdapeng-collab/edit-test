/** Browser-safe control model. Only authored content enters this draft; never authority,
 * credentials, asset paths or delivery claims. Production binds those at compilation. */
import { z } from "zod";

type Responsibility = "direct" | "inherit" | "derive";
type Definition = { key: string; label: string; mode: Responsibility };
const direct = new Set([
  "director_instruction",
  "scene",
  "camera_movement",
  "character",
  "action",
  "dialogue",
  "composition",
]);
const derived = new Set([
  "constraint",
  "portraits",
  "negative",
  "consistency",
  "timeline",
  "bright_constraint",
  "character_constraint",
  "costume",
  "transition",
]);
const definitions = (entries: Record<string, string>): Definition[] =>
  Object.entries(entries).map(([key, label]) => ({
    key,
    label,
    mode: direct.has(key) ? "direct" : derived.has(key) ? "derive" : "inherit",
  }));
export const CONTROL_FIELDS = definitions({
  director_instruction: "导演指令",
  constraint: "约束",
  baseline: "基础",
  scene: "场景",
  lighting: "灯光",
  camera_movement: "运镜",
  character: "角色",
  action: "动作",
  portraits: "定妆照",
  dialogue: "台词",
  negative: "负面约束",
  consistency: "角色一致性",
  composition: "构图",
  color_palette: "色彩/色调",
  depth_of_field: "景深",
  timeline: "时间轴",
  mood: "情绪",
  bright_constraint: "明亮约束",
  character_constraint: "角色约束",
  costume: "服装",
  props: "道具",
  pacing: "节奏",
  audio: "音频",
  makeup: "化妆",
  transition: "转场",
});
export const OPENING_CONTROLS = definitions({
  title_content: "主标题内容",
  subtitle_content: "副标题内容",
  title_animation: "标题动画设计",
  title_font_design: "标题字体设计",
  opening_audio_design: "开场音频设计",
});
const ids = new Set([...CONTROL_FIELDS, ...OPENING_CONTROLS].map((d) => d.key));
const name = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[\p{L}\p{N}_.-]+$/u)
  .refine((x) => !Object.hasOwn(Object.prototype, x) && x !== "prototype" && !/^\.+$/.test(x), "标识符无效");
const content = z
  .string()
  .trim()
  .min(1)
  .max(2400)
  .refine(
    (t) =>
      !/[\p{Cc}\p{Zl}\p{Zp}【】\u202a-\u202e\u2066-\u2069]|(?:file|asset|image|portrait-set|https?):\/\/|data:image|[@＠]\s*(?:图|image)\s*[\d０-９]|^(?:null|undefined|待生成|占位符)$/iu.test(
        t,
      ),
    "仅接受单行有效文案，禁止插入字段标签、资源引用和控制符",
  );
const key = z.string().refine((k) => ids.has(k), "未知精调项");
const values = z.record(key, content);
const hand = z.enum(["左手", "右手", "双手"]);
const eventProperties = {
  lens: ["depth_of_field", "焦距意图"],
  aperture: ["depth_of_field", "光圈意图"],
  path: ["camera_movement", "运动轨迹"],
  speed: ["camera_movement", "运镜速度"],
  landing: ["composition", "落幅"],
  light: ["lighting", "光向与局部照明"],
  color: ["color_palette", "区域色彩"],
  pose: ["composition", "姿态"],
  gaze: ["composition", "视线"],
  occlusion: ["composition", "遮挡关系"],
  enterState: ["consistency", "入镜状态"],
  exitState: ["consistency", "出镜状态"],
  actorHand: ["props", "持物手"],
  recipientHand: ["props", "接物手"],
} as const;
export const controlEventSchema = z
  .object({
    id: name,
    start: z.number().finite().min(0),
    end: z.number().finite().positive(),
    action: content,
    object: name.optional(),
    after: name.optional(),
    focus: content.optional(),
    camera: content.optional(),
    lens: content.optional(),
    aperture: content.optional(),
    path: content.optional(),
    speed: content.optional(),
    landing: content.optional(),
    light: content.optional(),
    color: content.optional(),
    pose: content.optional(),
    gaze: content.optional(),
    occlusion: content.optional(),
    enterState: content.optional(),
    exitState: content.optional(),
    actorHand: hand.optional(),
    recipientHand: hand.optional(),
    sound: content.optional(),
    protectCut: z.boolean().optional(),
    kind: z.enum(["approach", "contact", "hold", "release", "rebound", "handoff", "other"]).optional(),
    locked: z
      .array(
        z.enum([
          "order",
          "window",
          "action",
          "object",
          "focus",
          "camera",
          "sound",
          "visible",
          "protectCut",
          "lens",
          "aperture",
          "path",
          "speed",
          "landing",
          "light",
          "color",
          "pose",
          "gaze",
          "occlusion",
          "enterState",
          "exitState",
          "actorHand",
          "recipientHand",
        ]),
      )
      .max(23)
      .optional(),
    actor: name.optional(),
    recipient: name.optional(),
    visible: content.optional(),
  })
  .strict();
export const controlShotSchema = z
  .object({
    shotId: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u)
      .refine((id) => !id.includes("..")),
    duration: z.number().int().positive().max(7200),
    sceneId: name.optional(),
    subject: content,
    cast: z.boolean(),
    scene: content,
    action: content,
    line: content.nullable(),
    purpose: content.optional(),
    framing: content.optional(),
    camera: content.optional(),
    lighting: content.optional(),
    props: content.optional(),
    sound: content.optional(),
    voice: content.optional(),
    speech: z.enum(["voiceover", "sync", "none"]).optional(),
    opening: z.boolean().optional(),
    overrides: values.optional(),
    locked: z.array(key).max(30).optional(),
    events: z.array(controlEventSchema).max(64).optional(),
  })
  .strict();
export const shotControlPlanSchema = z
  .object({
    version: z.literal(1),
    defaults: values.optional(),
    scenes: z.record(name, values).optional(),
    shots: z.array(controlShotSchema).min(1).max(200),
  })
  .strict();
export type ControlEvent = z.infer<typeof controlEventSchema>;
export type ControlShot = z.infer<typeof controlShotSchema>;
export type ShotControlPlan = z.infer<typeof shotControlPlanSchema>;
export type ControlIssue = { shotId: string; field: string; message: string; code: string };
export type ResolvedControl = {
  shotId: string;
  fields: Record<string, string>;
  sources: Record<string, string>;
  earliestCut: number;
};
export type ControlResult = { issues: ControlIssue[]; shots: ResolvedControl[] };
export const AUTHORITY_FIELDS = ["constraint", "portraits"] as const;
const openingKeys = new Set(OPENING_CONTROLS.map((f) => f.key));
const noPeople = "无人物出场";
const time = (e: ControlEvent) => String(e.start) + "至" + String(e.end) + "秒";
const clause = (...parts: (string | undefined)[]) => [...new Set(parts.filter(Boolean))].join("；");
const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b))
    return false;
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([k, v]) => Object.hasOwn(b, k) && same(v, (b as Record<string, unknown>)[k]))
  );
};

export function resolveControls(input: ShotControlPlan): ControlResult {
  const parsed = shotControlPlanSchema.safeParse(input);
  if (!parsed.success)
    return {
      shots: [],
      issues: parsed.error.issues.map((err) => {
        const i = err.path[0] === "shots" && typeof err.path[1] === "number" ? err.path[1] : -1;
        return {
          shotId: input?.shots?.[i]?.shotId || "项目",
          field: err.path.slice(i < 0 ? 0 : 2).join(".") || "plan",
          code: "CONTROL_INPUT",
          message: err.path.join(".") + " " + err.message,
        };
      }),
    };
  const plan = parsed.data;
  const issues: ControlIssue[] = [];
  for (const [layer, entries] of Object.entries({
    project: plan.defaults,
    ...Object.fromEntries(Object.entries(plan.scenes ?? {}).map(([k, v]) => ["scene." + k, v])),
  })) {
    for (const field of Object.keys(entries ?? {})) {
      if (["scene", "character", "action", "dialogue", "constraint", "portraits"].includes(field)) {
        issues.push({ shotId: layer, field, code: "SCOPE_CONFLICT", message: "该项需在本镜或受控来源指定" });
      }
    }
  }
  const seen = new Set<string>();
  const possession = new Map<string, string>();
  const holdingHand = new Map<string, string>();
  const actorState = new Map<string, string>();
  const shots = plan.shots.map((s, index) => {
    const fields: Record<string, string> = {},
      sources: Record<string, string> = {};
    let earliestCut = 0;
    const issue = (field: string, code: string, message: string) =>
      issues.push({ shotId: s.shotId, field, code, message });
    if (seen.has(s.shotId.toLowerCase())) issue("shotId", "DUPLICATE_SHOT", "镜号重复");
    seen.add(s.shotId.toLowerCase());
    if (s.opening && index !== 0) issue("opening", "OPENING_ORDER", "独立片头只能位于第一镜");
    const set = (k: string, v: string | undefined, from: string) => {
      if (!v) return;
      fields[k] = v;
      sources[k] = from;
    };
    const layer = (v: Record<string, string> | undefined, from: string) => {
      for (const [k, t] of Object.entries(v ?? {})) {
        if (k === "constraint" || k === "portraits") {
          issue(k, "AUTHORITY_ONLY", "只能在交付设置或已授权档案处修改");
          continue;
        }
        if (!s.opening && openingKeys.has(k)) {
          if (from === "本镜覆盖") issue(k, "OPENING_ONLY", "仅适用独立片头");
          continue;
        }
        if (k === "negative" && fields[k]) {
          set(k, clause(fields[k], t), sources[k] + "＋" + from);
        } else set(k, t, from);
      }
    };
    layer(plan.defaults, "项目");
    if (s.sceneId) layer(plan.scenes?.[s.sceneId], "场景");
    const speech = s.speech ?? (s.line === null ? "none" : s.cast ? "sync" : "voiceover");
    if ((speech === "none") !== (s.line === null) || (!s.cast && speech === "sync") || (!s.line && s.voice))
      issue("dialogue", "SPEECH_CONFLICT", "台词、声源与人物出镜条件不一致");
    const base = {
      director_instruction: s.purpose,
      scene: s.scene,
      character: s.cast ? s.subject : noPeople + "，" + s.subject,
      action: s.action,
      dialogue:
        s.line === null ? "无台词" : (speech === "voiceover" ? "仅画外旁白" : "同期对白") + "：「" + s.line + "」",
      camera_movement: s.camera,
      composition: s.framing,
      lighting: s.lighting,
      props: s.props,
      audio: s.sound,
    };
    for (const [k, v] of Object.entries(base)) set(k, v, "本镜");
    layer(s.overrides, "本镜覆盖");
    for (const k of ["scene", "character", "action", "dialogue"] as const) {
      if (s.overrides?.[k] && s.overrides[k] !== base[k])
        issue(k, "DUPLICATE_SOURCE", "基础项与单镜覆盖冲突，请在基础项中修改");
    }
    if (s.voice) set("audio", clause(s.voice, fields.audio), "声源＋" + (sources.audio ?? "本镜"));
    if (!s.cast) {
      for (const k of ["makeup", "costume"]) {
        if (s.overrides?.[k] && !/不适用|无人物|无角色/.test(s.overrides[k]!))
          issue(k, "NO_CAST_CONFLICT", "无人镜不能指定人物妆造");
        set(k, "无人物出场，不适用", "无人镜");
      }
      set("portraits", "NONE", "无人镜");
      set("character_constraint", clause(fields.character_constraint, "全镜无人物入画"), "无人镜");
    }
    if (s.cast && /无人物出场|全片无人|无角色出场/.test(fields.character!))
      issue("character", "CAST_CONFLICT", "已要求人物出镜");
    if (s.line === null && /对白清晰|口播|逐字读|人声对话/.test(fields.audio ?? ""))
      issue("audio", "SPEECH_CONFLICT", "无台词镜要求了人声讲话");
    if (/男声/.test(fields.audio ?? "") && /女声/.test(fields.audio ?? "") && s.voice)
      issue("audio", "VOICE_CONFLICT", "音频与指定声线冲突，请拆分说话人");
    const events = s.events ?? [];
    const byId = new Map<string, ControlEvent>();
    const state = new Map<string, ControlEvent["kind"]>();
    const tracks: Record<string, string[]> = {};
    const push = (k: string, v: string) => {
      (tracks[k] ??= []).push(v);
    };
    let start = -1;
    for (const e of events) {
      if (new Set(e.locked).size !== (e.locked?.length ?? 0)) issue("locked", "DUPLICATE_LOCK", "事件锁定项重复");
      if (byId.has(e.id)) issue("timeline", "DUPLICATE_EVENT", "重复事件 " + e.id);
      if (e.start < start || e.end <= e.start || e.end > s.duration)
        issue("timeline", "EVENT_WINDOW", e.id + " 的起止或顺序超出镜头范围");
      start = e.start;
      const prev = e.after ? byId.get(e.after) : undefined;
      if (e.after && (!prev || prev.end > e.start))
        issue("timeline", "EVENT_ORDER", e.id + " 必须在 " + e.after + " 结束之后");
      if ((e.enterState || e.exitState) && !e.actor)
        issue("consistency", "ACTOR_MISSING", e.id + " 需要指定跨镜主体");
      if (e.actor) {
        const stateBefore = actorState.get(e.actor);
        if (e.enterState && stateBefore && e.enterState !== stateBefore)
          issue("consistency", "STATE_DISCONTINUITY", e.actor + " 入镜状态不同于前次落幅，需补充中间动作");
        if (e.exitState) actorState.set(e.actor, e.exitState);
      }
      if (
        e.actorHand &&
        (!e.actor || !e.object || !e.kind || !["hold", "contact", "handoff", "release"].includes(e.kind))
      )
        issue("props", "HAND_CONTEXT", e.id + " 持物手须绑定主体、物件与接触动作");
      if (e.recipientHand && (e.kind !== "handoff" || !e.recipient || !e.actor))
        issue("props", "HAND_CONTEXT", e.id + " 接物手只能用于双方明确的交接");
      if (e.kind && ["contact", "hold", "release", "rebound", "handoff"].includes(e.kind)) {
        if (!e.object) issue("props", "OBJECT_MISSING", e.id + " 缺少物件标识");
        else {
          const old = state.get(e.object);
          if (
            e.kind === "release" &&
            old !== "contact" &&
            old !== "hold" &&
            !(e.actor && possession.get(e.object) === e.actor)
          )
            issue("action", "MISSING_CONTACT", e.id + " 缺少同一物件的接触或持有");
          if (e.kind === "rebound" && old !== "release")
            issue("action", "MISSING_RELEASE", e.id + " 必须在同一物件分离后回弹");
          const existingHand = holdingHand.get(e.object);
          if (existingHand && e.actorHand && existingHand !== e.actorHand && possession.get(e.object) === e.actor)
            issue("props", "HAND_DISCONTINUITY", e.id + " 持物手发生变化，缺少松手或交接");
          if (e.kind === "handoff") {
            if (!e.actor || !e.recipient || e.actor === e.recipient)
              issue("props", "HANDOFF_ACTORS", e.id + " 必须明确不同的交接双方");
            const owner = possession.get(e.object);
            if (owner && owner !== e.actor)
              issue("props", "CUSTODY_CONFLICT", e.object + " 仍由 " + owner + " 持有");
            if (e.recipient) possession.set(e.object, e.recipient);
            if (e.recipientHand) holdingHand.set(e.object, e.recipientHand);
            else holdingHand.delete(e.object);
          } else if (e.kind === "hold" && e.actor) {
            const owner = possession.get(e.object);
            if (owner && owner !== e.actor)
              issue("props", "CUSTODY_CONFLICT", e.object + " 未从 " + owner + " 转交");
            possession.set(e.object, e.actor);
            if (e.actorHand) holdingHand.set(e.object, e.actorHand);
          } else if (e.kind === "release") {
            if (possession.has(e.object) && possession.get(e.object) !== e.actor)
              issue("props", "CUSTODY_CONFLICT", "松开物件的主体不一致");
            possession.delete(e.object);
            holdingHand.delete(e.object);
          }
          if (
            e.kind !== "handoff" &&
            prev?.object &&
            prev.object !== e.object &&
            ["release", "rebound"].includes(e.kind)
          )
            issue("props", "OBJECT_CHANGED", e.id + " 不能更换被接触的物件");
          state.set(e.object, e.kind);
        }
      }
      for (const old of byId.values()) {
        if (old.end <= e.start) continue;
        for (const k of ["focus", "camera"] as const)
          if (old[k] && e[k] && old[k] !== e[k])
            issue(
              k === "focus" ? "depth_of_field" : "camera_movement",
              "TRACK_CONFLICT",
              old.id + " 和 " + e.id + " 的同一轨道重叠",
            );
        for (const k of ["lens", "aperture", "speed", "path", "landing"] as const) {
          if (old[k] && e[k] && old[k] !== e[k])
            issue(
              eventProperties[k][0],
              "TRACK_CONFLICT",
              old.id + " 和 " + e.id + " 的" + eventProperties[k][1] + "冲突",
            );
        }
        if (old.actor && old.actor === e.actor)
          for (const k of ["gaze", "pose", "enterState", "exitState"] as const) {
            if (old[k] && e[k] && old[k] !== e[k])
              issue(eventProperties[k][0], "TRACK_CONFLICT", e.actor + " 同时具有两种" + eventProperties[k][1]);
          }
        if (
          old.object &&
          old.object === e.object &&
          old.kind &&
          e.kind &&
          old.kind !== "other" &&
          e.kind !== "other"
        )
          issue("timeline", "OBJECT_OVERLAP", "同一物件的状态变化时间重叠");
      }
      byId.set(e.id, e);
      if (e.protectCut) earliestCut = Math.max(earliestCut, e.end);
      const action = clause(
        e.actor,
        e.action,
        e.object ? "物件 " + e.object : undefined,
        e.recipient ? "交给 " + e.recipient : undefined,
      );
      push("timeline", time(e) + " " + action);
      if (!fields.action!.includes(e.action)) push("action", e.action);
      if (e.object) push("props", e.object);
      for (const k of Object.keys(eventProperties) as (keyof typeof eventProperties)[]) {
        const [field, label] = eventProperties[k];
        const who =
          k === "recipientHand"
            ? e.recipient
            : ["actorHand", "pose", "gaze", "enterState", "exitState"].includes(k)
              ? e.actor
              : undefined;
        if (e[k])
          push(
            field,
            time(e) + " " + (who ?? "") + label + "为" + e[k] + (field === "props" ? "，物件" + e.object : ""),
          );
      }
      for (const [k, v] of [
        ["depth_of_field", e.focus],
        ["camera_movement", e.camera],
        ["audio", e.sound],
        ["composition", e.visible],
      ] as const)
        if (v) push(k, time(e) + " " + v);
    }
    if (earliestCut) push("transition", "不得早于" + earliestCut + "秒切出");
    for (const [k, parts] of Object.entries(tracks)) {
      if (k === "timeline" && fields[k] && fields[k] !== clause(...parts))
        issue(k, "TIMELINE_CONFLICT", "镜内事件与单独时间轴同时指定，须采用同一时序");
      set(k, clause(fields[k], ...parts), sources[k] ? sources[k] + "＋事件" : "事件");
    }
    if (!fields.timeline) set("timeline", "0至" + s.duration + "秒，" + fields.action, "按镜长计算");
    if (new Set(s.locked).size !== (s.locked?.length ?? 0)) issue("locked", "DUPLICATE_LOCK", "锁定项重复");
    for (const k of s.locked ?? []) if (!fields[k]) issue(k, "MISSING_LOCK_VALUE", "锁定项必须具有可核验的实际值");
    return { shotId: s.shotId, fields, sources, earliestCut };
  });
  return { issues, shots };
}

/** Compare actual projections, including changed temporal offsets, adjacent context and shared objects. */
export function controlImpact(before: ShotControlPlan, after: ShotControlPlan): string[] {
  const touched = new Set<string>(),
    objects = new Set<string>(),
    actors = new Set<string>();
  const rows = (p: ShotControlPlan) => {
    let t = 0;
    const resolved = resolveControls(p);
    return p.shots.map((s, i) => {
      const at = t;
      t += s.duration;
      return { id: s.shotId, at, i, shot: s, resolved: resolved.shots[i] };
    });
  };
  const a = rows(before),
    b = rows(after);
  for (const [x, y] of [
    [a, b],
    [b, a],
  ] as const) {
    const prior = new Map(y.map((r) => [r.id, r]));
    for (const r of x) {
      if (same(r, prior.get(r.id))) continue;
      for (const e of r.shot.events ?? []) {
        if (e.object) objects.add(e.object);
        for (const id of [e.actor, e.recipient]) if (id) actors.add(id);
      }
      for (const other of x.slice(Math.max(0, r.i - 1), r.i + 2)) touched.add(other.id);
    }
  }
  for (const s of [...before.shots, ...after.shots])
    if (
      s.events?.some(
        (e) =>
          (e.object && objects.has(e.object)) ||
          (e.actor && actors.has(e.actor)) ||
          (e.recipient && actors.has(e.recipient)),
      )
    )
      touched.add(s.shotId);
  return [...touched];
}
export function controlLockIssues(before: ShotControlPlan, after: ShotControlPlan): ControlIssue[] {
  const prior = resolveControls(before),
    next = resolveControls(after);
  const errors: ControlIssue[] = [];
  before.shots.forEach((s, i) => {
    const j = after.shots.findIndex((n) => n.shotId === s.shotId);
    const current = after.shots[j]?.events ?? [];
    const priorEvents = s.events ?? [];
    for (const [iEvent, event] of priorEvents.entries()) {
      const nextIndex = current.findIndex((e) => e.id === event.id);
      const nextEvent = current[nextIndex];
      for (const part of event.locked ?? []) {
        const changed = () => {
          if (!nextEvent) return true;
          switch (part) {
            case "window":
              return event.start !== nextEvent.start || event.end !== nextEvent.end;
            case "action":
              return event.action !== nextEvent.action || event.kind !== nextEvent.kind;
            case "object":
              return (
                event.object !== nextEvent.object ||
                event.actor !== nextEvent.actor ||
                event.recipient !== nextEvent.recipient
              );
            case "order":
              return (
                event.after !== nextEvent.after ||
                priorEvents.some((other, k) => {
                  const p = current.findIndex((n) => n.id === other.id);
                  return p >= 0 && p < nextIndex !== k < iEvent;
                })
              );
            case "actorHand":
            case "recipientHand":
              return (
                event[part] !== nextEvent[part] ||
                event.object !== nextEvent.object ||
                event.actor !== nextEvent.actor ||
                event.recipient !== nextEvent.recipient
              );
            case "pose":
            case "gaze":
            case "enterState":
            case "exitState":
              return event[part] !== nextEvent[part] || event.actor !== nextEvent.actor;
            default:
              return event[part] !== nextEvent[part];
          }
        };
        if (changed())
          errors.push({
            shotId: s.shotId,
            field: "events." + event.id + "." + part,
            code: "LOCKED_EVENT",
            message: "请先单独解除该事件的锁定",
          });
      }
    }
    for (const field of s.locked ?? []) {
      if (
        j < 0 ||
        prior.shots[i]?.fields[field] !== next.shots[j]?.fields[field] ||
        (field === "timeline" && s.duration !== after.shots[j]?.duration)
      ) {
        errors.push({
          shotId: s.shotId,
          field,
          code: "LOCKED_FIELD",
          message: "先在单独版本解除锁定，再修改受保护项",
        });
      }
    }
  });
  return errors;
}

/** Allocate only unassigned seconds. Rounding is stable and capped by the selected delivery profile. */
export function importCompactPlan(
  input: unknown,
  limits: { duration: number; min: number; max: number },
): ShotControlPlan {
  const { duration, min, max } = limits;
  if (
    ![duration, min, max].every((n) => Number.isSafeInteger(n) && n > 0) ||
    max < min ||
    duration > 7200 ||
    max > 7200
  )
    throw new Error("TIMING_UNSAT 请指定总时长与有效的模型镜长范围");
  const compact = shotControlPlanSchema
    .extend({
      version: z.literal(1).default(1),
      shots: z
        .array(controlShotSchema.partial({ duration: true, shotId: true }))
        .min(1)
        .max(200),
    })
    .parse(input);
  const open = compact.shots.map((s) => s.duration === undefined);
  const floor = compact.shots.map((s) =>
    Math.max(min, Math.ceil(Math.max(0, ...(s.events ?? []).map((e) => e.end)))),
  );
  const shots = compact.shots.map((s, i) => ({
    ...s,
    shotId: s.shotId ?? "S" + String(i + 1).padStart(2, "0"),
    duration: s.duration ?? floor[i]!,
  }));
  const weight = shots.map(
    (s) => 1 + Array.from(s.action).length / 12 + Array.from(s.line ?? "").length / 4 + (s.events?.length ?? 0),
  );
  let extra = duration - shots.reduce((total, s) => total + s.duration, 0);
  if (
    extra < 0 ||
    shots.some((s, i) => s.duration > max || s.duration < floor[i]!) ||
    extra > shots.reduce((sum, s, i) => sum + (open[i] ? max - s.duration : 0), 0)
  ) {
    throw new Error("TIMING_UNSAT 总时长、保留窗口与镜长上下限不相容");
  }
  while (extra > 0) {
    let best = -1;
    for (const [i, s] of shots.entries()) {
      if (!open[i] || s.duration >= max) continue;
      if (best === -1 || weight[i]! / s.duration > weight[best]! / shots[best]!.duration) best = i;
    }
    if (best < 0) throw new Error("TIMING_UNSAT 未能分配剩余时长");
    shots[best]!.duration++;
    extra--;
  }
  const out = shotControlPlanSchema.parse({ ...compact, shots });
  const problem = resolveControls(out).issues[0];
  if (problem) throw new Error([problem.code, problem.shotId, problem.field, problem.message].join(" "));
  return out;
}
