import { createHash } from "node:crypto";
import { resolveSpeechDirection } from "./speech-direction.js";
import { visualDirection } from "./visual-grounding.js";
import { noCastNarrative } from "./no-cast-projection.js";
import { narrativeBriefDirections, narrativeDelivery } from "./narrative-production-facts.js";
import { marketingVisualStyle } from "./marketing-visual-style.js";

type RecordValue = Record<string, unknown>;

export interface CreativeThemeNormalization {
  result: RecordValue;
  applied: boolean;
  changes: string[];
}

const isRecord = (value: unknown): value is RecordValue =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));
const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

export function portraitNarrative(metadata: RecordValue): boolean {
  const brief = metadata.brief, selection = metadata.builtinCharacterSelection;
  const cast = list(metadata.characters);
  return isRecord(metadata.pipelineRoute) && metadata.pipelineRoute.kind === "narrative"
    && isRecord(brief) && brief.videoModelId === "happywan" && isRecord(brief.constraints)
    && /^[a-f0-9]{64}$/u.test(text(brief.constraints.portraitReuseSha256))
    && isRecord(selection) && selection.mode === "builtin" && cast.length === 1 && isRecord(cast[0])
    && cast[0].kind === "authorized-real" && cast[0].id === brief.character;
}

const portraitContinuity = "区分画面选角与配音。画外音也须有对应的说话人资格。画外叙述不增加画面角色，不虚构真实个人的原声、采访或背书。"
  + "只在已授权范围内创作。保持同一人物造型、时空、道具、声源、动作起止和事件次数一致。"
  + "创意描述只写画面能呈现的事件及其变化。依据原题与人物特质原创，文字材料、人物资料、合同字段、示例和履历均不是剧本。不要把资料中的每个名词都当作出镜要求。"
  + "受众分析只说明动机和感受，不另编情节、道具、台词、时间点或镜头指标。风险缓解须保留已审事件及结果。";

const portraitFields = ["type", "description", "tone", "visual_style", "dialogue_requirement", "special_notes"];
const embeddedContract = /\[需求口径\]|\[出镜角色合同|\[单人授权范围\]|workloom\.video-character-selection|时长\s*[:：]\s*秒|["'](?:identity|persona|biography|builtinCharacterSource|profileSha256|wardrobeId)["']\s*:/u;

function checkPortraitProposal(value: unknown, extracted: boolean): void {
  if (!isRecord(value) || value._degraded || !text(value.description)
    || (extracted && portraitFields.some(key => !text(value[key])))
    || portraitFields.some(key => embeddedContract.test(text(value[key])))) {
    throw new Error("CREATIVE_THEME_UNVERIFIED: 真人叙事缺少模型创意、含降级标记或混入了资料合同");
  }
}

function portraitThemeRules(metadata: RecordValue): string {
  const brief = metadata.brief as RecordValue;
  const duration = Number(brief.duration);
  return [
    portraitContinuity,
    narrativeBriefDirections(brief),
    ...Object.values(narrativeDelivery(brief, text(metadata.customerOriginalIntent))),
    "单人授权只允许本次合同中的主角。完整阅读原文、选角和档案。题材从原题与客户创作意图提炼，人物兴趣不能替代题材。",
    "description 只写原创可拍的动作、变化和结果。不复制档案、合同 JSON、需求口径、制作参数或示例。人物资料中的引语不等于指定台词。",
    "dialogue_requirement 写清声源、语言、说话动机与场次。" + resolveSpeechDirection(brief, text(metadata.customerOriginalIntent)).instruction,
    metadata.shotControlPlan
      ? "本次已有逐镜精控。顺序、声源和画外独白依逐镜表，不要把素材举例的次序当作镜序。special_notes 只写造型、空间和动作衔接，不另列镜序或发声清单。"
      : "special_notes 写可核验的造型、道具、动作连续性与节奏。按动作起落、信息变化与停顿安排节奏，不得均分，不预设镜数或逐镜秒数。",
    "仅输出单层 JSON 对象，theme、type、description、tone、visual_style、dialogue_requirement、special_notes 均为非空字符串。",
    Number.isFinite(duration) && duration > 0 ? "总时长按本次简报 " + duration + " 秒，duration_sec 使用该数值。" : "",
  ].filter(Boolean).join("\n");
}

/** Guard one native extraction. A JSON syntax correction is distinct from a
 * failed transport. Never send a second request after a terminal refusal. */
function portraitThemeView<T extends RecordValue>(generator: T, metadata: RecordValue): T {
  const engine = generator.llmEngine;
  if (!isRecord(engine) || typeof engine.generate !== "function") {
    throw new Error("CREATIVE_THEME_UNVERIFIED: 缺少原生真人创意提取引擎");
  }
  const generate = engine.generate;
  const view = Object.create(generator);
  let refused: Error | undefined;
  let failed: unknown;
  view.llmEngine = Object.create(engine);
  view.llmEngine.generate = async (prompt: string, ...args: unknown[]) => {
    if (refused) throw refused;
    const boundary = prompt.indexOf("\n用户输入：\n");
    if (boundary < 0) throw new Error("CREATIVE_THEME_UNVERIFIED: 原生创意模板边界已变化");
    const title = text((metadata.brief as RecordValue).title);
    const rules = prompt.slice(0, boundary)
      .replace(/^5\. visual_style 必须点名可参考的影片.*$/mu,
        "5. visual_style 写明机位、光线、色彩和材质，未指名的导演或作品不得添加。")
      .replace(/^7\. special_notes 提取原文中所有.*$/mu,
        "7. special_notes 只保留本次原文与授权档案有依据的细节，未指定的外观不可新增。");
    const bound = title ? rules.replace(/^1\. theme.*$/mu, () => "1. theme 使用原题 " + JSON.stringify(title)
      + "，由你在 description 里原创构思，主角沿用出镜角色合同。") : rules;
    try {
      const result = await Reflect.apply(generate, engine, [bound + "\n" + portraitThemeRules(metadata) + prompt.slice(boundary), ...args]);
      if (isRecord(result) && result.success === false) {
        const error = new Error(text(result.error) || "CREATIVE_THEME_UNVERIFIED: 创意提取请求失败");
        if (result.retryable === false && !/^JSON 解析失败/u.test(error.message)) refused = error;
        throw error;
      }
      return result;
    } catch (error) {
      const reason = error instanceof Error ? error : new Error(String(error));
      if (/\b(?:HTTP\s*4\d\d|BUDGET_[A-Z_]+)\b/iu.test(reason.message)) refused = reason;
      throw error;
    }
  };

  const extract = generator._extractFieldsWithLLM, initial = generator._extractFields;
  if (typeof generator.generate !== "function") return view;
  if (typeof extract !== "function" || typeof initial !== "function") {
    throw new Error("CREATIVE_THEME_UNVERIFIED: 缺少原生创意提取入口");
  }
  const parser = generator.inputParser;
  if (isRecord(parser) && typeof parser._isRandomRequest === "function" && text(metadata.customerOriginalIntent)) {
    const random = parser._isRandomRequest;
    view.inputParser = Object.create(parser);
    view.inputParser._isRandomRequest = () => Reflect.apply(random, parser, [metadata.customerOriginalIntent]);
  }
  view._extractFieldsWithLLM = async (input: string) => {
    try {
      const proposal = await Reflect.apply(extract, view, [input]);
      checkPortraitProposal(proposal, true);
      return proposal;
    } catch (error) {
      failed = refused ?? error;
      throw failed;
    }
  };
  view._extractFields = (parsed: RecordValue) => {
    if (parsed.input !== text(view._lastInput)) throw new Error("CREATIVE_THEME_UNVERIFIED: 原始输入在解析时发生变化");
    const fields = Reflect.apply(initial, view, [parsed]);
    if (!["A", "D", "E"].includes(String(parsed.scene)) || (fields.theme && fields.type)) {
      checkPortraitProposal(fields, true);
    }
    // In the pinned native generator this write is the exact transition
    // from failed extraction to keyword inference and template generation.
    Object.defineProperty(fields, "_degraded", { set() {
      throw failed ?? new Error("CREATIVE_THEME_UNVERIFIED: 禁止使用规则创意替代模型提取");
    } });
    return fields;
  };
  return view;
}

/** The native parser sees the same unabridged story. Only keyword classification
 * and generated defaults receive invocation-local views of the cast and Brief. */
export function creativeThemeInputView<T extends RecordValue>(generator: T, metadata: RecordValue): T {
  if (portraitNarrative(metadata)) return portraitThemeView(generator, metadata);
  if (!noCastNarrative(metadata)) return generator;
  const parser = generator.inputParser, fields = generator.fieldCompleter;
  const extract = generator._extractFields;
  if (!isRecord(parser) || !isRecord(fields) || typeof extract !== "function") return generator;
  const random = parser._isRandomRequest, infer = fields._inferTypeWeighted, notes = fields._generateSpecialNotes;
  if (typeof random !== "function" || typeof infer !== "function" || typeof notes !== "function") return generator;

  const view = Object.create(generator);
  view.inputParser = Object.create(parser);
  view.inputParser._isRandomRequest = (input: string) =>
    Reflect.apply(random, parser, [input.replace(/创意主题(?=的?(?:视觉风格|画面风格|风格要求))/gu, "主题")]);
  view.fieldCompleter = Object.create(fields);
  view.fieldCompleter._inferTypeWeighted = (input: string) => Reflect.apply(infer, fields, [
    input.replace(/(摄影机|摄像机|镜头|机位|画面)运动(?!员|会|竞技)|运动(?=方向|轨迹|轴线)/gu,
      (_match, object) => (object ?? "") + "移动"),
  ]);
  view.fieldCompleter._generateSpecialNotes = (...args: unknown[]) =>
    Reflect.apply(notes, fields, args).replace("③角色动作需流畅自然，避免机械感", "③物体位置与光线变化应前后连贯");

  const brief = metadata.brief as RecordValue;
  view._extractFields = (parsed: RecordValue) => {
    const result = Reflect.apply(extract, generator, [parsed]);
    const title = text(brief.title) || /(?:片名|标题|(?:制作|拍摄|拍)(?:一部)?(?:叙事)?短片)\s*[：:]?\s*《([^》]+)》/u.exec(text(parsed.input))?.[1];
    if (title) result.theme = title;
    if (text(brief.description)) result.description = text(brief.description);
    return result;
  };
  const engine = generator.llmEngine;
  if (isRecord(engine) && typeof engine.generate === "function") {
    const generate = engine.generate;
    view.llmEngine = Object.create(engine);
    view.llmEngine.generate = (prompt: string, ...args: unknown[]) => {
      // Do not rewrite the appended story even if it contains a rule verbatim.
      const boundary = prompt.indexOf("\n用户输入：\n");
      const rules = boundary < 0 ? prompt : prompt.slice(0, boundary)
        .replace(/^2\. description（≤80字）必须包含：主角（一个具体的人）.*$/mu,
          "2. 画面无人。description 以物体、环境、困境和可见动作叙事，不虚构人物。摄影中的运动方向只用于描述画面衔接。")
        .replace(/^5\. visual_style 必须点名可参考的影片.*$/mu,
          "5. visual_style 写明机位、光线、色彩和材质，未指名的导演或作品不得添加。");
      return Reflect.apply(generate, engine, [boundary < 0 ? prompt : rules + "\n" + visualDirection + prompt.slice(boundary), ...args]);
    };
  }
  return view;
}

export function builtinWardrobeBoundary(metadata: RecordValue): string {
  if (!list(metadata.characters).some(character => isRecord(character)
    && isRecord(character.builtinCharacterSource) && text(character.activeWardrobeId))) return "";
  return "角色档案的 activeWardrobeId 标识该人物档案当前定妆造型。客户明确仅复用已授权定妆作为人物身份参考、并另行指定本片服装时，镜头服装执行本次 Brief；档案定妆的服装、姿势和背景只用于核对参考来源。沿用实际授权用途与资产版本";
}

function explicitAudience(intent: string, brief: RecordValue): string {
  const fromBrief = text(brief.audience);
  if (fromBrief && intent.includes(fromBrief)) return fromBrief;
  const match = /面向\s*([^，。；\n]{1,24}?)(?:的|做|拍|，|。|；|\n|$)/u.exec(intent);
  return match?.[1]?.trim() ?? "";
}

function marketingTone(value: unknown, brief: RecordValue): string {
  // Retain explicit directions verbatim. For legacy proposals with a named
  // category, keep the category and pass its qualifiers to review as well.
  if (text(brief.tone)) return text(brief.tone);
  const current = text(value);
  return /^(温暖治愈|轻快明朗|冷酷精密|诗意哀伤)(?:[、，,]|$)/u.exec(current)?.[1] ?? current;
}

function claimForTheme(proposal: unknown, brief: RecordValue, product: string, claims: string[]) {
  const requested = list(brief.sellingPoints).map(text).filter(Boolean);
  const eligible = requested.length ? claims.filter(claim => requested.includes(claim)) : claims;
  // An unsupported statement containing a short supported clause is never
  // allowed to inherit its attribution. Keep the selected clause whole.
  return eligible.find(claim => text(proposal) === claim || text(proposal) === product + "｜官方自述：" + claim)
    ?? eligible[0];
}

// Unapproved claims, dossiers and superseded directions must not be
// reinserted into downstream prompts via the evidence attached to a task.
function editEvidence(value: unknown): unknown {
  if (value == null || typeof value === "boolean" || typeof value === "number") return value ?? null;
  return { sha256: createHash("sha256").update(JSON.stringify(value)).digest("hex") };
}

function safeDescription(theme: string, intent: string, noPerson: boolean): string {
  if (!noPerson) return "";
  const explicitVisuals = /(?:仅使用|只用|只拍)([^，。；\n]+)/u.exec(intent)?.[1]?.trim();
  const visuals = explicitVisuals || "商品主体、可核实的外观细节与使用环境";
  return `全片无人物，以${visuals}呈现「${theme}」；不出现人物、人体局部或人物动作，`
    + "不把未核实的使用痛点、操作命令或实际效果写成既有事实。";
}

// A research record alone cannot establish a commercial likeness or a
// documentary shoot. Keep original movement and framing available to G2.
const marketingVisualBoundary = "按简报用原创、可辨的动态主体或服务流程作示意。不得把示意当作实物、实拍、履约或效果证明。"
  + "仅供研究的图片不得入镜、外发、复刻或用作生成参考图。商品或服务主张限本轮 G1 已接受且简报允许的内容，保留来源和限定条件。";

function incompatibleMarketingVisual(value: string): boolean {
  // Turning or raising a head can describe a nonhuman subject. Check the
  // depicted actor or claim instead of classifying movement as human.
  const positive = value.replace(/(?:无|不出现|避免|不含)(?:人物|角色)(?:出场|出镜)?/gu, "");
  return /你|他(?!人|处|日)|她|开发者|用户|人物|角色|屏幕前|身影|手指|手部|双手|人脸|男子|女子|真人|演员|顾客|店员|人体|画中人/u.test(positive)
    || /(?<!不|非|无|禁止|不得|避免|并非)(?:实拍|实测|复刻|照搬|还原原图|临摹|套用照片|复制照片|真实货品|真实现场)/u.test(positive);
}

function stripUnrequestedTitles(style: string, intent: string): string {
  const titles = [...style.matchAll(/《[^》]+》/gu)].map((match) => match[0]);
  if (titles.length === 0 || titles.every((title) => intent.includes(title))) return style;
  return style
    .replace(/参考[^；。]*(?:[；。]|$)/gu, "视觉方向采用受控影像语法；")
    .replace(/《[^》]+》/gu, "受控影像语法")
    .replace(/受控影像语法(?:\s*的)?(?=受控影像语法)/gu, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function officialClaims(metadata: RecordValue): string[] {
  const dossier = isRecord(metadata._dataDossier) ? metadata._dataDossier : {};
  const identity = isRecord(dossier.identity) ? dossier.identity : {};
  return list(identity.official_selling_points)
    .map((item) => isRecord(item) ? text(item.point) : "")
    .filter(Boolean);
}

function normalizeDisplayPlaceholders(value: unknown, protectedText: string): boolean {
  let changed = false;
  const normalize = (value: string) => value
    .replace(/\bundefined\b/giu, "未定义值（未提供）")
    .replace(/\bnull\b/giu, "空值（未提供）")
    .replace(/\bNaN\b/gu, "非数值（未提供）")
    .replace(/\[object Object\]/gu, "对象数据（未展开）");
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!isRecord(node)) return;
    for (const [key, item] of Object.entries(node)) {
      if (typeof item === "string") {
        const next = protectedText ? item.split(protectedText).map(normalize).join(protectedText) : normalize(item);
        if (next !== item) {
          node[key] = next;
          changed = true;
        }
      } else {
        walk(item);
      }
    }
  };
  walk(value);
  return changed;
}

/**
 * The vendor theme model receives the frozen brief, but it can still invent a
 * person, unverified pain point, conflicting tone, or external film title.
 * Normalize only host-authoritative fields before G2; creative subjects remain
 * the model's when they do not violate the current contract.
 */
export function normalizeCreativeThemeContract(
  resultValue: RecordValue,
  metadataValue: unknown,
  usageBoundary = "",
): CreativeThemeNormalization {
  if (!isRecord(metadataValue)) return { result: resultValue, applied: false, changes: [] };
  const tasks = list(resultValue.tasks).filter(isRecord);
  const portrait = portraitNarrative(metadataValue);
  if (portrait) {
    if (tasks.length !== 1 || list(resultValue.tasks).length !== 1) throw new Error("CREATIVE_THEME_UNVERIFIED: 缺少唯一的真人创意结果");
    checkPortraitProposal(tasks[0], false);
  }
  if (tasks.length === 0) return { result: resultValue, applied: false, changes: [] };

  const result = structuredClone(resultValue);
  const metadata = metadataValue;
  const brief = isRecord(metadata.brief) ? metadata.brief : {};
  const route = isRecord(metadata.pipelineRoute) ? text(metadata.pipelineRoute.kind) : "";
  const selection = isRecord(metadata.builtinCharacterSelection) ? metadata.builtinCharacterSelection : {};
  const noPerson = text(selection.mode) === "none"
    || metadata.hasPerson === false
    || metadata.noCharacters === true
    || (route === "marketing" && brief.character === "none");
  const intent = text(metadata.customerOriginalIntent) || text(result._originalStoryText);
  const audience = explicitAudience(intent, brief);
  const proposedAudience = text(brief.audience);
  const narrative = route === "narrative";
  const speech = resolveSpeechDirection(noPerson ? { ...brief, character: "none" } : brief, intent);
  const story = (s: string) => s.split(/(?<=[。！？；\n])/u)
    .filter(sentence => !/^(?:原话中|测试备注|制作备注|工作要求|复盘要求|验收备注|技术备注)/u.test(sentence.trim())).join("").trim();
  const claims = officialClaims(metadata);
  const marketingStyle = route === "marketing" ? marketingVisualStyle(metadata) : undefined;
  const changes: string[] = [];

  const normalizedTasks = list(result.tasks).filter(isRecord);
  for (const [index, task] of normalizedTasks.entries()) {
    const start = changes.length;
    const original = tasks[index]!;
    let toneDetail = "";
    let selectedClaim: string | undefined;
    // The theme summary and the discovery worksheet consume creative_style
    // before the script engine reads the explicit per-project override.
    const intensity = metadata.creativeIntensity;
    if (typeof intensity === "number" && Number.isFinite(intensity) && intensity >= 0 && intensity <= 1
      && task.creative_style !== intensity) {
      task.creative_style = intensity;
      changes.push("explicit-creative-intensity-bound");
    }
    const duration = Number(brief.duration);
    if (Number.isFinite(duration) && duration > 0) {
      if (task.duration_sec !== duration || task.duration !== duration) {
        task.duration_sec = duration;
        task.duration = duration;
        delete task.brief_duration_source;
        changes.push("brief-duration-authority-normalized");
      }
    }
    if (typeof brief.aspectRatio === "string" && task.aspect_ratio !== brief.aspectRatio) {
      task.aspect_ratio = brief.aspectRatio;
      changes.push("brief-aspect-authority-normalized");
    }
    if (typeof brief.platform === "string" && task.platform !== brief.platform) {
      task.platform = brief.platform;
      changes.push("brief-platform-authority-normalized");
    }

    if (portraitNarrative(metadata) && text(brief.title) && task.theme !== text(brief.title)) {
      task.theme = text(brief.title);
      changes.push("portrait-narrative-title-bound");
    }

    if (route === "marketing" && noPerson) {
      const product = text(brief.product)
        || (isRecord(metadata.dataMining) ? text(metadata.dataMining.name) : "")
        || "本次商品";
      selectedClaim = claimForTheme(task.theme, brief, product, claims);
      const anchoredTheme = selectedClaim
        ? `${product}｜官方自述：${selectedClaim}`
        : `${product}｜本次来源可核实的商品信息`;
      if (task.theme !== anchoredTheme) {
        task.theme = anchoredTheme;
        changes.push("marketing-theme-bound-to-g1");
      }
      const description = text(task.description);
      if (!description || incompatibleMarketingVisual(description)) {
        task.description = "全片无人。按简报以原创示意介绍「" + product + "」，呈现主体动作或服务过程中的可见变化。";
        changes.push("marketing-description-bound-to-g1");
      }
    }

    if (noPerson) {
      if (task.protagonist !== null) {
        task.protagonist = null;
        changes.push("no-person-protagonist-removed");
      }
      if (task.character_consistency !== null) {
        task.character_consistency = null;
        changes.push("no-person-consistency-removed");
      }
      if (list(task.shots).length > 0) {
        task.shots = [];
        changes.push("no-person-draft-shots-cleared");
      }
      const description = text(task.description);
      const positive = description.replace(/(?:无|不出现|避免|不含)(?:人物|角色)(?:出场|出镜)?/gu, "");
      if (route !== "marketing" && (!description || /你|他(?!人|处|日)|她|开发者|用户|人物|角色|主角|屏幕前|身影|手指|手部|转身|走向|敲下|抬头|蹲/u.test(positive)
        || narrative && story(description) !== description)) {
        task.description = narrative ? story(text(brief.description)) || ("全片无人，以环境变化和物体动作呈现「" + (text(brief.title) || text(task.theme)) + "」。")
          : safeDescription(text(task.theme) || text(brief.product) || "本次主题", intent, true);
        changes.push("no-person-description-normalized");
      }
      // A visual cast decision cannot revoke requested off-screen audio. Keep
      // the complete customer source instead of guessing positive/negative
      // voice instructions from keywords or preserving an invented speaker.
      const dialogue = "画面内无人物对白。" + speech.instruction
        + (intent && !(isRecord(brief.productionRequirements) && brief.productionRequirements.speechPolicy === "none")
          ? `\n客户声音要求以完整原文为准：${intent}` : "");
      if (task.dialogue_requirement !== dialogue) {
        task.dialogue_requirement = dialogue;
        changes.push("no-person-dialogue-contract-normalized");
      }
    }

    if (route === "marketing") {
      const tone = marketingTone(task.tone, brief);
      if (tone && task.tone !== tone) {
        if (!text(brief.tone) && text(task.tone)) toneDetail = text(task.tone);
        task.tone = tone;
        changes.push("marketing-tone-normalized");
      }
    }

    const expectedAudience = audience
      ? `${audience}（客户原文明确）`
      : proposedAudience && route === "marketing" ? proposedAudience + "（制作简报指定）"
      : proposedAudience ? proposedAudience + "（制作简报建议，客户未明确指定，待审核）"
      : "客户未明确指定；任何人群假设均为待审核";
    if (task.target_audience !== expectedAudience) {
      task.target_audience = expectedAudience;
      changes.push("audience-authority-normalized");
    }

    const proposed = text(task.visual_style);
    const style = marketingStyle?.direction || proposed;
    const approvedNames = [intent, text(result._originalStoryText), text(brief.requirements), text(brief.description)];
    const namedStyle = marketingStyle ? marketingStyle.withoutUnrequestedDirectors(style) : noCastNarrative(metadata) ? style.replace(
      /(^|[，,。；;、\s])参考\s*((?:[\p{Script=Han}]{1,8}·){1,3}[\p{Script=Han}]{1,10}?)式的?/gu,
      (match, before: string, name: string) => approvedNames.some(source => source.includes(name)) ? match : before,
    ) : style;
    const normalizedStyle = marketingStyle ? marketingStyle.withoutUnrequestedTitles(namedStyle) : stripUnrequestedTitles(namedStyle, intent);
    const visualActions = normalizedStyle.replace(/《[^》]+》/gu, "")
      .replace(/(?:禁止|不得|不要)(?:出现|展示|添加)?(?:人物|角色)(?:出镜|入镜|出场)?/gu, "");
    const limited = marketingStyle && noPerson && (!normalizedStyle || incompatibleMarketingVisual(visualActions));
    const boundStyle = limited ? "按简报让观众辨认主体，清楚呈现动作、过程和结果。" : normalizedStyle;
    if (boundStyle !== proposed) {
      task.visual_style = boundStyle;
      if (style !== proposed) changes.push("marketing-visual-style-bound");
      if (namedStyle !== style) changes.push("unrequested-cinematographer-reference-removed");
      if (normalizedStyle !== namedStyle) changes.push("unrequested-external-title-removed");
      if (limited) changes.push("marketing-unverified-visuals-limited");
    }

    const contract = [
      noPerson ? "本片明确无人，不出现人物、人体局部或人物动作" : "",
      route === "marketing" && noPerson ? marketingVisualBoundary : "",
      builtinWardrobeBoundary(metadata),
      portrait ? portraitContinuity : "",
      ...(portrait ? Object.values(narrativeDelivery(brief, intent)) : []),
      noPerson ? "" : speech.instruction,
      "不得新增客户原文未提供的导演、影片或作品名",
      marketingStyle?.direction ? "简报视觉风格仅限定摄影手法，不授予素材使用、复刻或人物出镜权限，不证明商品事实" : "",
      narrative ? visualDirection : "不得把未经 G1 核验的用户痛点、操作命令、使用效果或收益承诺写成既有事实",
      claims.length ? `本次 G1 核验官方主张（以“官方仓库/官方主张”归属）：${[...new Set([...claims.slice(0, 4), ...(selectedClaim ? [selectedClaim] : [])])].join("；")}` : "",
      route === "marketing" && text(brief.purpose) ? "传播目标（不得当作商品事实）" + JSON.stringify(brief.purpose) : "",
      ...(route === "marketing" ? (Array.isArray(brief.requirements) ? brief.requirements : [brief.requirements])
        .map(text).filter(Boolean).map(value => "简报要求（商品陈述仍以 G1 为限）" + JSON.stringify(value)) : []),
      route === "marketing" ? "客户 Brief 中的品类仅作检索归类，不是已核验来源原文" : "",
    ].filter(Boolean);
    if (toneDetail) {
      const detail = "原创情绪细节（待审核）" + JSON.stringify(toneDetail);
      if (!text(task.special_notes).includes(detail)) task.special_notes = [text(task.special_notes), detail].filter(Boolean).join("\n");
    }
    const notes = text(task.special_notes);
    const contractLine = `宿主创意合同：${contract.join("；")}。`;
    if (contract.length > 0 && !notes.includes(contractLine)) {
      task.special_notes = [notes, contractLine].filter(Boolean).join("\n");
      changes.push("theme-authority-contract-injected");
    }
    const edits = [...new Set([...Object.keys(original), ...Object.keys(task)])]
      .filter(field => field !== "_workloomThemeContractNormalization" && JSON.stringify(original[field]) !== JSON.stringify(task[field]))
      .map(field => ({ field, before: editEvidence(original[field]), after: editEvidence(task[field]) }));
    if (edits.length || !isRecord(task._workloomThemeContractNormalization)) task._workloomThemeContractNormalization = {
      schemaVersion: "workloom.creative-theme-normalization/v1",
      noPerson,
      audienceSource: audience ? "customer" : proposedAudience ? "brief-proposal" : "not-specified",
      changes: [...new Set(changes.slice(start))],
      edits,
    };
  }

  const protectedText = portrait && typeof result._originalStoryText === "string" ? result._originalStoryText : usageBoundary;
  if (normalizeDisplayPlaceholders(result, protectedText)) changes.push("display-placeholders-normalized");
  if (usageBoundary) for (const task of list(result.tasks).filter(isRecord)) {
    const notes = text(task.special_notes);
    if (notes.includes(usageBoundary)) continue;
    task.special_notes = [notes, usageBoundary].filter(Boolean).join("\n");
    changes.push("theme-source-usage-boundary-preserved");
  }
  return { result, applied: changes.length > 0, changes: [...new Set(changes)] };
}
