import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { isRiskResponsesJsonSchema, RISK_RESPONSES_SCHEMA_NAME, riskResponsesJsonSchema } from "@workloom/base/model-router";
import {
  RequirementContractError, bindRequirementContract, renderRequirementContract, requirementCast,
  projectDeclaredFields, requirementHash, requirementRecord, requirementScenes, structuredDiscoveryFeedback, structuredRiskFeedback, structuredSceneFeedback, structuredSceneInstructions, structuredScenePrompt, structuredSceneSchema,
  frozenSegmentContract, techniqueReferenceSchema, validateFrozenSceneTiming, validateRequirementSchema, validateTechniqueReferences,
  verifiedRequirementContract, type FrozenSegmentContract, type RequirementCast, type RequirementRecord
} from "./requirement-contract.js";
import {
  WorkloomLLMEngine, nativeChatJsonObjectCorrected, nativeChatJsonObjectRouteCurrent, nativeChatJsonSyntaxRouteCurrent, nativeChatJsonSyntaxCorrected,
  nativeReasonCompleted, nativeReasonFailure, nativeSceneResponseRouteCurrent, nativeSceneResponseSource,
  sameNativeSceneResponseRoute, nativeRiskResponseRouteCurrent, nativeRiskResponseSource, sameNativeRiskResponseRoute, type LLMReasonResult,
} from "./llm-adapter.js";
import { parseStrictSceneJsonObject, recoverSceneJsonMissingComma, recoverSceneJsonMissingSeparators } from "./scene-json-comma-recovery.js";
import { acquireVendorRequirementEntry } from "./vendor-requirement-entry.js";
import { deriveProductionIntentContract } from "./intent-continuity.js";
import {
  marketingThemeFields, qualifyRequirementThemeInput, requirementAuthorityFailure, requirementAuthorityPrompt, scopedRequirementEngine,
  type RequirementAuthorityOptions
} from "./requirement-authority.js";
import type { PrdAuthority } from "./prd-authority.js";
import { containsPortraitExample, portraitDiscoveryOutput, portraitSceneOutput, unwrapPortraitRiskText } from "./requirement-portrait-discovery.js";
import { constrainSceneControls, narrativeShotControls, sceneControlInstructions, verifySceneControls } from "./narrative-shot-controls.js";
import { resolveControls, type ControlShot, type ShotControlPlan } from "./shot-controls.js";

type Method = (this: RequirementRecord, ...args: unknown[]) => unknown;
interface SceneWireEvidence {
  requestSha256: string;
  responseSha256: string;
  schemaSha256: string;
}
// Chat exposes the complete trimmed adapter content, not the HTTP body's bytes.
// Keep this evidence separate from the original Responses wire receipts.
type SceneSyntaxRecovery = {
  schemaVersion: "workloom.scene-chat-single-comma/v1";
  source: "adapter-content";
  schemaSha256: string;
  originalSha256: string;
  repairedSha256: string;
  insertionByteOffset: number;
} | SceneWireEvidence & (
  { schemaVersion: "workloom.scene-json-single-comma/v1"; originalSha256: string; repairedSha256: string; insertionByteOffset: number }
  | { schemaVersion: "workloom.scene-json-bounded-commas/v2"; originalSha256: string; repairedSha256: string; insertionByteOffsets: readonly number[] }
  | { schemaVersion: "workloom.scene-json-format-reissue/v1"; acceptedRawSha256: string;
      previousSyntaxFailures: readonly Readonly<{ requestSha256: string; responseSha256: string; rawSha256: string }>[] }
);
type SceneDraft = Readonly<{ body: string; hash: string; recovery?: Readonly<SceneSyntaxRecovery> }>;
type RiskTextReceipt = NonNullable<ReturnType<typeof unwrapPortraitRiskText>>["receipt"];
interface Scope {
  metadata: RequirementRecord;
  cast?: RequirementCast;
  active: boolean;
  fatal?: { error: unknown };
  authority?: PrdAuthority;
  authoritySource?: PrdAuthority;
  authorityHash?: string;
  options?: RequirementAuthorityOptions;
  optionsSource?: RequirementAuthorityOptions;
  segments?: FrozenSegmentContract;
  sceneResponsesSchema?: true;
  riskResponsesSchema?: true;
  portraitRiskText?: { discovery: RequirementRecord; receipt: RiskTextReceipt };
  sceneSyntaxRecovery?: Readonly<{
    discovery: RequirementRecord;
    receipt: Readonly<SceneSyntaxRecovery & { sceneHash: string }>;
  }>;
}
const scopes = new AsyncLocalStorage<Scope>();
const receivers = new WeakMap<object, Scope>();
const discoveryJsonCorrection = "\n\n## 上一次原生需求 JSON 语法纠正\n"
  + "上一次已返回正文，但正文无法解析为 JSON。根据完整原始输入和本次实际 schema 重新生成完整 JSON 对象。"
  + "检查逗号、对象与数组闭合、引号和转义。只输出对象，禁止代码围栏或解释。";
const sceneJsonCorrection = "\n\n## 上一次原生场景 JSON 语法纠正\n"
  + "上一次已返回正文，但正文无法解析为 JSON。根据完整原始输入和本次实际 schema 重新生成一个完整 JSON 对象。"
  + "检查数组元素之间的逗号、对象与数组逐层闭合，以及字符串内引号和换行的合法转义。只输出对象，禁止代码围栏或解释。";
const strictSceneJsonPresentation = "\n\n## 原生场景 JSON 排版自检\n"
  + "用标准 JSON 逐行输出：每个对象键值与每个数组元素各占一行，除同级最后一项外都用 ASCII 逗号分隔。"
  + "中文描述内避免裸双引号；必须保留时使用 JSON 转义。先核对所有数组和对象都闭合，再返回完整 JSON 对象。";
const sceneFinalFormatReissue = "\n\n## 两次原生语法失败后的末次格式重生成\n"
  + "仅依据本请求的完整原文、已审要求和同一实际 JSON Schema 重新生成，前两次正文无效且未作为输入。"
  + "逐个写完完整对象成员或数组元素再换行，检查相邻值之间恰有一个 ASCII 逗号；"
  + "使用清楚简短的句子描述每个动作，保留全部人物、动作、道具、先后、可见状态与冻结区间，不合并或省略场景。"
  + "在本次回答内核对闭合括号和转义，只交完整有效的原生 JSON，不给草稿或解释。";

const nativeAudienceIntro = '你是一位操过多个全球爆款短片的传播策略师。基于视频主题做受众分析，但你输出的不是"人群标签"，而是"这群人为什么会在第3秒停下来、在第50秒转发"。';
const nativeAudienceRule = "3. contentExpectations 至少包含一条'无需字幕也能看懂的视觉叙事'类全球化要求，和一条'可复述可转发的钉子台词'类传播要求。";
const nativeAudienceAnalysis = [
  "\n\n【分析心法】",
  "1. emotionTriggers 必须写到具体画面级：不是'匠人精神感人'，而是'老匠人颤抖的手与一整车人的安危之间的张力'——每个触发点都要能直接翻译成镜头。",
  "2. painPoints 写现代生活的缺失感（快节奏/技艺消逝/承诺稀缺），不写生理痛点。",
  nativeAudienceRule,
  "4. secondaryAudience 写'有具体记忆关联的人'（去过京都的游客/手艺人），不写泛人群。",
  "",
  "【原始故事文本是核心依据】所有结论必须能从原文细节里找到出处，禁止套模板。",
].join("\n");

function boundedAudiencePrompt(original: string, portrait: boolean): string {
  const format = original.lastIndexOf("\n\n请输出 JSON 格式的受众分析：");
  const analysis = original.lastIndexOf("\n\n【分析心法】", format);
  if (!original.startsWith(`${nativeAudienceIntro}\n\n视频类型: `) || format < 0 || analysis < 0
    || original.slice(analysis, format) !== nativeAudienceAnalysis) {
    requirementAuthorityFailure("REQUIREMENT_VENDOR_UNAVAILABLE", "AudienceProfiler 原始受众指令边界发生变化");
  }
  // Replace the pinned instructions, keeping identical text in input fields intact.
  if (portrait) {
    return "根据本次 G2 做受众分析，说明观众为什么能理解故事。"
      + original.slice(nativeAudienceIntro.length, analysis)
      + "\n\n受众假设仅说明可能的感受、理解与动机。情绪触发和内容期望只依据 G2 已有内容，"
      + "不另编情节、道具、台词或出现时点，不指定镜头、事件次数或声音方案，不把推测写成客户要求。";
  }
  const rules = nativeAudienceAnalysis.replace(nativeAudienceRule,
    "3. contentExpectations 以可观察的画面、动作与原生声场描述观众如何理解或分享本片。"
    + "不新增对白、旁白、口播、传播短句或屏上文字；只保留冻结 Brief 已授权的后期文字。");
  return "你是一位传播策略师。基于本片主题做受众分析，用实际能看到或听到的内容解释观众的注意力和传播动机。"
    + original.slice(nativeAudienceIntro.length, analysis) + rules
    + "\n\n本次受众细分、情绪触发与传播动机属于待审假设。以冻结 Brief 与本次已审创意为边界，"
    + "不得把未有来源的数字、时点、动作次数或商品名写成本片要求，不得把创作推测升级为商品事实。"
    + "商品事实只引用本次 G1 已接受且获本片使用的原文；不要从推测补齐或改写型号及用途。"
    + original.slice(format);
}

/** The worker validates the private manifest and its project claim. This view
 * can only constrain discovery for that same pin. It never grants asset use. */
function portraitDiscoveryContext(scope: Scope, cast: RequirementCast, input: unknown): string | undefined {
  const row = (v: unknown): v is RequirementRecord => !!v && typeof v === "object" && !Array.isArray(v);
  const { pipelineRoute, brief, customerOriginalIntent } = scope.metadata;
  const actor = cast.characters[0];
  if (scope.authority || !row(pipelineRoute) || pipelineRoute.kind !== "narrative"
    || !row(brief) || brief.videoModelId !== "happywan" || !row(brief.constraints)
    || cast.mode !== "builtin" || cast.characters.length !== 1 || actor?.kind !== "authorized-real"
    || !row(actor.authorization) || actor.authorization.status !== "real-authorized" || actor.id !== brief.character) return;
  const pin = brief.constraints.portraitReuseSha256;
  if (typeof pin !== "string" || !/^[a-f0-9]{64}$/u.test(pin)
    || pin !== process.env.HR_REAL_PORTRAIT_MANIFEST_SHA256?.trim()) return;
  const wardrobe = Array.isArray(actor.wardrobe)
    ? actor.wardrobe.filter(row).filter(item => typeof actor.activeWardrobeId === "string" && item.id === actor.activeWardrobeId)
    : [];
  if (actor.activeWardrobeId !== undefined && wardrobe.length !== 1) {
    requirementAuthorityFailure("REQUIREMENT_CAST_CONFLICT", "本次叙事人物服装未唯一匹配当前档案");
  }
  const upstream = requirementRecord(input, "本次叙事主题");
  const fields = ["type", "theme", "duration_sec", "tone", "description", "visual_style", "dialogue_requirement",
    "special_notes", "target_audience", "creative_style", "difficulty"];
  return "\n\n## 本次 G2 叙事依据\n"
    + JSON.stringify(Object.fromEntries(fields.map(key => [key, upstream[key]])))
    + "\n客户原文及交付约束 " + JSON.stringify({ customerOriginalIntent, productionRequirements: brief.productionRequirements })
    + "\n唯一出镜角色 " + JSON.stringify({ id: actor.id, name: actor.name, role: actor.role })
    + "。出镜照片仅供视觉参考，不代表声音授权。对白、画外音与旁白依原文、已审创意及实际说话人资格决定。"
    + "如有发声，明确说话人、声音来源和对应的场景，核对原句、时点和次数，不能自行增加说话人或冒认授权。"
    + "授权缺口应交独立审核，不得编造已获许可。"
    + (wardrobe.length ? "\n本次唯一生效造型 " + JSON.stringify({ appearance: actor.appearance, wardrobe: wardrobe[0] })
      + "。在每个场景的目的、道具、动作、风险和视听手法中逐项核对造型、朝向与可见范围。"
      + "动作描述只引用当前造型中实际存在的物件，不能按职业另配服装。以动作契约为准，不能依靠后续建议更正矛盾。" : "")
    + "\n";
}

/** Resolve inheritance and local overrides before showing either writer a
 * shot. Never serialize the plan, its unused layers or the full field set. */
function portraitCutDirections(plan: ShotControlPlan, controls: ControlShot[]) {
  const resolved = resolveControls(plan);
  if (resolved.issues.length || resolved.shots.length !== controls.length) {
    throw new RequirementContractError("CONTROL_INPUT", "无法核对本次精控视听要求");
  }
  const rows = controls.map((shot, i) => {
    const selected = resolved.shots[i]!;
    if (selected.shotId !== shot.shotId) throw new RequirementContractError("CONTROL_INPUT", "精控视听要求与镜号不符");
    const { composition, camera_movement, lighting, depth_of_field, color_palette, transition, audio, director_instruction } = selected.fields;
    const visual = { shotId: shot.shotId, composition, camera_movement, lighting, depth_of_field, color_palette, transition };
    // The slot table already lists voice separately. Retain the original
    // sound text unless a control layer or timed sound changes its contents.
    const sound = shot.sound && !shot.overrides?.audio && !shot.events?.some(event => event.sound) ? shot.sound : audio;
    return {
      visual,
      scene: { ...shot, purpose: director_instruction, sound },
      reference: { ...visual, scene: shot.scene, action: shot.action, speech: shot.speech, audio },
    };
  });
  const limits = "各镜只用本镜原文和已选手法，不补写时点、次数或切点，不把局部选择推及其他镜头。"
    + "镜内发声窗只约束人声，现场声按本镜原有声源和同步点处理。原片禁字与后期字幕分开核对。"
    + "不增删后期字幕、片名、封面或配乐要求，不把后期内容写进原片或当作发声依据。";
  return {
    scenes: rows.map(row => row.scene),
    scene: "\n\n【精控场景核对】\n" + JSON.stringify(rows.map(row => row.visual))
      + "\npurpose 不另排发声时点。只写本镜可见画面、叙事作用和已有声源、原句。"
      + "发声窗口只认本镜 sound 明示的起止，需引用时逐字照录，保留小数，不取整、不换算、不从动作或镜长推算。"
      + "voiceover 是画外旁白，不写人物开口、对口型或说出旁白。动作只描述画面中实际发生的事。" + limits,
    reference: "\n\n【逐镜视听依据】\n" + JSON.stringify(rows.map(row => row.reference))
      + "\nstyleReferences 每条点明对应的 shotId，只说明已有摄影、剪辑或声音选择如何服务该镜画面。"
      + "剪辑只按既定镜序描述衔接。光向、景深、运镜、转场和声源没有明示就不指定，不得推及全片或所有空镜。"
      + "不提出后期方案，不另写交付要求。" + limits,
  };
}

function narrativeScenePrompt(prompt: string, original: unknown, controlled: boolean): string {
  // structuredScenePrompt has already verified this entire terminal vendor
  // block. Search only after the source fields and before the intent appendix.
  const sourceEnd = typeof original === "string" ? original.lastIndexOf("\n\n请设计 ") : -1;
  const start = prompt.indexOf("\n2. 每个场景必须有 emotionalBeat", sourceEnd);
  const last = "【时长铁律】所有场景时长之和≈目标时长；climax 场景时长必须≥任一其他场景的1.3倍——重点不突出等于没有重点。";
  const end = prompt.indexOf(last, start);
  if (sourceEnd < 0 || start < sourceEnd || end <= start) {
    requirementAuthorityFailure("REQUIREMENT_VENDOR_UNAVAILABLE", "SceneArchitect 叙事指令边界发生变化");
  }
  let body = prompt.slice(0, start);
  if (controlled) {
    const rule = "逐节点内容、数量和时长仍由本次模型创作，输出前核对节点数与时长之和；不得用预制节点或返回后补值替代。";
    const from = body.indexOf("场景数量与逐节点时长由本次模型根据叙事自行决定", sourceEnd);
    const schema = body.indexOf("本次实际 SceneArchitect 响应 JSON Schema", from);
    const endRule = body.indexOf(rule, schema);
    if (from !== sourceEnd + 2 || schema <= from || endRule <= schema) {
      requirementAuthorityFailure("REQUIREMENT_VENDOR_UNAVAILABLE", "精控场景指令边界发生变化");
    }
    body = body.slice(0, from) + body.slice(schema, endRule)
      + "\n1. 按本次精控顺序创作完整节点，逐项核对每镜时长，再核对全片总时长。";
  }
  return body
    + "\n2. 主体节点 scenes[i] 须按枚举选择 emotionalBeat，index 从 1 开始连续递增。"
    + "\n3. 依 G2 和实际时长安排节奏与结尾。每场 purpose 写清可拍画面和叙事作用，keyElements 填 1–3 个真实可见元素。"
    + "\n4. 逐场核对动作起止、接触对象、受力、位置、运动方向与结果。跨场衔接人物造型、可见道具状态、光线和声源，"
    + "变化须有可见可听的依据。目的、关键元素和动作不能互相矛盾。逐段核对同一事件的先后和出现次数。"
    + "\n5. 如有台词，在所属场景说明说话人及原句。仅按实际剧情和授权决定是否发声。只输出符合上述 schema 的 JSON。"
    + prompt.slice(end + last.length);
}

const frozenSilentRiskBoundary = "商品身份、型号及用途以本次 G1 已接受原文为准，并遵守冻结 Brief 的使用范围；"
  + "不得从受众推测新增事实、数字或动作节拍。叙事风险和缓解须对照下附本次实际场景草案与冻结分段，"
  + "保持现有动作、先后、原生声音和后期文字要求。待确认内容留在技术风险，不能写成 businessConstraints。";

function verifiedNativeRiskSchema(value: unknown) {
  const schema = requirementRecord(structuredClone(value), "RiskAssessor 原始 schema");
  const properties = requirementRecord(schema.properties, "RiskAssessor 原始 schema 属性");
  const risks = requirementRecord(properties.technicalRisks, "RiskAssessor 原始风险列表 schema");
  const item = requirementRecord(risks.items, "RiskAssessor 原始风险项 schema");
  if (Object.hasOwn(item, "additionalProperties")) {
    requirementAuthorityFailure("REQUIREMENT_VENDOR_UNAVAILABLE", "RiskAssessor 原始风险项 schema 发生变化");
  }
  item.additionalProperties = false;
  if (!isRiskResponsesJsonSchema({ name: RISK_RESPONSES_SCHEMA_NAME, schema })) {
    requirementAuthorityFailure("REQUIREMENT_VENDOR_UNAVAILABLE", "RiskAssessor 原始 schema 与受控结构发生变化");
  }
  return riskResponsesJsonSchema.schema;
}

function frozenSceneAnnex(segments: FrozenSegmentContract, draft: SceneDraft): string {
  const proof = draft.recovery;
  const scene = !proof
    ? `本次 SceneArchitect 已通过结构校验的完整原始 JSON（场景摘要 ${draft.hash}，仍待独立 G3 审核）：\n${draft.body}\n`
    : proof.schemaVersion === "workloom.scene-json-format-reissue/v1"
      ? `本次 SceneArchitect 原生格式重生成并通过严格结构校验的完整 JSON（场景摘要 ${draft.hash}，仍待独立 G3 审核）：\n${draft.body}\n格式重生成证据：${JSON.stringify(proof)}\n`
      : `本次 SceneArchitect ${proof.schemaVersion === "workloom.scene-json-single-comma/v1" ? "单" : "多"}分隔符校正后通过严格结构校验的完整 JSON（场景摘要 ${draft.hash}，仍待独立 G3 审核）：\n${draft.body}\n语法校正证据：${JSON.stringify(proof)}\n`;
  return "\n\n## 本次冻结分段及原生场景草案\n"
    + `精确硬切合同（客户权威）：\n${JSON.stringify(segments)}\n`
    + scene
    + "用原草案的区间、动作先后、机位和声场做交叉核对，建议应指出作用的现有区间。"
    + "不得新增生成段、补拍输出或依赖额外生成的插入镜头，不得改动已有硬切、时长、动作前提或终态。"
    + "需要调整时，在对应单次生成输出内部控制构图、机位移动、遮挡、运动或声场，保留 Brief 要求可辨认的动作和结果。"
    + "跨硬切核对同一人物、服装与护具、发型、姿态、道具、运动方向和相对位置。前段终态与后段首态相承，只有草案明确展示的动作才改变状态。"
    + "若当前方案有矛盾或无法在既定段内完成，按真实风险报告，指出受影响的具体动作、状态或区间，交 G3 审核。"
    + "不要把额外生成、跳过必需动作或换成未获批准的方案写成可执行缓解或参考。\n";
}

/**
 * The vendor treats every populated brief as a marketing brief. A host-routed
 * narrative run must bypass that suffix while retaining duration/platform in
 * the already-built pipeline intent.
 */
export function narrativeThemeInputForRoute(
  value: unknown,
  metadataValue: unknown,
): string | undefined {
  const metadata = metadataValue && typeof metadataValue === "object" && !Array.isArray(metadataValue)
    ? metadataValue as Record<string, unknown>
    : undefined;
  const route = metadata?.pipelineRoute;
  const kind = route && typeof route === "object" && !Array.isArray(route)
    ? (route as Record<string, unknown>).kind
    : undefined;
  return kind === "narrative" && typeof value === "string" ? value : undefined;
}

function fatal(scope: Scope, error: unknown): never {
  if (!scope.authority) throw error;
  scope.fatal ??= { error };
  throw scope.fatal.error;
}
function guard<T>(scope: Scope, operation: () => T): T {
  try {
    if (!scope.active || scopes.getStore() !== scope) requirementAuthorityFailure("REQUIREMENT_SCOPE_CLOSED", "运行结束后不能继续消耗需求合同");
    if (scope.fatal) throw scope.fatal.error;
    if (scope.authoritySource && requirementHash(scope.authoritySource) !== scope.authorityHash) {
      requirementAuthorityFailure("REQUIREMENT_AUTHORITY_CHANGED", "宿主私有需求权威原件在本次运行中发生变化");
    }
    if (scope.optionsSource && (scope.optionsSource.approvedTheme !== scope.options!.approvedTheme
      || scope.optionsSource.validateAuthority !== scope.options!.validateAuthority)) {
      requirementAuthorityFailure("REQUIREMENT_AUTHORITY_CHANGED", "宿主私有校验或批准上下文入口发生变化");
    }
    return operation();
  } catch (error) { return fatal(scope, error); }
}
async function awaited<T>(scope: Scope, operation: () => T | Promise<T>): Promise<T> {
  try {
    guard(scope, () => undefined);
    const result = await operation();
    guard(scope, () => undefined);
    return result;
  } catch (error) { return fatal(scope, error); }
}

/** The immutable authority belongs to this awaited Studio run, including its discovery agents. */
export async function withRequirementContractScope<T>(
  metadata: RequirementRecord, operation: () => T | Promise<T>, options?: RequirementAuthorityOptions
): Promise<T> {
  const scope: Scope = { metadata: structuredClone(metadata), active: true,
    ...(options ? { authority: structuredClone(options.authority), authoritySource: options.authority,
      authorityHash: requirementHash(options.authority), options: Object.freeze({ ...options }), optionsSource: options } : {}) };
  return scopes.run(scope, async () => {
    try {
      if (scope.authority && requirementHash(scope.metadata) !== requirementHash(scope.authority.metadata)) {
        requirementAuthorityFailure("REQUIREMENT_AUTHORITY_CHANGED", "需求清单与宿主私有权威不属于同一输入快照");
      }
      if (scope.authority && scope.metadata.brief !== undefined) {
        const brief = requirementRecord(scope.metadata.brief, "冻结客户 Brief");
        scope.segments = frozenSegmentContract(brief, brief.duration);
        if (scope.segments) {
          const format = process.env.WORKLOOM_VIDEO_SCENE_RESPONSE_FORMAT ?? "json_object";
          if (format === "json_schema") scope.sceneResponsesSchema = true;
          else if (format !== "json_object") {
            requirementAuthorityFailure("REQUIREMENT_VENDOR_UNAVAILABLE", "冻结场景模型响应格式未获本机受控配置支持");
          }
          const riskFormat = process.env.WORKLOOM_VIDEO_RISK_RESPONSE_FORMAT;
          if (scope.authority.profile.speechPolicy === "none" && riskFormat !== undefined) {
            if (riskFormat !== "json_schema" || !scope.sceneResponsesSchema) {
              requirementAuthorityFailure("REQUIREMENT_VENDOR_UNAVAILABLE", "冻结风险评估需要已启用的原生场景及风险 JSON Schema");
            }
            scope.riskResponsesSchema = true;
          }
        }
      }
      return await awaited(scope, operation);
    }
    finally { scope.active = false; }
  });
}

function currentScope(): Scope | undefined {
  const scope = scopes.getStore();
  if (scope) guard(scope, () => undefined);
  return scope;
}
/** Read-only snapshot for host bridges that run inside the current preproduction scope. */
export function currentRequirementMetadata(): RequirementRecord | undefined {
  const scope = currentScope();
  return scope ? structuredClone(scope.metadata) : undefined;
}
function receiverScope(receiver: object): Scope | undefined {
  const scope = currentScope(), bound = receivers.get(receiver);
  if (bound && bound !== scope) {
    return fatal(scope ?? bound, new RequirementContractError("REQUIREMENT_SCOPE_CONFLICT", "需求对象不能脱离其原运行作用域调用"));
  }
  return scope;
}
function bindReceiver(scope: Scope, receiver: object): void {
  if (!scope.authority) return;
  const bound = receivers.get(receiver);
  if (bound && bound !== scope) requirementAuthorityFailure("REQUIREMENT_SCOPE_CONFLICT", "需求对象已经属于另一运行");
  receivers.set(receiver, scope);
}
function scopeCast(scope: Scope): RequirementCast {
  return scope.cast ??= requirementCast(scope.metadata);
}
function audience(scope: Scope): unknown {
  return scope.metadata.brief && requirementRecord(scope.metadata.brief, "Brief").audience;
}
function method(owner: RequirementRecord, key: string): Method {
  const value = owner[key];
  if (typeof value !== "function") throw new RequirementContractError("REQUIREMENT_VENDOR_UNAVAILABLE", `vendor 缺少 ${key}`);
  const descriptor = Object.getOwnPropertyDescriptor(owner, key);
  if (descriptor && descriptor.writable === false && !descriptor.set) {
    throw new RequirementContractError("REQUIREMENT_VENDOR_UNAVAILABLE", `vendor ${key} 不可安装兼容桥`);
  }
  return value as Method;
}

interface Change { owner: RequirementRecord; key: string; original: PropertyDescriptor; patched: Method }
interface Installed { changes: Change[] }
const active = new WeakMap<object, Installed>();
const nativeIdentities = new WeakMap<object, Array<{ owner: RequirementRecord; key: string; original: PropertyDescriptor }>>();
function sameDescriptor(a: PropertyDescriptor | undefined, b: PropertyDescriptor): boolean {
  return Boolean(a && a.value === b.value && a.writable === b.writable && a.configurable === b.configurable
    && a.enumerable === b.enumerable && a.get === b.get && a.set === b.set);
}

export function assertRequirementContractBridge(vendorPrototype: object): void {
  const state = active.get(vendorPrototype);
  if (!state || state.changes.some(change => !sameDescriptor(Object.getOwnPropertyDescriptor(change.owner, change.key),
    { ...change.original, value: change.patched }))) {
    throw new RequirementContractError("REQUIREMENT_BRIDGE_CHANGED", "需求合同桥身份发生变化");
  }
}

/** Pure dependency seam for isolated fixtures; production supplies the exact cached vendor prototypes. */
export function installRequirementContractBridge(
  vendorPrototype: RequirementRecord, discoveryPrototype: RequirementRecord, themePrototype?: RequirementRecord
): () => void {
  if (active.has(vendorPrototype)) throw new RequirementContractError("REQUIREMENT_BRIDGE_ACTIVE", "需求合同桥应通过共享引用计数安装");
  const previous = nativeIdentities.get(vendorPrototype);
  if (previous?.some(change => !sameDescriptor(Object.getOwnPropertyDescriptor(change.owner, change.key), change.original))) {
    throw new RequirementContractError("REQUIREMENT_BRIDGE_CHANGED", "原始 vendor 方法与首次受控身份不一致");
  }
  const convert = method(vendorPrototype, "_convertDiscoveryToRequirementList");
  const render = method(vendorPrototype, "_renderRequirementContract");
  const discover = method(discoveryPrototype, "discover");
  const fast = method(discoveryPrototype, "_fastMode");
  const markdown = method(discoveryPrototype, "generateMarkdown");
  const themeInput = themePrototype ? method(vendorPrototype, "_buildThemeInput") : undefined;
  const themeGenerate = themePrototype ? method(themePrototype, "generate") : undefined;
  const changes: Change[] = [];
  const check = (scope: Scope) => guard(scope, () => assertRequirementContractBridge(vendorPrototype));
  const protectModel = <T>(scope: Scope, operation: () => T): T => guard(scope, () => {
    check(scope);
    scope.options?.validateAuthority();
    return operation();
  });
  const promptContext = (scope: Scope): string => guard(scope, () => {
    if (!scope.authority) requirementAuthorityFailure("REQUIREMENT_AUTHORITY_REQUIRED", "缺少宿主私有需求权威");
    return requirementAuthorityPrompt(scope.authority, scope.options?.approvedTheme());
  });

  const qualifiedInput: Method = function (...args) {
    const scope = receiverScope(this);
    const narrativeInput = narrativeThemeInputForRoute(args[0], args[1] ?? {});
    if (narrativeInput !== undefined) return narrativeInput;
    if (!scope?.authority) return Reflect.apply(themeInput!, this, args);
    return guard(scope, () => {
      check(scope); bindReceiver(scope, this);
      return qualifyRequirementThemeInput(Reflect.apply(themeInput!, this, args), args[0], args[1] ?? {});
    });
  };
  const themed: Method = async function (...args) {
    const scope = receiverScope(this);
    if (!scope?.authority) return Reflect.apply(themeGenerate!, this, args);
    return awaited(scope, async () => {
      check(scope); bindReceiver(scope, this);
      const view = Object.create(this) as RequirementRecord;
      const protect = <T>(operation: () => T) => protectModel(scope, operation);
      view.llmEngine = protect(() => scopedRequirementEngine(this.llmEngine, protect, () => promptContext(scope)));
      const extract = method(this, "_extractFieldsWithLLM");
      view._extractFieldsWithLLM = function (this: RequirementRecord, ...input: unknown[]) {
        // The native extraction/JSON retry remains in place. A swallowed failure is sticky.
        return awaited(scope, async () => marketingThemeFields(await Reflect.apply(extract, this, input)));
      };
      const resolver = requirementRecord(this.typeResolver, "原始主题动态类型解析器");
      const resolve = method(resolver, "resolve");
      method(resolver, "_fallbackConfig");
      const resolverView = Object.create(resolver) as RequirementRecord;
      resolverView.llmEngine = protect(() => scopedRequirementEngine(resolver.llmEngine, protect, () => promptContext(scope)));
      // This cache contains themes, input-specific descriptions/notes and audience,
      // keyed only by type. A private run cannot reuse a different run's creative input.
      // Only a dynamic type that would have hit that cache adds at most one dispatch.
      resolverView.cacheEnabled = false;
      resolverView.resolve = function (this: RequirementRecord, ...input: unknown[]) {
        return awaited(scope, () => Reflect.apply(resolve, this, input));
      };
      resolverView._fallbackConfig = function () {
        return guard(scope, () => requirementAuthorityFailure("REQUIREMENT_THEME_UNVERIFIED", "本次主题动态类型失败，拒绝规则主题回填"));
      };
      view.typeResolver = resolverView;
      const result = requirementRecord(await Reflect.apply(themeGenerate!, view, args), "真实主题生成结果");
      check(scope);
      if (!Array.isArray(result.tasks) || result.tasks.some(task => requirementRecord(task, "真实主题 task")._degraded)) {
        requirementAuthorityFailure("REQUIREMENT_THEME_UNVERIFIED", "本次主题生成失败或降级，不能用规则主题继续");
      }
      return result;
    });
  };

  const converted: Method = async function (discovery, upstream, metadata) {
    const scope = receiverScope(this);
    if (!scope) return Reflect.apply(convert, this, [discovery, upstream]);
    return awaited(scope, async () => {
      const expectedCast = scope ? scopeCast(scope).hash : undefined;
      const ownerAudience = scope ? audience(scope) : undefined;
      if (scope && requirementCast(requirementRecord(metadata, "转换 metadata")).hash !== expectedCast) {
        throw new RequirementContractError("REQUIREMENT_CAST_CHANGED", "转换前人物合同与本次宿主选择不一致");
      }
      // The controlled caller really awaits this result; original profile generation is not replaced.
      const original = await Reflect.apply(convert, this, [discovery, upstream]);
      if (currentScope() !== scope) throw new RequirementContractError("REQUIREMENT_SCOPE_CLOSED", "转换结束时运行作用域已经关闭");
      const bound = bindRequirementContract(original, discovery, upstream, metadata, expectedCast!,
        typeof ownerAudience === "string" && ownerAudience.trim() ? ownerAudience : null, scope.segments);
      if (scope && !scope.authority && bound && typeof bound === "object") {
        scope.metadata._workloomRequirementContract = structuredClone(
          (bound as RequirementRecord)._workloomRequirementContract,
        );
      }
      return bound;
    });
  };
  const rendered: Method = function (intent, metadata, list, discovery) {
    const scope = receiverScope(this);
    if (!scope) return Reflect.apply(render, this, [intent, metadata, list, discovery]);
    return guard(scope, () => {
      const contract = verifiedRequirementContract(list, metadata, discovery);
      if (contract.cast.hash !== scopeCast(scope).hash) throw new RequirementContractError("REQUIREMENT_CAST_CHANGED", "G3 使用了另一运行的人物合同");
      const ownerAudience = audience(scope);
      if (contract.ownerAudience !== (typeof ownerAudience === "string" && ownerAudience.trim() ? ownerAudience : null)) {
        throw new RequirementContractError("REQUIREMENT_AUDIENCE_CHANGED", "G3 与本次宿主冻结的客户受众口径不一致");
      }
      let report = renderRequirementContract(contract, requirementRecord(metadata, "G3 metadata"));
      const riskText = scope.portraitRiskText;
      if (riskText) {
        if (riskText.discovery !== discovery || riskText.receipt.riskHash !== requirementHash(riskText.discovery.riskAssessment)) {
          throw new RequirementContractError("REQUIREMENT_DISCOVERY_CHANGED", "G3 未绑定本次风险文本结构转换记录");
        }
        report += "\n\n## 原生风险文本结构转换记录\n" + JSON.stringify(riskText.receipt) + "\n";
      }
      const evidence = scope.sceneSyntaxRecovery;
      if (!evidence) return report;
      if (evidence.discovery !== discovery || evidence.receipt.sceneHash !== requirementHash(evidence.discovery.sceneStructure)) {
        throw new RequirementContractError("REQUIREMENT_DISCOVERY_CHANGED", "G3 未绑定本次语法校正场景");
      }
      const title = evidence.receipt.schemaVersion === "workloom.scene-chat-single-comma/v1" ? "Chat 单分隔符校正"
        : evidence.receipt.schemaVersion === "workloom.scene-json-single-comma/v1" ? "单分隔符校正"
        : evidence.receipt.schemaVersion === "workloom.scene-json-bounded-commas/v2" ? "多分隔符校正" : "格式重生成";
      return report + `\n\n## 原生场景${title}证据\n${JSON.stringify(evidence.receipt)}\n`;
    });
  };
  const discovered: Method = async function (input) {
    const scope = receiverScope(this);
    if (!scope) return Reflect.apply(discover, this, [input]);
    return awaited(scope, async () => {
      check(scope); bindReceiver(scope, this);
      const cast = scopeCast(scope);
      const portrait = portraitDiscoveryContext(scope, cast, input);
      // Capture this independently of the frozen silent branch. An unpinned
      // portrait, a generic narrative or a different cast cannot opt in.
      const portraitRiskFormat = portrait ? process.env.WORKLOOM_VIDEO_RISK_RESPONSE_FORMAT : undefined;
      if (portraitRiskFormat !== undefined && portraitRiskFormat !== "json_schema") {
        requirementAuthorityFailure("REQUIREMENT_VENDOR_UNAVAILABLE", "本次真人叙事风险评估只支持显式原生 JSON Schema 或不配置");
      }
      const controls = !scope.authority ? narrativeShotControls(scope.metadata) : undefined;
      if (controls && Number(requirementRecord(input, "本次精控上游输入").duration_sec)
        !== controls.reduce((sum, shot) => sum + shot.duration, 0)) {
        throw new RequirementContractError("CONTROL_SHOT_DURATION", "精控镜长之和与本次 G2 不一致");
      }
      const cuts = portrait && controls
        ? portraitCutDirections(scope.metadata.shotControlPlan as ShotControlPlan, controls) : undefined;
      const brief = scope.authority && scope.metadata.brief !== undefined
        ? requirementRecord(scope.metadata.brief, "冻结客户 Brief") : {};
      const techniqueOnly = typeof brief.requirements === "string"
        && /参考(?:案例)?(?:只|仅)(?:写|使用)无品牌的?摄影[、，,]剪辑(?:和|与|及|[、，,])声音手法/u.test(brief.requirements);
      const segments = scope.segments;
      const frozenSilent = segments !== undefined && scope.authority?.profile.speechPolicy === "none";
      if (segments && Number(requirementRecord(input, "原始洞察来源").duration_sec) !== segments.totalSeconds) {
        throw new RequirementContractError("REQUIREMENT_SCENE_UNVERIFIED", "上游创意时长与冻结分段合同不一致");
      }
      const agents = requirementRecord(this.agents, "需求洞察 agents");
      let sceneDraft: SceneDraft | undefined;
      let riskTextReceipt: RiskTextReceipt | undefined;
      if (scope.sceneSyntaxRecovery || scope.portraitRiskText) requirementAuthorityFailure("REQUIREMENT_DISCOVERY_CHANGED", "本次运行已有绑定校正证据的原生洞察");
      const inputHash = scope.authority || portrait || controls ? requirementHash(input) : undefined;
      const originalEngine = this;
      const requireActiveScope = () => {
        guard(scope, () => {
          check(scope);
          if (inputHash && (originalEngine.agents !== agents || requirementHash(input) !== inputHash)) {
            requirementAuthorityFailure("REQUIREMENT_DISCOVERY_CHANGED", "需求输入或原始 agents 在本次调用中发生变化");
          }
        });
      };
      const guardedAgents = Object.fromEntries(Object.entries(agents).map(([name, value]) => {
        const agent = requirementRecord(value, `洞察 agent ${name}`);
        const call = method(agent, "_callLLM"), fallback = method(agent, "_fallback");
        const view = Object.create(agent) as RequirementRecord;
        if (scope.authority) {
          const protect = <T>(operation: () => T) => protectModel(scope, () => { requireActiveScope(); return operation(); });
          view.llmEngine = protect(() => scopedRequirementEngine(agent.llmEngine, protect, () => promptContext(scope), () => {
            const upstream = requirementRecord(input, "原始洞察来源");
            const story = upstream._originalStoryText || upstream.original_story_text || "";
            if (typeof story !== "string") requirementAuthorityFailure("REQUIREMENT_DISCOVERY_CHANGED", "本次原始故事不是完整文本");
            return story;
          }));
          view._validateAndFill = function (this: RequirementRecord, value: unknown, schema: unknown) {
            requireActiveScope();
            validateRequirementSchema(value, schema);
            return structuredClone(value);
          };
        }
        view._callLLM = function (this: RequirementRecord, ...args: unknown[]) {
          requireActiveScope();
          return Reflect.apply(call, this, args);
        };
        view._fallback = function (this: RequirementRecord, ...args: unknown[]) {
          requireActiveScope();
          if (scope.authority) return guard(scope, () => requirementAuthorityFailure("REQUIREMENT_DISCOVERY_UNVERIFIED", "本次需求模型失败，拒绝规则洞察回填"));
          return Reflect.apply(fallback, this, args);
        };
        return [name, view];
      }));
      if (scope.authority || portrait || controls) {
        for (const [name, label] of [
          ["audience", "AudienceProfiler"], ["risk", "RiskAssessor"], ["reference", "ReferenceCurator"],
        ] as const) {
          if (!scope.authority && !portrait && name !== "risk") continue;
          const agent = requirementRecord(guardedAgents[name], label);
          const run = method(agent, "run"), call = method(agent, "_callLLM"), build = method(agent, "_buildPrompt");
          const agentView = Object.create(agent) as RequirementRecord;
          const unverified = (reason: string) => new RequirementContractError("REQUIREMENT_DISCOVERY_UNVERIFIED", `${label} ${reason}`);
          let finalFailure: { error: unknown } | undefined;
          agentView.run = async function (this: RequirementRecord, value: unknown, schema: unknown) {
            requireActiveScope();
            finalFailure = undefined;
            const techniqueReference = name === "reference" && (techniqueOnly || !!portrait);
            const riskSchema = name === "risk" && (scope.riskResponsesSchema || portraitRiskFormat === "json_schema")
              ? guard(scope, () => verifiedNativeRiskSchema(schema)) : undefined;
            const effectiveSchema = riskSchema ?? (techniqueReference ? techniqueReferenceSchema(schema)
              : portrait && name === "risk" ? verifiedNativeRiskSchema(schema) : schema);
            const runView = Object.create(this) as RequirementRecord;
            let pendingFeedback = "", attemptFeedback = "";
            let started = false, correctionUsed = false;
            let currentFailure: { error: unknown } | undefined;
            let riskDeadline: number | undefined;
            let activeRiskSlot: { previous?: LLMReasonResult } | undefined;
            let currentRisk: LLMReasonResult | undefined;
            let currentRiskData: { body: RequirementRecord; sha256: string } | undefined;
            let riskBasePrompt: string | undefined;
            let portraitResponse: LLMReasonResult | undefined;
            const portraitChat = portrait && !riskSchema && this.llmEngine instanceof WorkloomLLMEngine ? this.llmEngine : undefined;
            if (portrait && !riskSchema) {
              // The native engine appends the entire story after the agent's
              // instructions. Keep the story intact and close the data block
              // before the adapter adds its JSON Schema.
              const model = requirementRecord(this.llmEngine, label + " 已守护模型");
              const reason = method(model, "reasonStructured");
              const fields = Object.keys(requirementRecord(requirementRecord(effectiveSchema, label).properties, label));
              runView.llmEngine = Object.create(model, {
                reasonStructured: { value: async (prompt: unknown, nativeSchema: unknown, options: unknown) => {
                  requireActiveScope();
                  if (typeof prompt !== "string" || nativeSchema !== effectiveSchema) throw unverified("本次输入或结构变化");
                  const prior = portraitResponse;
                  if (portraitChat && (!WorkloomLLMEngine.supportsStructuredReviewProof(portraitChat)
                    || (prior && !(prior.success ? nativeChatJsonObjectRouteCurrent : nativeChatJsonSyntaxRouteCurrent)(portraitChat, prior)))) {
                    throw unverified("模型路由或原生校正证据已失效");
                  }
                  const full = prompt + (name === "reference" && cuts ? cuts.reference : "")
                    + portraitDiscoveryOutput(name, fields, attemptFeedback);
                  const result = await Reflect.apply(reason, model, [full, nativeSchema, options]) as LLMReasonResult;
                  requireActiveScope();
                  // The vendor returns result.data even for a failed envelope.
                  // Check completion before letting it unwrap the response.
                  if (portraitChat) {
                    if (!nativeReasonCompleted(result)) throw unverified("未收到可验证的模型响应");
                    if (result.success ? !nativeChatJsonObjectRouteCurrent(portraitChat, result)
                      || (prior && !(prior.success ? nativeChatJsonObjectCorrected : nativeChatJsonSyntaxCorrected)(prior, result))
                      : !nativeChatJsonSyntaxRouteCurrent(portraitChat, result)) {
                      throw unverified("原生需求响应缺少完整唯一的同路由 JSON 证据");
                    }
                    portraitResponse = result;
                  } else if (result?.success !== true) throw unverified("未收到可验证的模型响应");
                  return result;
                } },
              });
            }
            if (riskSchema) {
              const timeout = this.timeoutMs;
              if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0) {
                requirementAuthorityFailure("REQUIREMENT_VENDOR_UNAVAILABLE", "RiskAssessor 原始调用窗口不可核验");
              }
              riskDeadline = Date.now() + timeout;
              const model = requirementRecord(this.llmEngine, "RiskAssessor 已守护模型");
              const reason = model.reasonStructured;
              if (typeof reason !== "function") requirementAuthorityFailure("REQUIREMENT_VENDOR_UNAVAILABLE", "RiskAssessor 缺少原生 reasonStructured");
              const schemaSha256 = createHash("sha256").update(JSON.stringify(riskSchema)).digest("hex");
              runView.llmEngine = Object.create(model, {
                reasonStructured: { value: async (prompt: unknown, nativeSchema: unknown, options: unknown) => {
                  requireActiveScope();
                  const slot = activeRiskSlot;
                  if (!slot || currentRisk || Date.now() >= riskDeadline! || nativeSchema !== riskSchema
                    || (slot.previous && !nativeRiskResponseRouteCurrent(slot.previous))) {
                    throw unverified("原生风险响应调用作用域、窗口或同路由校正证据失效");
                  }
                  if (typeof prompt !== "string") throw unverified("原生风险输入不是文本");
                  // The vendor appends the story after _buildPrompt. Close the data
                  // block here and append only sanitized validation facts on retry.
                  const completePrompt = portrait
                    ? prompt + portraitDiscoveryOutput("risk", Object.keys(requirementRecord(riskSchema.properties, "风险字段")), attemptFeedback)
                    : prompt;
                  const result = await Reflect.apply(reason, model, [completePrompt, nativeSchema, {
                    ...requirementRecord(options, "RiskAssessor 原生选项"), responsesJsonSchema: riskResponsesJsonSchema,
                  }]) as LLMReasonResult;
                  requireActiveScope();
                  const source = nativeRiskResponseSource(result);
                  if (activeRiskSlot !== slot || Date.now() >= riskDeadline! || !nativeReasonCompleted(result)
                    || !source || source.schemaSha256 !== schemaSha256 || !nativeRiskResponseRouteCurrent(result)
                    || (slot.previous && !sameNativeRiskResponseRoute(slot.previous, result))) {
                    throw unverified("未收到当前同路由的完整原生风险响应");
                  }
                  currentRisk = result;
                  const parsed = parseStrictSceneJsonObject(source.rawText);
                  if (!parsed && (result.success === true || nativeReasonFailure(result) === "json-syntax")) {
                    pendingFeedback = discoveryJsonCorrection;
                    throw unverified("模型正文不是键名唯一的有效 JSON 对象");
                  }
                  if (!parsed || result.success !== true) throw unverified("未收到完整原生风险 JSON 对象");
                  currentRiskData = { body: parsed, sha256: requirementHash(parsed) };
                  return { ...result, data: parsed };
                } },
              });
            }
            runView._callLLM = async function (this: RequirementRecord, ...args: unknown[]) {
              requireActiveScope();
              // Native retries may continue looping. Only a completed invalid
              // response can admit one distinct, fully validated correction.
              if ((started && (!pendingFeedback || correctionUsed))
                || (riskSchema && (Date.now() >= riskDeadline! || (started && !nativeRiskResponseRouteCurrent(currentRisk))))) {
                throw currentFailure?.error ?? unverified("未收到可验证的模型响应");
              }
              if (riskSchema) {
                activeRiskSlot = { previous: currentRisk };
                currentRisk = undefined;
                currentRiskData = undefined;
              }
              correctionUsed = started;
              started = true;
              attemptFeedback = pendingFeedback;
              pendingFeedback = "";
              currentFailure = undefined;
              try {
                const response = await Reflect.apply(call, this, args);
                requireActiveScope();
                const failure = nativeReasonFailure(response);
                if (failure === "json-syntax") {
                  pendingFeedback = discoveryJsonCorrection;
                  throw unverified("模型正文不是有效 JSON");
                }
                if (failure === "unavailable") throw unverified("未收到可验证的模型响应");
                return response;
              } catch (error) { currentFailure = { error }; throw error; }
              finally {
                attemptFeedback = "";
                activeRiskSlot = undefined;
              }
            };
            runView._buildPrompt = function (this: RequirementRecord, input: unknown) {
              requireActiveScope();
              const original = Reflect.apply(build, this, [input]);
              if (typeof original !== "string") requirementAuthorityFailure("REQUIREMENT_VENDOR_UNAVAILABLE", `${label} 原始 prompt 不是文本`);
              let prompt = original;
              if ((frozenSilent || portrait) && name === "audience") {
                prompt = guard(scope, () => boundedAudiencePrompt(original, !!portrait));
              }
              if ((segments || portrait || controls) && name === "risk") {
                const boundary = original.lastIndexOf("\n\n【评估心法】");
                const format = original.lastIndexOf("\n\n请输出 JSON 格式：");
                if (boundary < 0 || format <= boundary) {
                  requirementAuthorityFailure("REQUIREMENT_VENDOR_UNAVAILABLE", "RiskAssessor 原始创作指令边界发生变化");
                }
                // Keep native input fields and output format. Replace generic
                // examples that explicitly prescribe extra cuts or audiences.
                if (portrait) {
                  if (!sceneDraft) requirementAuthorityFailure("REQUIREMENT_DISCOVERY_CHANGED", "叙事风险评估缺少本轮已校验场景");
                  prompt = original.slice(0, boundary)
                    + "\n\n【本次评估】依据本次场景逐项核对人物、说话人、道具、动作、声源、时空与事件次数。"
                    + "businessConstraints 只写真实约束。缓解建议须指明作用的原场景，保留其时长、动作起止和结果，"
                    + "不另拆段、补拍、改变事件或引入额外角色。无法消除的冲突如实列为风险，交独立 G3 审核。"
                    + "\n本次 SceneArchitect 已通过结构校验的场景草案，仍待 G3 审核。摘要 " + sceneDraft.hash + "\n" + sceneDraft.body
                    + (sceneDraft.recovery ? "\n语法校正证据 " + JSON.stringify(sceneDraft.recovery) : "");
                } else if (controls) {
                  prompt = original.slice(0, boundary)
                    + "\n\n【本次评估】逐镜指出风险和可执行的缓解建议，按本次精控镜号定位。"
                    + "不拆镜、不合镜、不增删动作或改变切点。只列真实约束，无法解决的冲突留给审核。\n"
                    + JSON.stringify(controls.map(({ shotId, duration, cast, scene, action }) => ({ shotId, duration, cast, scene, action })))
                    + original.slice(format);
                } else prompt = original.slice(0, boundary)
                  + "\n\n【本次评估】逐段指出最可能影响交付的具体风险、影响与严重级别。"
                  + "businessConstraints 使用本次 Brief 的真实约束，mitigationSuggestions 只写符合精确分段合同且可执行的措施。"
                  + "无法消除的关键风险留在风险字段供独立 G3 裁决。"
                  + (frozenSilent ? frozenSilentRiskBoundary : "")
                  + original.slice(format);
              }
              if (techniqueReference) {
                const boundary = original.lastIndexOf("\n\n【推荐心法】");
                if (boundary === -1 || !original.startsWith("你是一位泡在片库里的剪辑指导。")) {
                  requirementAuthorityFailure("REQUIREMENT_VENDOR_UNAVAILABLE", "ReferenceCurator 原始创作指令边界发生变化");
                }
                // Keep the native video fields and remove the incompatible named-case brief and examples.
                const fields = original.indexOf("\n\n视频类型: ");
                if (fields < 0 || fields >= boundary) requirementAuthorityFailure("REQUIREMENT_VENDOR_UNAVAILABLE", "ReferenceCurator 原始主题字段边界发生变化");
                prompt = "你是一位泡在片库里的剪辑指导。只提出适合本片的具体摄影、剪辑和声音手法。"
                  + original.slice(fields, boundary)
                  + (portrait ? "\n\n本次 G2 只提炼适用的视听手法，保持原叙事和声音要求。" : "\n\n客户只允许无品牌的视听手法。")
                  + "filmReferences 和 adReferences 均必须是空数组。"
                  + "styleReferences 写 2–4 条可执行的具体手法，覆盖本片所需的摄影、剪辑与声音，不写导演、影片、作品、品牌或其他商业标识。"
                  + "只输出符合实际 schema 的完整 JSON 对象。";
              }
              if (segments && name !== "audience") {
                if (!sceneDraft) requirementAuthorityFailure("REQUIREMENT_DISCOVERY_CHANGED", "后续原生角色缺少本次已校验场景原件");
                prompt += frozenSceneAnnex(segments, sceneDraft);
              }
              if (riskSchema) {
                if (riskBasePrompt !== undefined && riskBasePrompt !== prompt) {
                  requirementAuthorityFailure("REQUIREMENT_DISCOVERY_CHANGED", "原生风险校正的原始提示与场景附件发生变化");
                }
                riskBasePrompt = prompt;
              }
              return prompt + (portrait ?? attemptFeedback);
            };
            runView._validateAndFill = function (this: RequirementRecord, response: unknown, responseSchema: unknown) {
              requireActiveScope();
              if (riskSchema && (Date.now() >= riskDeadline! || responseSchema !== riskSchema
                || !nativeRiskResponseRouteCurrent(currentRisk) || !currentRiskData || response !== currentRiskData.body
                || requirementHash(response) !== currentRiskData.sha256)) {
                currentFailure = { error: unverified("原生风险响应验证作用域、窗口或路由失效") };
                throw currentFailure.error;
              }
              if (portraitChat && (!portraitResponse || portraitResponse.data !== response || responseSchema !== effectiveSchema
                || !nativeChatJsonObjectRouteCurrent(portraitChat, portraitResponse))) {
                currentFailure = { error: unverified("原生需求响应在校验前发生变化") };
                throw currentFailure.error;
              }
              const unwrapped = portraitChat && name === "risk" ? unwrapPortraitRiskText(requirementRecord(response, label)) : undefined;
              const candidate = name === "risk" && !riskSchema && !portrait ? projectDeclaredFields(response, responseSchema) : unwrapped?.data ?? response;
              try {
                validateRequirementSchema(candidate, responseSchema, `${label} response`);
                if (portrait && containsPortraitExample(candidate)) {
                  pendingFeedback = "\n上次响应仍有格式示例文字。按本次原文完整重写。";
                  throw unverified("响应仍有格式示例文字");
                }
                if (techniqueReference) validateTechniqueReferences(candidate);
                if (unwrapped) riskTextReceipt = unwrapped.receipt;
              }
              catch (error) {
                currentFailure = { error };
                pendingFeedback ||= structuredRiskFeedback(error) || structuredDiscoveryFeedback(error);
                throw error;
              }
              return structuredClone(candidate);
            };
            runView._fallback = function () {
              requireActiveScope();
              finalFailure = currentFailure ?? { error: unverified("未提供完整真实响应，拒绝规则洞察回填") };
              throw finalFailure.error;
            };
            return Reflect.apply(run, runView, [value, effectiveSchema]);
          };
          agentView._fallback = function () {
            requireActiveScope();
            // Native discover invokes fallback again after the runView failure.
            throw (finalFailure ?? { error: unverified("未提供完整真实响应，拒绝规则洞察回填") }).error;
          };
          guardedAgents[name] = agentView;
        }
      }
      const scene = requirementRecord(guardedAgents.scene, "SceneArchitect");
      const build = method(scene, "_buildPrompt"), run = method(scene, "run");
      const callScene = method(scene, "_callLLM");
      method(scene, "_validateAndFill");
      // Each run gets its own engine/agent view. No global or shared agent carries project metadata.
      const sceneView = Object.create(scene) as RequirementRecord;
      let finalSceneFailure: RequirementContractError | undefined;
      const unverifiedScene = () => new RequirementContractError("REQUIREMENT_SCENE_UNVERIFIED", "SceneArchitect 未提供完整真实结构，拒绝规则道具或动作回填");
      sceneView.run = async function (this: RequirementRecord, value: unknown, schema: unknown) {
        requireActiveScope();
        finalSceneFailure = undefined;
        const effectiveSchema = structuredSceneSchema(schema, segments);
        if (controls) {
          try { constrainSceneControls(effectiveSchema, controls, Number(requirementRecord(value, "本次场景输入").duration_sec)); }
          catch (error) {
            // The native outer catch invokes _fallback even before dispatch.
            if (error instanceof RequirementContractError) finalSceneFailure = error;
            throw error;
          }
        }
        const runView = Object.create(this) as RequirementRecord;
        // The pinned agent defaults to two tries. Only this private view gets
        // a third loop slot; _callLLM admits it solely with both native proofs.
        if (segments && scope.sceneResponsesSchema) runView.maxRetries = 2;
        let pendingFeedback = "", attemptFeedback = "";
        let currentSceneFailure: RequirementContractError | undefined;
        let jsonCorrectionScheduled = false;
        let jsonCorrectionExhausted = false;
        let started = false, correctionUsed = false;
        let sceneCalls = 0, formatReissueScheduled = false;
        let activeSlot: { formatReissue: boolean } | undefined;
        let currentNativeSyntax: LLMReasonResult | undefined;
        let firstNativeSyntax: LLMReasonResult | undefined;
        let secondNativeSyntax: LLMReasonResult | undefined;
        let completedSyntaxFailure = false;
        let nativeSceneBody: string | undefined;
        let syntaxRecovery: Readonly<SceneSyntaxRecovery> | undefined;
        const portraitChat = portrait && this.llmEngine instanceof WorkloomLLMEngine ? this.llmEngine : undefined;
        let priorChatSyntax: LLMReasonResult | undefined;
        if (segments || portrait) {
          const model = requirementRecord(this.llmEngine, "SceneArchitect 已守护模型");
          const reason = model.reason;
          const schemaSha256 = createHash("sha256").update(JSON.stringify(effectiveSchema)).digest("hex");
          if (typeof reason !== "function") requirementAuthorityFailure("REQUIREMENT_VENDOR_UNAVAILABLE", "SceneArchitect 缺少原生 reason");
          runView.llmEngine = Object.create(model, {
            reason: { value: async (...args: unknown[]) => {
              const slot = activeSlot;
              if (!slot) throw unverifiedScene();
              if (portrait) {
                if (typeof args[0] !== "string") throw unverifiedScene();
                args[0] += (cuts?.scene ?? "") + portraitSceneOutput(String(cast.characters[0]!.id), attemptFeedback, !!controls)
                  + strictSceneJsonPresentation;
              }
              if (portraitChat) {
                // The native structured Chat adapter binds the measured completion
                // to the current engine, schema and usage. No Responses route switch.
                const options = requirementRecord(args[1], "SceneArchitect 原生选项");
                if (typeof args[0] !== "string" || options.forceJson !== true || options.responsesJsonSchema !== undefined
                  || !WorkloomLLMEngine.supportsStructuredReviewProof(portraitChat)
                  || (priorChatSyntax && !nativeChatJsonSyntaxRouteCurrent(portraitChat, priorChatSyntax))) {
                  throw unverifiedScene();
                }
                const result = await portraitChat.reasonStructured(args[0], effectiveSchema, options);
                requireActiveScope();
                if (activeSlot !== slot || !nativeReasonCompleted(result)) throw unverifiedScene();
                if (result.success) {
                  if (!nativeChatJsonObjectRouteCurrent(portraitChat, result)
                    || (priorChatSyntax && !nativeChatJsonSyntaxCorrected(priorChatSyntax, result))) throw unverifiedScene();
                  return result;
                }
                if (!nativeChatJsonSyntaxRouteCurrent(portraitChat, result) || typeof result.content !== "string") {
                  throw unverifiedScene();
                }
                // One unambiguous separator only. Never replace quotes, alter a
                // value, salvage a substring or fabricate a model success receipt.
                const fixed = Buffer.byteLength(result.content) <= 1_048_576
                  ? recoverSceneJsonMissingComma(result.content) : undefined;
                if (!fixed) {
                  completedSyntaxFailure = true;
                  priorChatSyntax = result;
                  throw unverifiedScene();
                }
                syntaxRecovery = Object.freeze({
                  schemaVersion: "workloom.scene-chat-single-comma/v1", source: "adapter-content", schemaSha256,
                  originalSha256: fixed.originalSha256, repairedSha256: fixed.repairedSha256,
                  insertionByteOffset: fixed.insertionByteOffset,
                });
                // The native parser and unchanged scene/performer/timing checks
                // below must still accept the complete object before risk or G3.
                return { success: true, content: fixed.content, data: fixed.data, usage: result.usage };
              }
              const dispatchArgs = scope.sceneResponsesSchema
                ? [args[0], { ...requirementRecord(args[1], "SceneArchitect 原生选项"),
                  responsesJsonSchema: { name: "workloom_scene_architect", schema: structuredClone(effectiveSchema) } }, ...args.slice(2)]
                : args;
              const result = await Reflect.apply(reason, model, dispatchArgs) as LLMReasonResult;
              if (activeSlot !== slot) throw unverifiedScene();
              requireActiveScope();
              const source = scope.sceneResponsesSchema ? nativeSceneResponseSource(result) : undefined;
              const exactSource = source && source.schemaSha256 === schemaSha256 && source.rawText.trim() === result.content
                ? source : undefined;
              if (slot.formatReissue) {
                const before = [firstNativeSyntax, secondNativeSyntax];
                if (result.success !== true || !nativeReasonCompleted(result) || !exactSource
                  || !before.every(item => item && sameNativeSceneResponseRoute(item, result))) {
                  throw new RequirementContractError("REQUIREMENT_SCENE_UNVERIFIED", "SceneArchitect 末次格式重生成未取得同一路径的完整新 JSON");
                }
                const data = parseStrictSceneJsonObject(exactSource.rawText);
                if (!data) {
                  throw new RequirementContractError("REQUIREMENT_SCENE_UNVERIFIED", "SceneArchitect 末次格式重生成正文不是键名唯一的完整 JSON 对象");
                }
                syntaxRecovery = Object.freeze({
                  schemaVersion: "workloom.scene-json-format-reissue/v1",
                  requestSha256: exactSource.requestSha256, responseSha256: exactSource.responseSha256, schemaSha256,
                  acceptedRawSha256: createHash("sha256").update(exactSource.rawText, "utf8").digest("hex"),
                  previousSyntaxFailures: Object.freeze(before.map(item => {
                    const prior = nativeSceneResponseSource(item)!;
                    return Object.freeze({ requestSha256: prior.requestSha256, responseSha256: prior.responseSha256,
                      rawSha256: createHash("sha256").update(prior.rawText, "utf8").digest("hex") });
                  })),
                });
                return { ...result, content: exactSource.rawText, data };
              }
              completedSyntaxFailure = nativeReasonFailure(result) === "json-syntax" && nativeReasonCompleted(result);
              if (segments && completedSyntaxFailure && exactSource) {
                if (nativeSceneResponseRouteCurrent(result)) currentNativeSyntax = result;
                const repaired = recoverSceneJsonMissingSeparators(exactSource.rawText);
                if (repaired) {
                  try {
                    validateRequirementSchema(repaired.data, effectiveSchema);
                    requirementScenes(repaired.data, cast, requirementRecord(input, "SceneArchitect 上游输入").duration_sec, scope.metadata.brief ?? {});
                    validateFrozenSceneTiming(repaired.data, segments);
                  } catch (error) {
                    if (error instanceof RequirementContractError) return result;
                    throw error;
                  }
                  const wire = {
                    requestSha256: exactSource.requestSha256, responseSha256: exactSource.responseSha256,
                    schemaSha256,
                    originalSha256: repaired.originalSha256, repairedSha256: repaired.repairedSha256,
                  };
                  syntaxRecovery = repaired.insertionByteOffsets.length === 1 ? Object.freeze({
                    ...wire, schemaVersion: "workloom.scene-json-single-comma/v1", insertionByteOffset: repaired.insertionByteOffsets[0]!,
                  }) : Object.freeze({
                    ...wire, schemaVersion: "workloom.scene-json-bounded-commas/v2", insertionByteOffsets: repaired.insertionByteOffsets,
                  });
                  // Only this native agent view receives the locally verified JSON.
                  // The original adapter result remains a measured syntax failure.
                  completedSyntaxFailure = false;
                  return { success: true, content: repaired.content, data: repaired.data, usage: result.usage };
                }
              }
              return result;
            } },
            // The pinned vendor parses the returned text with JSON.parse. Its
            // legacy candidate extractor may salvage partial data or clip a
            // valid full-window response. Send only the whole body to that parser.
            _extractJsonObject: { value: (value: unknown) => {
              if (typeof value !== "string" || !value.trim()) return null;
              if (portrait && !parseStrictSceneJsonObject(value)) throw unverifiedScene();
              nativeSceneBody = value;
              return value.trim();
            } },
          });
        }
        runView._callLLM = async function (this: RequirementRecord, ...args: unknown[]) {
          requireActiveScope();
          if (jsonCorrectionExhausted && !formatReissueScheduled) throw currentSceneFailure;
          const slot = { formatReissue: formatReissueScheduled };
          if (segments || portrait) {
            if (started && (!pendingFeedback || (correctionUsed && !slot.formatReissue))) throw currentSceneFailure ?? unverifiedScene();
            if (slot.formatReissue && (sceneCalls !== 2 || !firstNativeSyntax || !secondNativeSyntax
              || !sameNativeSceneResponseRoute(firstNativeSyntax, secondNativeSyntax))) throw currentSceneFailure ?? unverifiedScene();
            correctionUsed = started;
            started = true;
            sceneCalls += 1;
          }
          formatReissueScheduled = false;
          activeSlot = slot;
          // Feedback belongs to the previous completed validation. The current
          // failure must be cleared independently before transport/JSON parsing.
          attemptFeedback = pendingFeedback;
          pendingFeedback = "";
          currentSceneFailure = undefined;
          completedSyntaxFailure = false;
          currentNativeSyntax = undefined;
          nativeSceneBody = undefined;
          syntaxRecovery = undefined;
          try { return await Reflect.apply(callScene, this, args); }
          catch (error) {
            // The adapter strictly parses returned content; the pinned vendor
            // promotes its parse result to Error.message or parses content itself.
            // Never put response bytes or transport errors into a new prompt.
            const correctable = segments || portrait ? completedSyntaxFailure
              : error instanceof SyntaxError || (error instanceof Error && error.message.startsWith("JSON 解析失败: "));
            if (correctable) {
              currentSceneFailure = new RequirementContractError("REQUIREMENT_SCENE_UNVERIFIED", "SceneArchitect 模型正文不是有效 JSON");
              jsonCorrectionExhausted = jsonCorrectionScheduled;
              if (!jsonCorrectionScheduled) {
                jsonCorrectionScheduled = true;
                pendingFeedback = sceneJsonCorrection;
                if (sceneCalls === 1) firstNativeSyntax = currentNativeSyntax;
              } else if (sceneCalls === 2 && firstNativeSyntax && currentNativeSyntax
                && sameNativeSceneResponseRoute(firstNativeSyntax, currentNativeSyntax)) {
                secondNativeSyntax = currentNativeSyntax;
                formatReissueScheduled = true;
                pendingFeedback = sceneFinalFormatReissue;
              }
              // V8 may include an excerpt of a malformed private response in
              // its error message. The vendor logs what we throw here.
              if (segments || portrait) throw currentSceneFailure;
            }
            if (slot.formatReissue && error instanceof RequirementContractError) currentSceneFailure = error;
            throw error;
          }
          finally {
            attemptFeedback = "";
            if (activeSlot === slot) activeSlot = undefined;
          }
        };
        runView._buildPrompt = function (this: RequirementRecord, input: unknown) {
          requireActiveScope();
          const original = Reflect.apply(build, this, [input]);
          const intentContract = deriveProductionIntentContract({
            rawIntent: scope.metadata.customerOriginalIntent,
            brief: scope.metadata.brief,
            creativeContext: input,
          });
          const prompt = structuredScenePrompt(original, input, effectiveSchema, segments, intentContract);
          let instructions = structuredSceneInstructions(cast, audience(scope), segments);
          if (controls) {
            const choice = /^自行决定开场、零个或多个主体节点和结尾；[^\n]*\n/gmu;
            if ([...instructions.matchAll(choice)].length !== 1) {
              throw new RequirementContractError("REQUIREMENT_VENDOR_UNAVAILABLE", "精控场景数量指令边界发生变化");
            }
            instructions = instructions.replace(choice, () => sceneControlInstructions(cuts?.scenes ?? controls));
          }
          return (portrait || controls ? narrativeScenePrompt(prompt, original, !!controls) + (portrait ?? "") : prompt)
            + instructions
            + (segments && scope.sceneResponsesSchema ? strictSceneJsonPresentation : "") + (portrait ? "" : attemptFeedback);
        };
        runView._validateAndFill = function (this: RequirementRecord, response: unknown, responseSchema: unknown) {
          requireActiveScope();
          // Validate the real response before vendor fallback can invent fields.
          const upstream = requirementRecord(input, "SceneArchitect 上游输入");
          try {
            validateRequirementSchema(response, responseSchema);
            if (portrait && containsPortraitExample(response)) {
              pendingFeedback = "\n上次响应仍有格式示例文字。按本次原文完整重写场景。";
              currentSceneFailure = new RequirementContractError("REQUIREMENT_SCENE_UNVERIFIED", "SceneArchitect 仍有格式示例文字");
              throw currentSceneFailure;
            }
            const scenes = requirementScenes(response, cast, upstream.duration_sec, scope.metadata.brief ?? {});
            if (controls) {
              try { verifySceneControls(controls, scenes, response); }
              catch (error) {
                if (!(error instanceof RequirementContractError)) throw error;
                pendingFeedback = "\n上次场景与精控方案不一致。按本次逐镜数据完整重写，核对主体节点索引、时长和出镜要求。";
                currentSceneFailure = error;
                throw error;
              }
            }
            if (segments || portrait) {
              if (segments) validateFrozenSceneTiming(response, segments);
              if (!nativeSceneBody || sceneDraft) {
                throw new RequirementContractError("REQUIREMENT_DISCOVERY_CHANGED", "本次严格校验场景缺少唯一原始正文");
              }
              if (syntaxRecovery && createHash("sha256").update(nativeSceneBody).digest("hex") !== (
                syntaxRecovery.schemaVersion === "workloom.scene-json-format-reissue/v1"
                  ? syntaxRecovery.acceptedRawSha256 : syntaxRecovery.repairedSha256)) {
                throw new RequirementContractError("REQUIREMENT_DISCOVERY_CHANGED", "已绑定正文在原生解析过程中发生变化");
              }
              const hash = requirementHash(response);
              sceneDraft = Object.freeze({ body: nativeSceneBody, hash, ...(syntaxRecovery ? { recovery: syntaxRecovery } : {}) });
            }
          } catch (error) {
            const feedback = structuredSceneFeedback(error, segments);
            if (feedback && error instanceof RequirementContractError) {
              currentSceneFailure = error;
              pendingFeedback = feedback;
            }
            throw error;
          }
          pendingFeedback = "";
          currentSceneFailure = undefined;
          // The native defaults bridge eagerly evaluates _fallback, even for a
          // complete object. Strict responses never enter that invented path.
          return structuredClone(response);
        };
        runView._fallback = function () {
          requireActiveScope();
          finalSceneFailure = currentSceneFailure ?? unverifiedScene();
          throw finalSceneFailure;
        };
        try { return await Reflect.apply(run, runView, [value, effectiveSchema]); }
        finally {
          pendingFeedback = "";
          attemptFeedback = "";
          currentSceneFailure = undefined;
          activeSlot = undefined;
          firstNativeSyntax = undefined;
          secondNativeSyntax = undefined;
        }
      };
      sceneView._fallback = function () {
        requireActiveScope();
        // The native discover catch calls this again after the runView fallback.
        throw finalSceneFailure ?? unverifiedScene();
      };
      const engineView = Object.create(this) as RequirementRecord;
      engineView.agents = { ...guardedAgents, scene: sceneView };
      const result = await awaited(scope, () => Reflect.apply(discover, engineView, [input]));
      if (currentScope() !== scope) throw new RequirementContractError("REQUIREMENT_SCOPE_CLOSED", "需求洞察结束时运行作用域已经关闭");
      const record = requirementRecord(result, "实际需求洞察结果");
      if (portrait || controls) requireActiveScope();
      const scenes = requirementScenes(record.sceneStructure, cast, requirementRecord(input, "上游输入").duration_sec, scope.metadata.brief ?? {});
      if (controls) verifySceneControls(controls, scenes, record.sceneStructure);
      if (segments || portrait) {
        if (segments) validateFrozenSceneTiming(record.sceneStructure, segments);
        if (sceneDraft?.hash !== requirementHash(record.sceneStructure)) {
          throw new RequirementContractError("REQUIREMENT_DISCOVERY_CHANGED", "需求洞察结果不再匹配本次原始场景草案");
        }
      }
      const bound = { ...record, audienceAuthority: audience(scope) ?? null, audienceProfileStatus: "model-hypothesis" };
      if (riskTextReceipt) {
        if (riskTextReceipt.riskHash !== requirementHash(record.riskAssessment)) {
          throw new RequirementContractError("REQUIREMENT_DISCOVERY_CHANGED", "风险响应与文本结构转换记录不符");
        }
        scope.portraitRiskText = { discovery: bound, receipt: riskTextReceipt };
      }
      if (sceneDraft?.recovery) {
        if (scope.sceneSyntaxRecovery) requirementAuthorityFailure("REQUIREMENT_DISCOVERY_CHANGED", "同一运行不能替换已绑定的原生场景校正证据");
        scope.sceneSyntaxRecovery = Object.freeze({ discovery: bound,
          receipt: Object.freeze({ ...sceneDraft.recovery, sceneHash: sceneDraft.hash }) });
      }
      return bound;
    });
  };
  const noFastFallback: Method = function (...args) {
    const scope = receiverScope(this);
    if (!scope) return Reflect.apply(fast, this, args);
    return guard(scope, () => { throw new RequirementContractError("REQUIREMENT_DISCOVERY_UNVERIFIED", "本次需求洞察失败，不能用规则兜底冒充完整合同"); });
  };
  const renderedDiscovery: Method = function (...args) {
    const scope = receiverScope(this);
    const original = Reflect.apply(markdown, this, args);
    if (!scope) return original;
    if (typeof original !== "string" || original.split("### 2.1 目标受众画像").length !== 2
      || original.split("**主要受众**").length !== 2) {
      throw new RequirementContractError("REQUIREMENT_VENDOR_UNAVAILABLE", "需求洞察的受众渲染口径发生变化");
    }
    const ownerAudience = audience(scope);
    return original.replace("### 2.1 目标受众画像", "### 2.1 模型受众细分假设（待审核）")
      .replace("**主要受众**", `**客户 Brief 权威受众原文**\n${typeof ownerAudience === "string" && ownerAudience.trim() ? ownerAudience : "客户未显式指定"}\n\n**模型细分推测（不覆盖客户口径，不是已核实人群事实）**`);
  };
  const patches: Array<[RequirementRecord, string, Method]> = [
    [vendorPrototype, "_convertDiscoveryToRequirementList", converted], [vendorPrototype, "_renderRequirementContract", rendered],
    [discoveryPrototype, "discover", discovered], [discoveryPrototype, "_fastMode", noFastFallback],
    [discoveryPrototype, "generateMarkdown", renderedDiscovery]
  ];
  if (themePrototype) patches.push([vendorPrototype, "_buildThemeInput", qualifiedInput], [themePrototype, "generate", themed]);
  for (const [owner, key, patched] of patches) {
    const original = Object.getOwnPropertyDescriptor(owner, key);
    if (!original || typeof original.value !== "function" || original.writable !== true || original.configurable !== true) {
      throw new RequirementContractError("REQUIREMENT_VENDOR_UNAVAILABLE", `${key} 不是可恢复的原始自有方法`);
    }
    changes.push({ owner, key, original, patched });
  }
  const installed: Change[] = [];
  try {
    for (const change of changes) {
      Object.defineProperty(change.owner, change.key, { ...change.original, value: change.patched });
      installed.push(change);
    }
  } catch (error) {
    for (const change of installed.reverse()) Object.defineProperty(change.owner, change.key, change.original);
    throw error;
  }
  nativeIdentities.set(vendorPrototype, changes.map(({ owner, key, original }) => ({ owner, key, original })));
  active.set(vendorPrototype, { changes });
  let disposed = false;
  return () => {
    if (disposed) return;
    assertRequirementContractBridge(vendorPrototype);
    for (const change of [...changes].reverse()) Object.defineProperty(change.owner, change.key, change.original);
    active.delete(vendorPrototype);
    disposed = true;
  };
}

/** Called only after the pinned entry has been installed in the shared CJS cache. */
export function installVendorRequirementContractBridge(
  constructor: { prototype: object }, entryPath: string
): () => void {
  const lease = acquireVendorRequirementEntry(entryPath);
  try {
    if (lease.exports.HyperrealitySystem !== (constructor as unknown)) {
      throw new RequirementContractError("REQUIREMENT_BRIDGE_CHANGED", "需求合同桥与受控入口的 constructor 不一致");
    }
    const require = createRequire(lease.identity.entryPath);
    const mod = require(path.join(path.dirname(lease.identity.entryPath), "engines/requirement-discovery-engine.js")) as {
      RequirementDiscoveryEngine?: { prototype?: RequirementRecord };
    };
    if (!mod.RequirementDiscoveryEngine?.prototype) {
      throw new RequirementContractError("REQUIREMENT_VENDOR_UNAVAILABLE", "缺少实际需求洞察引擎");
    }
    const theme = require(path.join(path.dirname(lease.identity.entryPath), "skills/creative-theme-generator")) as {
      CreativeThemeGenerator?: { prototype?: RequirementRecord };
    };
    if (!theme.CreativeThemeGenerator?.prototype) throw new RequirementContractError("REQUIREMENT_VENDOR_UNAVAILABLE", "缺少实际主题生成器");
    return installRequirementContractBridge(requirementRecord(constructor.prototype, "受控 vendor prototype"), mod.RequirementDiscoveryEngine.prototype,
      theme.CreativeThemeGenerator.prototype);
  } finally {
    lease.release();
  }
}
