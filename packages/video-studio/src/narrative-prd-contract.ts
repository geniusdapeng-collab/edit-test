import { createHash } from "node:crypto";
import { resolveControls, shotControlPlanSchema } from "./shot-controls.js";
import { narrativeShotControls } from "./narrative-shot-controls.js";
import { controlTime, masterDuration, narrativeBriefDirections, narrativeDelivery, speechBudget } from "./narrative-production-facts.js";
import { resolveSpeechDirection } from "./speech-direction.js";
import { visualDirection } from "./visual-grounding.js";
import { normalizePrdProductionProfile } from "./prd-authority.js";

type RecordValue = Record<string, unknown>;

export interface NarrativePrdNormalization<T extends RecordValue = RecordValue> {
  prd: T;
  applied: boolean;
  changes: string[];
}

const isRecord = (value: unknown): value is RecordValue =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";

function platformLabel(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  return ({
    douyin: "抖音",
    tiktok: "TikTok",
    xiaohongshu: "小红书",
    bilibili: "B站",
    shipinhao: "视频号",
    wechat_channels: "视频号",
    youtube: "YouTube",
    instagram: "Instagram",
  } as Record<string, string>)[raw.toLowerCase()] ?? raw;
}

function exactCharacters(metadata: RecordValue): RecordValue[] {
  const selected = list(metadata.characters).filter(isRecord);
  return selected.map((character, index) => {
    const id = text(character.id) || text(character.character_id);
    const name = text(character.name) || id;
    const identity = isRecord(character.identity) ? character.identity : {};
    const appearance = isRecord(character.appearance) ? character.appearance : {};
    const persona = isRecord(character.persona) ? character.persona : {};
    const wardrobe = list(character.wardrobe).filter(isRecord);
    const activeWardrobeId = text(character.activeWardrobeId) || text(character.wardrobeId);
    const activeWardrobe = wardrobe.find((entry) => text(entry.id) === activeWardrobeId);
    const costume = activeWardrobe ? text(activeWardrobe.detail) || text(activeWardrobe.name) : "";
    const appearanceParts = [
      text(identity.gender),
      text(identity.age),
      text(appearance.face),
      text(appearance.skin),
      text(appearance.eyes),
      text(appearance.hair),
      text(appearance.bodyType),
      ...list(appearance.features).map(text),
    ].filter(Boolean);
    const personalityParts = [
      text(persona.archetype),
      text(persona.tone),
      ...list(persona.coreTraits).map(text),
    ].filter(Boolean);
    const continuity = list(character.continuityRules).map(text).filter(Boolean);
    if (costume) continuity.push(`服装仅使用当前激活版本 ${activeWardrobeId || "(未编号)"}，不得改写`);
    return {
      characterId: id,
      character_id: id,
      name,
      role: text(character.role) || (index === 0 ? "protagonist" : "supporting"),
      ageRange: text(identity.age) || "按人物档案",
      appearance: appearanceParts.join("；") || "按人物档案",
      personality: personalityParts.join("；") || "按人物档案",
      costume: costume || "按人物档案当前激活服装",
      consistencyRequirements: [...new Set(continuity)].join("；") || "必须保持人物档案中的身份、外貌与服装版本",
      profilePath: text(character.builtinCharacterSource && isRecord(character.builtinCharacterSource)
        ? character.builtinCharacterSource.profilePath
        : undefined),
      profileSha256: text(character.builtinCharacterSource && isRecord(character.builtinCharacterSource)
        ? character.builtinCharacterSource.profileSha256
        : undefined),
    };
  });
}

function contractScenes(metadata: RecordValue): RecordValue[] {
  const contract = isRecord(metadata._workloomRequirementContract) ? metadata._workloomRequirementContract : undefined;
  return list(contract?.scenes).filter(isRecord);
}

export function noMusic(requirements: unknown): boolean {
  return text(requirements).split(/[。；，,;\n]/u).some(part => {
    const clause = part.trim();
    // A modifier on the first item can scope the entire list to one scene.
    // Only bind a sequence of complete negative declarations.
    const global = clause.replace(/^(?:全片|全程|整片|全视频)\s*/u, "");
    const negatives = global.split("、").map(item => item.trim());
    if (negatives.every(item => /^(?:无|不加)(?:人物|角色|人声|对白|台词|旁白|配音|音乐|配乐|背景音乐|标题卡|字卡|字幕|文字|可读文字)$/u.test(item))
      && negatives.some(item => /^(?:无配乐|不加配乐|无背景音乐|无音乐)$/u.test(item))) return true;
    const list = /^(?:不出现|禁止出现|不加入|不添加)(.+)$/u.exec(global)?.[1];
    return !!list && list.split(/、|或/u).some(item => /^(?:音乐|配乐|背景音乐)$/u.test(item.trim()));
  });
}

const productionId = (index: number) => "SC" + String(index + 1).padStart(2, "0");

/** G4 describes the G3 cast. Only the worker can grant access to the photos,
 * and G5 still has to verify each selected copy before any reference is used. */
function realPortraitPlan(metadata: RecordValue, scenes: RecordValue[]) {
  const brief = metadata.brief;
  if (!isRecord(brief) || brief.videoModelId !== "happywan" || !isRecord(brief.constraints)
    || brief.constraints.portraitReuseSha256 === undefined) return;
  const contract = metadata._workloomRequirementContract;
  const cast = isRecord(contract) && isRecord(contract.cast) ? contract.cast : undefined;
  const chosen = list(cast?.characters), selected = list(metadata.characters);
  const person = chosen[0], actor = selected[0];
  const fail = () => new Error("NARRATIVE_PORTRAIT_UNVERIFIED: G4 未匹配本次真人档案及逐场动作");
  if (!/^[a-f0-9]{64}$/u.test(text(brief.constraints.portraitReuseSha256))
    || cast?.mode !== "builtin" || chosen.length !== 1 || selected.length !== 1 || !isRecord(person) || !isRecord(actor)
    || actor.kind !== "authorized-real" || person.kind !== actor.kind || !text(actor.id) || !text(actor.name)
    || person.id !== actor.id || person.name !== actor.name
    || !isRecord(actor.builtinCharacterSource) || !isRecord(person.builtinCharacterSource)
    || !/^[a-f0-9]{64}$/u.test(text(actor.builtinCharacterSource.profileSha256))
    || actor.builtinCharacterSource.profileSha256 !== person.builtinCharacterSource.profileSha256) throw fail();
  const plan = scenes.map((scene, i) => {
    const actions = list(scene.actions);
    if (!text(scene.id) || !actions.length || actions.some(action =>
      !isRecord(action) || ![actor.id, "$scene", "$product"].includes(action.actorId))) throw fail();
    return { sceneId: productionId(i), visible: actions.some(a => isRecord(a) && a.actorId === actor.id), source: text(scene.id),
      purpose: scene.purpose, keyElements: scene.keyElements, actions: actions.map(a => isRecord(a) ? a.description : "") };
  });
  const present = plan.filter(s => s.visible).map(s => s.source);
  const absent = plan.filter(s => !s.visible).map(s => s.source);
  if (!present.length) throw fail();
  const { characterId, name, appearance, costume } = exactCharacters(metadata)[0]!;
  const rule = "HappyWan 真人出镜场次（" + present.join("、") + "）的每个镜头必须绑定" + name
    + "同一档案中按本次授权清单顺序选定的整组 JPEG reference_image，不增减、不调序，禁止退回纯文字。"
    + (absent.length ? "无人场次（" + absent.join("、") + "）不挂人像。" : "")
    + "按本次清单取图，不能把档案库总数当作本次选图数量。G5 仍须逐张核验本次选图的复用回执。";
  const directions = [
    "本次 G3 已审场景是创作依据。受众假设和通用示例不能新增情节、台词、人物、片名或导演。",
    "客户原文 " + JSON.stringify(typeof metadata.customerOriginalIntent === "string" ? metadata.customerOriginalIntent : ""),
    narrativeBriefDirections(brief),
    ...Object.values(narrativeDelivery(brief, text(metadata.customerOriginalIntent))),
    "严格区分人物出镜与画外叙述，音效依据可见动作或明确画外声。dialogue 只写实际原句，声源、时点、可用时长写入 audioRequirements。",
    "唯一人物档案 " + JSON.stringify({ characterId, name, appearance, costume }),
    "逐场出镜要求 " + JSON.stringify(plan), rule,
    "画面只有唯一档案角色，逐场遵守 visible。为 false 时不得出现人物、身体局部或人影。画外叙述不占出镜名额。",
    resolveSpeechDirection(brief, text(metadata.customerOriginalIntent)).instruction,
    "人物照片只供视觉一致性使用，不能推定声音授权。不得模仿本人，不得把人声归入环境声，不添加远近群声。",
    "逐字保留客户给定的原句、说话人、声源、发声时点与次数。原创对白应符合已审场景，不能冒充真人原话。",
    "逐场核对 dialogue、audioRequirements 和 soundDesign 中的声源与动作。无台词时 dialogue 为空字符串，保留原生环境声和同步动作声，不加人声。"
      + "后期字幕、配乐与原片分列，不能把字幕或核心信息自动改作口播。",
  ].join("\n");
  // An identifier on the review sheet can be recomputed by the host.
  // No private path, authorization hash or receipt enters the writing prompts.
  const reference = createHash("sha256").update("portrait-plan/v1:" + text(brief.constraints.portraitReuseSha256)).digest("hex").slice(0, 24);
  return { rule: rule + "本次定妆照复用清单引用号 REF-" + reference + "，以原清单为核验依据。", directions };
}

interface ShotBounds {
  minShotSeconds: number;
  maxShotSeconds: number;
}

// Bounds are not a shot plan. Preserve fractional scene beats and all raw
// camera hints. Only the writer and the final projection choose actual cuts.
function orderedControls(metadata: RecordValue, scenes: RecordValue[]) {
  const shots = narrativeShotControls(metadata);
  if (!shots) return;
  if (shots.length !== scenes.length || shots.some((shot, i) => scenes[i]!.duration !== shot.duration
    || scenes[i]!.id !== (i === 0 ? "opening" : i === shots.length - 1 ? "ending" : "scene-" + i))) {
    throw new Error("NARRATIVE_SCENE_BINDING_INVALID: 精控与 G3 的场次、顺序或时长不一致");
  }
  return shots;
}

function estimateCapacity(seconds: number, bounds: ShotBounds): string | undefined {
  const { minShotSeconds: min, maxShotSeconds: max } = bounds;
  if (!Number.isSafeInteger(min) || min < 1 || !Number.isSafeInteger(max) || max < min) {
    throw new Error("DURATION_POLICY_INVALID: 预估镜数缺少有效的单镜时长范围");
  }
  const lower = Math.ceil(seconds / max);
  const upper = Math.floor(seconds / min);
  return Number.isFinite(seconds) && lower > 0 && lower <= upper ? `${lower}–${upper}` : undefined;
}

/** Only the native production-specification prompt enumerates the middle
 * scenes alone. Give it a private ordered view, including both bookends. */
export function narrativeProductionView(generator: RecordValue, metadata: unknown, bounds?: ShotBounds): RecordValue {
  if (!isRecord(metadata) || !isRecord(metadata.pipelineRoute) || metadata.pipelineRoute.kind !== "narrative"
    || !isRecord(metadata.brief) || metadata.brief.videoModelId !== "happywan") return generator;
  const scenes = contractScenes(metadata);
  const platform = text(metadata.brief.platform);
  const portrait = realPortraitPlan(metadata, scenes);
  if (!scenes.length) return generator;
  const controls = orderedControls(metadata, scenes);
  const agent = generator.agent3;
  if (!isRecord(agent) || typeof agent._buildPrompt !== "function") throw new Error("NARRATIVE_PRODUCTION_AGENT_UNAVAILABLE");
  const build = agent._buildPrompt;
  const profile = normalizePrdProductionProfile(metadata);
  // Match the existing projection's whole-second total. Do not round each beat.
  const capacity = bounds && profile.targetDuration !== undefined
    ? estimateCapacity(Math.round(profile.targetDuration), bounds) : undefined;
  if (bounds && profile.targetDuration !== undefined && !capacity) {
    throw new Error("DURATION_TARGET_UNREACHABLE: 总时长无法按本次单镜上下限拆分");
  }
  const directions = [
    visualDirection,
    "原生录音与成片混音分列。字幕、片头标题层、配乐仅在后期执行，禁止将交付要求当作实景道具、现场音乐或对白。",
    "严格输出一个合法 JSON 对象。字符串内使用中文引号，属性名用英文双引号，不要尾逗号。音效与景别提示写具体短句。",
    "按各场情绪节点设计，保留高潮所在场次和之后的舒缓段。镜头建议数量与景别提示条数相符，光线写明色温和方向。",
    "场景详情已含首尾。按方括号内的编号写 sceneId，场景和 shotMapping 各一项对应一个编号。不要增删场景。",
    "两组数组按以下顺序使用同一批带双引号的字符串编号，逐项原样复制 sceneId，补齐各自要求的其余字段。"
      + JSON.stringify(scenes.map((_, index) => ({ sceneId: productionId(index) }))),
    controls ? "精控逐镜表是已指定的切点。按序逐场对应，estimatedShots 只能为 1，shotBreakdownHint 只填一个。"
      + "按原时段设置 timeOfDay，继承光向、台词原句、音源、动作起止及次数，空值不编对白。"
      + JSON.stringify(controls.map((shot, i) => ({ ...shot, sceneId: productionId(i) })))
      : bounds && capacity ? `每镜 ${bounds.minShotSeconds}–${bounds.maxShotSeconds} 整秒，全片独立镜头可行范围 ${capacity}。按各场动作与时长预估 estimatedShots。容量只表示时长边界，勿照抄示例镜数或把景别变化逐个算作切镜。最终切点由编剧按已审约束确定。` : "",
    controls ? "按本镜 sound、voice 和 purpose 逐项核算。全片提到的声源不必出现在每一镜，保留指定的留白和先后。"
      + "镜内发声窗以秒计，只约束人声。画外独白保留原句，写为旁白，不要求口型。"
      + controls.map(shot => speechBudget(shot, platform)).join("。") : "",
    "audioRequirements 逐场对应本场动作。soundDesign 写清如何按动作时点核验声音起止与画面同步，保留原始声音要求。",
    portrait?.directions,
    portrait ? "" : resolveSpeechDirection(metadata.brief, text(metadata.customerOriginalIntent)).instruction,
    noMusic(metadata.brief.requirements) ? "无配乐，musicStyle 也写无配乐，音频参考只列环境与动作音效。" : "",
    isRecord(metadata.builtinCharacterSelection) && metadata.builtinCharacterSelection.mode === "none"
      && !list(metadata.characters).length ? "本片明确无人，characters 是空数组。" : "",
  ].filter(Boolean).join("\n");
  const view = Object.create(generator) as RecordValue;
  if (portrait) {
    const director = generator.agent2;
    if (!isRecord(director) || typeof director._buildPrompt !== "function") throw new Error("NARRATIVE_CREATIVE_AGENT_UNAVAILABLE");
    const buildCreative = director._buildPrompt;
    const scopedDirector = Object.create(director) as RecordValue;
    scopedDirector._buildPrompt = function(this: RecordValue, ...args: unknown[]) {
      const prompt = Reflect.apply(buildCreative, this, args);
      const boundary = typeof prompt === "string" ? prompt.lastIndexOf("\n【导演心法——你必须遵守的提炼标准】") : -1;
      if (boundary < 0) throw new Error("NARRATIVE_CREATIVE_PROMPT_INVALID");
      const rules = prompt.slice(boundary);
      const line = /\n4\. keyMessages 的 P0 必须能用一句钉子台词说出来，[^\n]+\n5\. /u;
      if (!line.test(rules)) throw new Error("NARRATIVE_CREATIVE_PROMPT_INVALID");
      return prompt.slice(0, boundary) + rules.replace(line, "\n4. P0 概括本片核心信息，不强制写成台词。\n5. ")
        + "\n" + portrait.directions;
    };
    scopedDirector.fallback = () => { throw new Error("NARRATIVE_CREATIVE_FALLBACK: 不得使用默认创意替代本次场景"); };
    view.agent2 = scopedDirector;
  }
  const scoped = Object.create(agent) as RecordValue;
  // The model and the generator both catch errors and substitute the same
  // unrelated three-beat template. Neither may go to another paid review.
  scoped.fallback = () => { throw new Error("NARRATIVE_PRODUCTION_FALLBACK: 制作规格未完成，不能用默认模板送审"); };
  scoped._buildPrompt = function(this: RecordValue, discovery: RecordValue, ...args: unknown[]) {
    const original = isRecord(discovery.sceneStructure) ? discovery.sceneStructure : {};
    const nodes = [original.opening, ...list(original.scenes), original.ending];
    const ordered = scenes.map((scene, index) => {
      const source = nodes[index];
      const beat = nodes.length === scenes.length && isRecord(source)
        && text(source.purpose) === text(scene.purpose) && source.duration === scene.duration
        && /^(setup|rising|climax|falling|resolution|twist)$/u.test(text(source.emotionalBeat))
        ? text(source.emotionalBeat) : "";
      const props = list(scene.props).filter(isRecord).map(prop=>text(prop.description)).filter(Boolean);
      const actions = list(scene.actions).filter(isRecord).map(action=>text(action.description)).filter(Boolean);
      const range = bounds && typeof scene.duration === "number" ? estimateCapacity(scene.duration, bounds) : undefined;
      const hint = controls ? "本场只生成一镜。" : !bounds ? "" : range ? "独立拆镜容量 " + range + "。" : "不足独立拆镜，保留动作供编剧结合相邻场次安排。";
      return { duration: scene.duration,
        purpose: "[" + productionId(index) + "] " + hint + (beat ? "情绪节点 " + beat + "。" : "") + text(scene.purpose)
          + (props.length ? "。物件：" + props.join("、") : "") + "。动作：" + actions.join("、") };
    });
    const input = { ...discovery, sceneStructure: { ...original, sceneCount: ordered.length, scenes: ordered } };
    const prompt = Reflect.apply(build, this, [input, ...args]);
    if (typeof prompt !== "string" || !prompt.trim()) throw new Error("NARRATIVE_PRODUCTION_PROMPT_INVALID");
    if (portrait) {
      // Only transform the fixed native template between the two source sections.
      const prefix = "\n请输出 JSON 格式的制作规格（不要添加任何解释文本，只输出 JSON）：";
      const suffix = "\n10. 只输出 JSON，不要任何 markdown 代码块标记，不要解释文本";
      const start = prompt.indexOf(prefix), end = prompt.indexOf(suffix);
      const castRule = "5. 角色数量根据场景推断（通常1-3个），每个角色必须完整填写9个字段";
      const template = prompt.slice(start, end);
      if (start < 0 || end <= start || prompt.lastIndexOf(prefix) !== start || prompt.lastIndexOf(suffix) !== end
        || !template.includes(castRule) || !template.includes("超写实8K|写实")) {
        throw new Error("NARRATIVE_PRODUCTION_PROMPT_INVALID");
      }
      return prompt.slice(0, start) + template.replace(castRule, "5. 只填写本次唯一角色，characterId 和姓名与档案一致")
        .replace("超写实8K|写实", "写实") + prompt.slice(end) + "\n\n" + directions;
    }
    return prompt + "\n\n" + directions;
  };
  view.agent3 = scoped;
  return view;
}

/** Scene IDs, not array positions, own sound cues and camera hints. Reject
 * incomplete sets and ambiguous aliases before the report is reviewed. */
function orderedProductionRows(rows: RecordValue[], scenes: RecordValue[], kind: "scenes" | "shotMapping"): RecordValue[] {
  const failure = () => new Error("NARRATIVE_SCENE_BINDING_INVALID: " + kind + " 与已审场景无法一一对应");
  if (rows.length !== scenes.length) throw failure();
  const ids = scenes.map(scene => text(scene.id));
  if (ids.some(id => !id) || new Set(ids).size !== ids.length) throw failure();
  const byId = new Map(rows.map(row => [text(row.sceneId), row]));
  if (byId.size !== rows.length) throw failure();
  const nativeIds = scenes.map((_,i)=>productionId(i));
  const native = nativeIds.every(id => byId.has(id));
  const canonical = ids.every(id => byId.has(id));
  if (!native && !canonical) throw failure();
  if (native && canonical && ids.some((id,i)=>id !== nativeIds[i])) throw failure();
  return (canonical ? ids : nativeIds).map((id,i) => {
    const row = byId.get(id)!;
    if (row.sequence !== undefined && row.sequence !== i + 1) throw failure();
    return row;
  });
}

function stripUnrequestedSubtitleClauses(value: unknown): string {
  const original = text(value);
  if (!original) return "";
  return original
    .split(/(?<=[。；;\n])/u)
    .filter((part) => !part.includes("字幕"))
    .join("")
    .trim();
}

function stripSubtitleArray(value: unknown): string[] {
  return list(value)
    .map(stripUnrequestedSubtitleClauses)
    .filter(Boolean);
}

// G4 can display at most five technical entries. Pack only host rows
// into the final slot and keep existing rules and re-normalization stable.
function appendTechnicalRules(existing: unknown, rules: string[]) {
  const rows = [...list(existing)];
  for (const rule of rules) {
    if (rows.some(row => typeof row === "string" && (row === rule || row.split("\n").includes(rule)))) continue;
    if (rows.length < 5) rows.push(rule);
    else if (rows.length === 5 && typeof rows[4] === "string") rows[4] += "\n" + rule;
    else throw new Error("NARRATIVE_DELIVERY_CONFLICT: 制作约束无法绑定到已审场次");
  }
  return rows;
}

function maxMetric(a: unknown, b: unknown): number {
  const left = typeof a === "number" && Number.isFinite(a) ? a : 0;
  const right = typeof b === "number" && Number.isFinite(b) ? b : 0;
  return Math.max(left, right);
}

/**
 * Narrative preproduction has a separate cast authority and an approved G3
 * scene contract, but the native PRD generator also receives creative-control
 * context and can invent a second actor, alternate wardrobe, extra scenes and
 * conflicting delivery thresholds. Normalize those hard production facts while
 * preserving the model's creative treatment.
 */
export function normalizeNarrativePrdContract(
  prdValue: RecordValue,
  metadataValue: unknown,
): NarrativePrdNormalization {
  const route = isRecord(metadataValue) && isRecord(metadataValue.pipelineRoute)
    ? metadataValue.pipelineRoute
    : undefined;
  if (!isRecord(metadataValue) || route?.kind !== "narrative") {
    return { prd: prdValue, applied: false, changes: [] };
  }

  const prd: RecordValue = structuredClone(prdValue);
  const metadata = metadataValue;
  const brief = isRecord(metadata.brief) ? metadata.brief : {};
  const changes: string[] = [];

  const characters = exactCharacters(metadata);
  const characterSystem = isRecord(prd.characterSystem) ? prd.characterSystem : {};
  const previousCharacters = list(characterSystem.characters).filter(isRecord);
  if (JSON.stringify(previousCharacters) !== JSON.stringify(characters)) {
    changes.push("cast-and-wardrobe-normalized");
  }
  prd.characterSystem = { ...characterSystem, characters };

  const positioning = isRecord(prd.productPositioning) ? prd.productPositioning : {};
  const duration = Number(brief.duration);
  if (Number.isFinite(duration) && duration > 0) positioning.targetDuration = duration;
  if (typeof brief.aspectRatio === "string" && brief.aspectRatio.trim()) {
    positioning.aspectRatio = brief.aspectRatio.trim();
  }
  const platform = platformLabel(brief.platform);
  if (platform) positioning.targetPlatform = platform;
  prd.productPositioning = positioning;

  const scenes = contractScenes(metadata);
  const controls = scenes.length ? orderedControls(metadata, scenes) : undefined;
  // Use the same inherited values and per-shot overrides as the G6 compiler.
  // Never project a partial row onto other shots or replace the approved G3 actions.
  const selected = controls ? resolveControls(shotControlPlanSchema.parse(metadata.shotControlPlan)).shots : undefined;
  if (scenes.length) {
    const scenePlan = isRecord(prd.scenePlan) ? prd.scenePlan : {};
    const previousScenes = list(scenePlan.scenes).filter(isRecord);
    const previousMapping = list(scenePlan.shotMapping).filter(isRecord);
    const orderedScenes = brief.videoModelId === "happywan" ? orderedProductionRows(previousScenes, scenes, "scenes") : null;
    const hints = brief.videoModelId === "happywan" ? orderedProductionRows(previousMapping, scenes, "shotMapping") : null;
    if (orderedScenes) changes.push("scene-sound-bound-by-id");
    const budget = controls?.map(shot => speechBudget(shot, text(brief.platform)));
    const normalizedScenes = scenes.map((scene, index) => {
      const previous = orderedScenes?.[index] ?? previousScenes.find((entry) => text(entry.sceneId) === text(scene.id)) ?? previousScenes[index] ?? {};
      const control = controls?.[index];
      const time = control && controlTime(control.scene);
      if (control) changes.push("controlled-scene-facts-bound");
      const keyElements = list(scene.keyElements).map(text).filter(Boolean);
      const props = list(scene.props).filter(isRecord);
      const actions = list(scene.actions).filter(isRecord);
      const row = selected?.[index];
      const visualRequirements = [...keyElements, ...actions.map(action => text(action.description)).filter(Boolean)];
      const specified = [];
      if (row && (row.fields.camera_movement || row.fields.lighting || row.fields.depth_of_field || row.fields.composition)) {
        const facts = ["scene", "action", "camera_movement", "composition", "depth_of_field", "lighting", "color_palette"]
          .map(key => row.fields[key]).filter(Boolean);
        specified.push(row.shotId + " 本镜指定画面 " + facts.join(" "));
      }
      if (row?.fields.transition) {
        specified.push(row.shotId + " 指定转场 " + row.fields.transition);
        changes.push("controlled-transition-bound");
      }
      if (specified.length) {
        const details = specified.join("；");
        if (visualRequirements.length >= 5) {
          const tail = visualRequirements.splice(4);
          visualRequirements.push([...tail, details].join("；"));
        } else visualRequirements.push(details);
        changes.push("controlled-visual-requirements-bound");
      }
      return {
        ...previous,
        sceneId: text(scene.id),
        sequence: index + 1,
        ...(time ? { timeOfDay: time } : {}),
        ...(control ? { dialogue: control.line ?? "" } : {}),
        ...(control?.sound && control.speech && !control.events?.length && !control.overrides?.audio
          ? { audioRequirements: [
            control.sound,
            control.speech === "voiceover" ? "画外旁白，不对口型" : control.speech === "sync" ? "同期对白" : "无人声台词",
            ...[control.voice, budget?.[index]].filter(Boolean),
          ] } : {}),
        duration: Number(scene.duration),
        purpose: text(scene.purpose),
        setting: keyElements.join("；"),
        keyProps: props.map((prop) => text(prop.name)).filter(Boolean),
        visualRequirements,
        source: text(scene.source),
        contractProps: structuredClone(props),
        contractActions: structuredClone(actions),
      };
    });
    const mapping = scenes.map((scene, index) => {
      const previous = hints?.[index] ?? previousMapping.find((entry) => text(entry.sceneId) === text(scene.id)) ?? previousMapping[index] ?? {};
      if (!controls) return { ...previous, sceneId: text(scene.id) };
      // A supplied shot is one generation. A list of competing guesses
      // is not a decision on the shot's framing.
      const hint = list(previous.shotBreakdownHint);
      return { ...previous, sceneId: text(scene.id), estimatedShots: 1,
        shotBreakdownHint: hint.length === 1 ? hint : [] };
    });
    if (JSON.stringify(previousScenes) !== JSON.stringify(normalizedScenes)
      || JSON.stringify(scenePlan.shotMapping) !== JSON.stringify(mapping)) {
      changes.push("scene-contract-normalized");
    }
    prd.scenePlan = { ...scenePlan, scenes: normalizedScenes, shotMapping: mapping };
    if (controls && budget) {
      const constraints = isRecord(prd.productionConstraints) ? prd.productionConstraints : {};
      const locked = [
        "精控镜序 " + controls.map((shot, i) => shot.shotId + "（" + text(scenes[i]?.id) + "）").join(" → "),
        "逐场发声预算（不计标点，按平台目标语速估算，最终以实录核验） " + budget.join("。"),
      ];
      if (controls.some(shot => shot.sound?.split(/[。；;\n]/u).some(part => part.trim().startsWith("镜内发声窗为")))) {
        locked.push("镜内发声窗只限定人声。现场声和动作声按本镜注明的声源、起止与同步点另行核对，仍须遵守静音和留白要求。");
      }
      constraints.technicalConstraints = appendTechnicalRules(constraints.technicalConstraints, locked);
      prd.productionConstraints = constraints;
      changes.push("controlled-speech-budget-bound");
      if (controls.every(shot => shot.sound && shot.speech && !shot.events?.length && !shot.overrides?.audio)) {
        const audio = isRecord(prd.audioSpecification) ? prd.audioSpecification : {};
        audio.soundDesign = controls.map(shot => shot.shotId + " " + shot.sound).join(" ");
        audio.audioMood = "按逐镜声场和指定动作起落，保持各镜的留白，不跨镜复制环境声";
        // The native reference list allows at most three entries. This
        // ordered cue sheet is a single source, including repeated sounds.
        audio.audioReferences = [audio.soundDesign];
        prd.audioSpecification = audio;
        changes.push("controlled-sound-sources-bound");
      }
    }
    const creative = isRecord(prd.creativeCore) ? prd.creativeCore : {};
    const first = normalizedScenes[0]!;
    const firstActions = list(first.contractActions).filter(isRecord).map((action) => text(action.description)).filter(Boolean);
    creative.creativeHook = [first.purpose, firstActions[0]].filter(Boolean).join("；");
    const timing = normalizedScenes.map((scene) => `${scene.sceneId} ${scene.duration}s`).join("＋");
    creative.keyMessages = list(creative.keyMessages).map((message) => {
      const value = text(message);
      return /(?:\d+\s*(?:s|秒)).*(?:opening|scene-?\d+|ending)/i.test(value)
        ? `[时间锁定] ${timing}`
        : value;
    }).filter(Boolean);
    prd.creativeCore = creative;
    changes.push("scene-contract-normalized");
  }

  const visual = isRecord(prd.visualSpecification) ? prd.visualSpecification : {};
  const cameraLanguage = text(visual.cameraLanguage);
  if (cameraLanguage) {
    const cleaned = cameraLanguage
      .replace(/(?:^|[，,；;])\s*\d+\s*秒内[^，,；;。]*/gu, "")
      .replace(/\s{2,}/g, " ")
      .trim();
    const normalized = cleaned || "分镜数量由正式分镜卡按叙事与模型能力决定";
    if (normalized && normalized !== cameraLanguage) {
      visual.cameraLanguage = normalized;
      changes.push("unspecified-shot-capacity-removed");
    }
  }
  // A generated summary must not generalize one close-up to a whole sequence.
  // A complete selected column is authoritative. With partial coverage, keep
  // the summary for comparison and let G4 review each explicit row above.
  if (selected?.length && selected.every(row => row.fields.camera_movement)) {
    visual.cameraLanguage = selected.map(({ shotId, fields }) =>
      [shotId, fields.camera_movement, fields.composition, fields.depth_of_field].filter(Boolean).join(" ")).join("；");
    changes.push("controlled-camera-summary-bound");
  }
  if (selected?.length && selected.every(row => row.fields.lighting)) {
    visual.lightingDirection = selected.map(({ shotId, fields }) => shotId + " " + fields.lighting).join("；");
    changes.push("controlled-lighting-summary-bound");
  }
  prd.visualSpecification = visual;

  if (brief.videoModelId === "happywan") {
    const profile = normalizePrdProductionProfile(metadata);
    const delivery = isRecord(prd.deliveryStandard) ? prd.deliveryStandard : {};
    const deliverables = list(delivery.deliverables).filter(isRecord);
    const master = deliverables.filter(item => item.item === "video_master");
    if (master.length !== 1 || !/^MP4\/H\.264, (?:1080p|480p(?:, 24fps)?)$/u.test(text(master[0]?.spec))) {
      throw new Error("NARRATIVE_DELIVERY_CONFLICT: 无法将唯一的原生 MP4 主片模板绑定到本次制作要求");
    }
    // Apply the host profile to both native defaults before G4 and log this conversion.
    positioning.resolution = profile.resolution;
    positioning.frameRate = profile.frameRate;
    master[0]!.spec = `MP4/H.264, ${profile.resolution}, ${profile.frameRate}fps`;
    const { overlay, subtitles } = narrativeDelivery(brief, text(metadata.customerOriginalIntent));
    if (overlay) {
      const existing = deliverables.filter(item => item.item === "cover_overlay");
      if (existing.length > 1 || existing.some(item => item.spec !== overlay || item.priority !== "required")) {
        throw new Error("NARRATIVE_DELIVERY_CONFLICT: 首镜叠加与本次制作要求不一致");
      }
      if (!existing.length) deliverables.push({ item: "cover_overlay", priority: "required", spec: overlay });
      changes.push("cover-overlay-timing-bound");
    }
    if (profile.subtitleMode === "none" && !deliverables.some(item => /subtitle/i.test(text(item.item)))) {
      deliverables.push({ item: "subtitle_policy", priority: "required", spec: "无字幕，不烧录、不旁挂" });
    }
    if (profile.subtitleMode && profile.subtitleMode !== "none" && !deliverables.some(item => /subtitle/i.test(text(item.item)))) {
      deliverables.push({item:"subtitle_policy", priority:"required", spec: subtitles || "后期按 " + profile.subtitleMode + " 验收，逐句核对原文、起止和安全区，不在原片生成可读字"});
    }
    const post = text(brief.requirements).split(/[。；\n]/u).filter(line => /后期|混音|烧录|旁挂/u.test(line));
    if (post.length) {
      delivery.postProduction = post;
      // generateMarkdown renders deliverables, but omits postProduction. Keep the
      // same explicit brief visible during G4 without mutating another spec.
      const item = "brief_post_production";
      const spec = JSON.stringify(post);
      const prior = deliverables.filter(entry => entry.item === item);
      if (prior.length > 1 || prior.some(entry => entry.spec !== spec || entry.priority !== "required")) {
        throw new Error("NARRATIVE_DELIVERY_CONFLICT: 后期交付条目与本次要求不一致");
      }
      if (!prior.length) deliverables.push({ item, priority: "required", spec });
      changes.push("raw-and-post-separated");
    }
    delivery.deliverables = deliverables;
    prd.deliveryStandard = delivery;
    const audio = isRecord(prd.audioSpecification) ? prd.audioSpecification : {};
    if (profile.speechPolicy === "none") audio.voicePolicy = "无对白、无旁白、无可辨识人声";
    if (profile.speechPolicy === "none" && post.length) {
      audio.recording = "原片只保留现场环境和同步动作声，镜外音乐由后期交付约定控制";
      audio.musicStyle = "原片无配乐，成片见后期交付约定";
    }
    if (noMusic(brief.requirements)) {
      audio.musicStyle = "无配乐";
    }
    prd.audioSpecification = audio;
    // The creative contract admits only named works actually supplied by the customer.
    const original = text(metadata.customerOriginalIntent);
    const cases = isRecord(prd.referenceCases) ? prd.referenceCases : {};
    for (const [section, key] of [[visual, "visualReferences"], [cases, "filmReferences"], [cases, "adReferences"]] as const) {
      if (!Array.isArray(section[key])) continue;
      const refs = section[key];
      const supplied = refs.filter(entry => text(entry) && original.includes(text(entry)));
      if (supplied.length !== refs.length) changes.push("unrequested-named-references-excluded");
      section[key] = supplied;
    }
    changes.push("happywan-production-profile-bound");
  }

  const explicitSubtitleRequest = /字幕|旁挂|烧录|subtitle/i.test(text(metadata.customerOriginalIntent))
    || isRecord(brief.productionRequirements);
  const deliveryForSubtitle = isRecord(prd.deliveryStandard) ? prd.deliveryStandard : {};
  const deliverables = list(deliveryForSubtitle.deliverables).filter(isRecord);
  if (!explicitSubtitleRequest && !deliverables.some((item) => /subtitle/i.test(text(item.item)))) {
    const subtitleMode = isRecord(brief.productionRequirements)
      ? text(brief.productionRequirements.subtitleMode)
      : "";
    deliverables.push({
      item: "subtitle_policy",
      priority: "required",
      spec: subtitleMode
        ? `subtitleMode=${subtitleMode}`
        : "系统默认：成片烧录与台词原文同语种的字幕；关闭平台自动字幕；未请求的SRT/VTT不作为交付物",
    });
    deliveryForSubtitle.deliverables = deliverables;
    changes.push("subtitle-delivery-policy-explicit");
  }
  prd.deliveryStandard = deliveryForSubtitle;
  if (!explicitSubtitleRequest) {
    const creative = isRecord(prd.creativeCore) ? prd.creativeCore : {};
    creative.keyMessages = stripSubtitleArray(creative.keyMessages);
    prd.creativeCore = creative;
    const constraints = isRecord(prd.productionConstraints) ? prd.productionConstraints : {};
    constraints.technicalConstraints = stripSubtitleArray(constraints.technicalConstraints);
    constraints.businessConstraints = stripSubtitleArray(constraints.businessConstraints);
    constraints.forbiddenElements = stripSubtitleArray(constraints.forbiddenElements);
    prd.productionConstraints = constraints;
    changes.push("unrequested-subtitle-hard-rules-removed");
  }

  const productionConstraints = isRecord(prd.productionConstraints) ? prd.productionConstraints : {};
  if (brief.videoModelId === "happywan" && Number.isSafeInteger(duration)) {
    // The native constraint writer copies generated risk prose into G4.
    // Project only the master duration before review. Keep the source intact.
    for (const key of ["businessConstraints", "technicalConstraints"]) {
      if (!Array.isArray(productionConstraints[key])) continue;
      productionConstraints[key] = productionConstraints[key].map(value => {
        if (typeof value !== "string" || /^(?:用户要求|客户原文)[：:]/u.test(value)
          || [metadata.customerOriginalIntent, brief.requirements, brief.description].some(v => text(v).includes(value))) return value;
        const projected = masterDuration(value, duration);
        if (value !== projected) changes.push("generated-master-duration-bound");
        return projected;
      });
    }
  }
  const portrait = realPortraitPlan(metadata, scenes);
  if (portrait) {
    const bounds = productionConstraints.modelCapabilityBounds;
    if (!isRecord(bounds) || !["textual-description", "hybrid"].includes(text(bounds.consistencyStrategy))) {
      throw new Error("NARRATIVE_PORTRAIT_UNVERIFIED: 原生人物一致性策略无法匹配整组参考图");
    }
    // The native Markdown view omits characterId. Show the same checked
    // identifier alongside the wardrobe without disclosing profile paths.
    const actor = characters[0]!;
    actor.consistencyRequirements = "角色编号 " + actor.characterId + "。" + actor.consistencyRequirements;
    bounds.consistencyStrategy = "hybrid";
    productionConstraints.technicalConstraints = appendTechnicalRules(productionConstraints.technicalConstraints, [portrait.rule]);
    changes.push("happywan-real-portrait-plan-bound");
  }
  const delivery = isRecord(prd.deliveryStandard) ? prd.deliveryStandard : {};
  const quality = isRecord(productionConstraints.qualityThresholds) ? productionConstraints.qualityThresholds : {};
  const acceptance = isRecord(delivery.acceptanceCriteria) ? delivery.acceptanceCriteria : {};
  const consistentThresholds = {
    ...quality,
    visual: maxMetric(quality.visual, acceptance.visual),
    audio: maxMetric(quality.audio, acceptance.audio),
    narrative: maxMetric(quality.narrative, acceptance.narrative),
    consistency: maxMetric(quality.consistency, acceptance.consistency),
  };
  if (JSON.stringify(quality) !== JSON.stringify(consistentThresholds)
    || JSON.stringify(acceptance) !== JSON.stringify(consistentThresholds)) {
    changes.push("quality-thresholds-unified");
  }
  productionConstraints.qualityThresholds = consistentThresholds;
  delivery.acceptanceCriteria = structuredClone(consistentThresholds);
  const fallbackPlan = isRecord(delivery.fallbackPlan) ? delivery.fallbackPlan : {};
  fallbackPlan.trigger = `任一质量指标低于统一阈值：视觉 ${consistentThresholds.visual} / 音频 ${consistentThresholds.audio} / 叙事 ${consistentThresholds.narrative} / 一致性 ${consistentThresholds.consistency}`;
  delivery.fallbackPlan = fallbackPlan;
  prd.productionConstraints = productionConstraints;
  prd.deliveryStandard = delivery;

  if (characters.length === 0) {
    const updatedDeliverables = list(delivery.deliverables).filter(isRecord)
      .filter((item) => text(item.item) !== "character_portraits");
    if (!updatedDeliverables.some((item) => text(item.item) === "environment_keyframes")) {
      updatedDeliverables.push({
        item: "environment_keyframes",
        priority: "required",
        spec: "本次无人场景的固定高光/水面/材质关键帧；不生成人物定妆照",
      });
    }
    delivery.deliverables = updatedDeliverables;
    changes.push("no-person-delivery-normalized");
  }

  prd._workloomNarrativeContractNormalization = {
    schemaVersion: "workloom.narrative-prd-normalization/v1",
    applied: true,
    changes: [...new Set(changes)],
    castMode: isRecord(metadata.builtinCharacterSelection) ? metadata.builtinCharacterSelection.mode : undefined,
    sceneContractSource: "/metadata/_workloomRequirementContract",
    authority: "host-selected-cast-and-approved-g3-scenes",
  };
  return { prd, applied: true, changes: [...new Set(changes)] };
}
