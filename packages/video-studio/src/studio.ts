/**
 * studio.ts —— 视频工作室核心桥：HyperrealitySystem（vendor）→ 视频经理运行时
 *
 * 职责：
 *  1. 装配 vendor 的 HyperrealitySystem（注入 WorkloomLLMEngine，禁止静默降级）
 *  2. 把 7 个确认门挂到宿主审批回调（宿主负责创建 IM 审批卡并等待裁决）
 *  3. 把流水线生命周期事件吐给宿主事件汇（宿主负责落 biz_events 五元事件）
 *  4. 产物（PRD/镜头提示词包/定妆照清单）以结构化结果返回，宿主入 asset-cms
 *
 * 本包不直接依赖 @workloom/* ——通过回调接口解耦，由 apps/server 完成接线。
 */

import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { runWithConfirmationHandler, type ConfirmationHandler } from "./confirmation.js";
import { resolveGate, type GateVerdict } from "./gates.js";
import { WorkloomLLMEngine } from "./llm-adapter.js";
import { createPortraitRuntime, type PortraitIndex, type PortraitInputReceipt, type PortraitRuntimeOptions } from "./portrait-runtime.js";
import { installPortraitArchivePlanBridge, withPortraitArchivePlan } from "./portrait-archive-plan.js";
import { acquireVendorRequirementEntry } from "./vendor-requirement-entry.js";
import {
  assertRequirementContractBridge,
  currentRequirementMetadata,
  installVendorRequirementContractBridge,
  withRequirementContractScope,
} from "./requirement-contract-bridge.js";
import { normalizePrdProductionProfile, preparePrdAuthority, type PrdAuthority, type PrdMarketingAuthority } from "./prd-authority.js";
import { assertPrdAuthorityBridge, bindApprovedPrdPortraitSelection, installVendorPrdAuthorityBridge, installVendorPrdProductionBridge, withPrdAuthorityScope } from "./prd-authority-bridge.js";
import { preparePrdPortraitReferenceSelection, preparePrdPortraitSources } from "./prd-portrait-source.js";
import { captureRequirementTheme, requirementThemeApprovalPayload, requirementThemeUsageBoundary, type RequirementApprovedTheme } from "./requirement-authority.js";
import { frozenSegmentContract, requirementHash } from "./requirement-contract.js";
import { assertFrozenProductionTiming } from "./frozen-production-duration.js";
import { approvedStorySilence, assertSpeechPackage, resolveSpeechDirection } from "./speech-direction.js";
import { assertNoSpokenPromptPackage } from "./frozen-speech-policy.js";
import { castEnhancementOptions } from "./no-cast-projection.js";
import { assertNarrativeTitleFree, bindNarrativeOpening, narrativePackageCheck } from "./narrative-opening.js";
import { writeTimedPrompts } from "./happywan-timed-writing.js";
import { reviseNarrativeDraft, type CutDirection, type NarrativeDraft } from "./narrative-draft-revision.js";
import { assertNarrativeRhythm, nativePackageCheck, NarrativeTiming } from "./narrative-timing.js";
import { NarrativePortraitTiming } from "./narrative-portrait.js";
import { narrativeProductionView, normalizeNarrativePrdContract } from "./narrative-prd-contract.js";
import { creativeThemeInputView, normalizeCreativeThemeContract, portraitNarrative } from "./creative-theme-contract.js";
import {
  buildMarketingPreproductionReport,
  isAbstractMarketingIntent,
  marketingVisibleTextFromG1,
  normalizeMarketingPromptList,
  normalizeMarketingPromptResult,
  normalizeMarketingPromptText,
} from "./marketing-prompt-contract.js";
import { configureRequirementRetryPolicy } from "./requirement-retry-policy.js";
import { prepareMarketingG3Resume, type MarketingResume } from "./marketing-g3-resume.js";
import { narrativeGateReplayAccepted, type NarrativeGateResume } from "./narrative-gate-resume.js";
import { alignMarketingNarration } from "./marketing-narration-tail.js";
import { installMarketingResumeArchive } from "./marketing-resume-archive.js";
import { withMarketingFusionCheckpoint } from "./marketing-fusion-checkpoint.js";
import {
  applyDurationPolicyToManager,
  installVendorAudioDisciplineBridge,
  installVendorConfigIsolatorBridge,
  installVendorContractBridge,
  installVendorDurationPolicyBridge,
  installVendorDurationProjectionBridge,
  installVendorFieldQualityBridge,
  installVendorMicroMotionBridge,
  installVendorDiscoveryFixBridge,
  installVendorPhaseInternalsDiagnostics,
  installVendorPhaseDiagnosticsBridge,
  installVendorPromptRebuildBridge,
  installSharedBridge,
  withVendorDurationProjectionScope,
  logVendorCompatibility,
  type DurationProjectionBridgeOptions,
} from "./vendor-compat.js";
import { AUDIO_DISCIPLINE_CLAUSE, AUDIO_NEGATIVE_TERMS } from "./shot-spec.js";
import { loadDurationRules } from "./duration-rules.js";
import { applyNarrativeMotionV2, assertCoolMotionV2, type NarrativeMotionV2Application } from "./motion-v2/adapter.js";

/** vendor 引擎暴露的最小结构（HyperrealitySystem 实例方法） */
interface HyperrealitySystemLike {
  stabilityShield?: { healthMonitor?: { stop: () => void } };
  create(
    intent: string,
    metadata: Record<string, unknown>,
    options: Record<string, unknown>
  ): Promise<PreproductionResult>;
}

interface HyperrealitySystemCtor {
  new (options: Record<string, unknown>): HyperrealitySystemLike;
}

/** Count current, project-bound archive copies, never a self-reported reuse total. */
function verifiedReusedPortraitCount(index: PortraitIndex, projectId: string): number {
  const seen = new Set<string>();
  const verifyFile = (receipt: PortraitInputReceipt): void => {
    if (!receipt || typeof receipt.path !== "string" || typeof receipt.realPath !== "string"
      || !/^[a-f0-9]{64}$/i.test(receipt.sha256) || !Number.isSafeInteger(receipt.bytes) || receipt.bytes <= 0) {
      throw new Error("PORTRAIT_REUSE_COUNT_INVALID: 文件回执不完整");
    }
    const realPath = realpathSync(receipt.path);
    const stat = statSync(realPath);
    const bytes = readFileSync(realPath);
    if (!stat.isFile() || realPath !== receipt.realPath || stat.size !== receipt.bytes || bytes.length !== receipt.bytes
      || createHash("sha256").update(bytes).digest("hex") !== receipt.sha256 || realpathSync(receipt.path) !== realPath) {
      throw new Error("PORTRAIT_REUSE_COUNT_INVALID: 当前文件与复用回执不一致");
    }
  };
  for (const entry of Object.values(index.characters)) {
    for (const [angle, receipt] of Object.entries(entry.reuseReceipts ?? {})) {
      const identity = JSON.stringify([entry.id, angle]);
      if (seen.has(identity) || index.projectId !== projectId || receipt.projectId !== projectId
        || receipt.schemaVersion !== "workloom.portrait-reuse/v1" || receipt.kind !== "character"
        || receipt.id !== entry.id || receipt.angle !== angle || receipt.generationCount !== 0
        || !Number.isSafeInteger(receipt.version) || receipt.version <= 0
        || entry.pinnedVersion !== receipt.version || entry.portraitVersion !== receipt.version
        || entry.files[angle] !== receipt.output?.path || !entry.artifacts?.[angle]
        || entry.artifacts[angle]?.path !== receipt.output?.path
        || entry.artifacts[angle]?.realPath !== receipt.output?.realPath
        || entry.artifacts[angle]?.sha256 !== receipt.output?.sha256
        || entry.artifacts[angle]?.bytes !== receipt.output?.bytes) {
        throw new Error("PORTRAIT_REUSE_COUNT_INVALID: 角色、版本、角度或项目绑定不匹配");
      }
      verifyFile(receipt.output);
      verifyFile(receipt.source);
      verifyFile(receipt.profile);
      if (receipt.source.sha256 !== receipt.output.sha256 || receipt.source.bytes !== receipt.output.bytes
        || !receipt.manifest || typeof receipt.manifest.path !== "string"
        || createHash("sha256").update(readFileSync(receipt.manifest.path)).digest("hex") !== receipt.manifest.sha256) {
        throw new Error("PORTRAIT_REUSE_COUNT_INVALID: 归档来源或清单字节不匹配");
      }
      seen.add(identity);
    }
  }
  return seen.size;
}

export interface PreproductionResult {
  success: boolean;
  stages?: Record<string, unknown>;
  [key: string]: unknown;
}

/** 宿主审批回调：收到待审批内容，返回裁决（由 IM 审批卡驱动） */
export type ApprovalCallback = (approval: {
  gate: string;
  vendorType: string;
  title: string;
  contentMd: string;
  runId: string | null;
  /** Raw structured prompt package when the vendor gate has one. */
  structuredArtifact?: unknown;
  /** Original G2 creative text. The frozen Brief annex cannot satisfy draft checks. */
  themeDraft?: string;
}) => Promise<GateVerdict>;

/** 宿主事件汇：流水线生命周期事件（宿主落五元事件库） */
export type EventSink = (event: {
  kind:
    | "pipeline.started"
    | "pipeline.gate.requested"
    | "pipeline.gate.resolved"
    | "pipeline.duration.projected"
    | "pipeline.duration.infeasible"
    | "pipeline.duration.skipped"
    | "pipeline.duration.package_check"
    | "pipeline.finished"
    | "pipeline.failed";
  projectId: string;
  runId: string | null;
  gate?: string;
  payload?: Record<string, unknown>;
}) => void | Promise<void>;

/** 定妆照真实出图配置（StudioConfig.portraits 口径；workDir/projectId 由 studio 运行期补齐） */
export type StudioPortraitConfig =
  | (Omit<PortraitRuntimeOptions, "workDir" | "projectId" | "log"> & { enabled?: true })
  | { enabled: false };

export interface StudioConfig {
  llm: WorkloomLLMEngine;
  /** Host-verified marketing checkpoint in this project and attempt. Never read from user metadata. */
  marketingResume?: MarketingResume;
  /** Host-verified same-attempt G3/G4 continuation for narrative. Never from HTTP metadata. */
  narrativeGateResume?: NarrativeGateResume;
  /** Private initial gate directory. Continuations always use their own exclusive directory. */
  marketingArchiveDirectory?: string;
  /** Host records the original decision after the native G4 snapshot, before script production. */
  onMarketingG4Archived?: () => Promise<void>;
  /** Server-verified historical input. Never populated from HTTP metadata. */
  narrativeDraft?: NarrativeDraft;
  /** Host invocation, never inherited from a customer draft or prior attempt. */
  skillUsageRunId?: string;
  /** 项目工作目录（checkpoints / characters / confirmations 等运行产物根） */
  workDir: string;
  onApproval: ApprovalCallback;
  onEvent?: EventSink;
  /** 总截止（毫秒），默认 1 小时，与 vendor 默认一致 */
  totalDeadlineMs?: number;
  llmTimeoutMs?: number;
  /**
   * 定妆照真实出图（火山方舟 Seedream）。缺省或 `enabled:false` 时保持 vendor 默认：
   * interactive + spec（只出规格包，不出图）——那是"等人确认"的旧口径，全自动预生产必须开启。
   */
  portraits?: StudioPortraitConfig;
  /**
   * 渲染移交宿主 render-operator（融合设计 §6：vendor 只做预生产，渲染由 render-operator
   * 按 G8 围栏提交）。true 时 vendor Layer 3 只做校验不提交 —— 避免同一批镜头被
   * vendor 与宿主各提交一次、双份烧额度。
   */
  deferRender?: boolean;
  /** 运行期日志（默认 console.log） */
  log?: (line: string) => void;
  /**
   * 默认读取媒体目录。显式 HappyWan 叙事任务使用自己的能力范围，宿主可进一步收窄。
   */
  durationPolicy?: { maxSingleShotSeconds?: number; minSingleShotSeconds?: number };
  /**
   * 商品情报档案（Stage -2 · 珍妮纺织机）运行参数（2026-09-25 激活）。
   *
   * 为什么要有：vendor 的情报层是**数据驱动**的（`metadata.dataMining` / `metadata.brief.product`
   * 存在才跑），而 `spec` 模式且无 executor 时只产出《采集任务书》、不产档案——宿主此前
   * 两样都没接，于是营销片实际等于叙事片跑法。这里把四个运行开关显式透传给 vendor：
   *
   *  - `mode`：`spec`（出任务书，等执行方回填）| `api`（注入 executor 全自动五站）；
   *  - `executor`：api 模式的检索执行器（宿主实现，见 apps/server/src/video/data-mining-executor.ts）；
   *  - `refresh`：命中旧档案也强制重跑（默认复用未过期档案，30 天 stale）；
   *  - `raw`：执行方已完成回填时直接装订（免重复检索）；
   *  - `storeRoot`：档案落盘根（缺省 `<workDir>/dossiers`，按工作区隔离）。
   */
  dataMining?: {
    mode?: "spec" | "api";
    executor?: (stage: string, plan: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
    refresh?: boolean;
    raw?: Record<string, unknown>;
    storeRoot?: string;
    staleAfterDays?: number;
    /** 仅服务宿主在完整来源/G1通过后装配；浏览器metadata中的同名字段没有权限。 */
    verifiedRaw?: {
      projectId: string;
      rawJson: string;
      sha256: string;
      productQuery: Record<string, unknown>;
      /** 私有 accepted-current-G1 导出；metadata 中的同名值没有权限。 */
      prdAuthority?: PrdMarketingAuthority;
    };
  };
}

export interface RunInput {
  projectId: string;
  /** 创作意图原文（故事/主题/营销 Brief） */
  intent: string;
  metadata?: Record<string, unknown>;
  /** 是否为社媒营销类输入（决定是否强制情报层节点 0） */
  isMarketing?: boolean;
}

function resolveVendorEntry(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // src/ 运行（tsx）与 dist/ 运行（构建产物）两种布局都尝试
  const candidates = [
    path.resolve(here, "../../../vendor/supermickey/hyperreality-system/index.js"),
    path.resolve(here, "../../../../vendor/supermickey/hyperreality-system/index.js")
  ];
  const require = createRequire(import.meta.url);
  for (const p of candidates) {
    try {
      require.resolve(p);
      return p;
    } catch {
      /* try next */
    }
  }
  throw new Error("未找到 vendor/supermickey/hyperreality-system/index.js");
}

/** Whether a consented, builtin real-person HappyWan portrait archive may enter this route. */
export function realPortraitRouteAllowed(input: {
  isMarketing: boolean;
  videoModelId: unknown;
  noPeople: boolean;
  deferRender: boolean;
  portraitsEnabled: boolean;
  archivedCharactersOnly: boolean;
  rawIntentMatches: boolean;
}): boolean {
  return input.videoModelId === "happywan"
    && !input.noPeople
    && input.deferRender
    && input.portraitsEnabled
    && input.archivedCharactersOnly
    && input.rawIntentMatches;
}

export class VideoStudio {
  private readonly cfg: StudioConfig;

  constructor(cfg: StudioConfig) {
    this.cfg = cfg;
  }

  /**
   * 跑一条完整预生产流水线（节点 0 情报 → 主题 → 洞察 → PRD → 镜头提示词 → 定妆照）
   * 渲染不在此内：渲染由 render-operator 消费 render_scripts 后单独执行（融合设计 §6）
   */
  async runPreproduction(input: RunInput): Promise<PreproductionResult> {
    const { cfg } = this;
    const metadata = structuredClone(input.metadata ?? {});
    delete metadata._dataDossier;
    const verified = cfg.dataMining?.verifiedRaw;
    let verifiedRaw: Record<string, unknown> | undefined;
    let prdAuthority: PrdAuthority | undefined;
    let validateRequirementAuthority: (() => void) | undefined;
    let approvedRequirementTheme: RequirementApprovedTheme | undefined;
    let resume: ReturnType<typeof prepareMarketingG3Resume> | undefined;
    let nativeArchive: ReturnType<typeof installMarketingResumeArchive> | undefined;
    if ((cfg.marketingResume || cfg.marketingArchiveDirectory !== undefined)
      && (!input.isMarketing || cfg.deferRender !== true || cfg.narrativeDraft
        || (cfg.marketingResume && cfg.marketingArchiveDirectory !== undefined))) {
      throw new Error("MARKETING_G3_RESUME_INVALID: 续办只适用于宿主接管渲染的营销前期");
    }
    if (cfg.narrativeGateResume && (input.isMarketing || cfg.narrativeDraft || cfg.marketingResume
      || cfg.marketingArchiveDirectory !== undefined)) {
      throw new Error("NARRATIVE_GATE_RESUME_INVALID: 只适用于 narrative 同轮 G3/G4 续跑");
    }
    if (input.isMarketing) {
      if (!verified || verified.projectId !== input.projectId || createHash("sha256").update(verified.rawJson).digest("hex") !== verified.sha256) {
        throw new Error("MARKETING_G1_REQUIRED：营销创意只能消费本次宿主G1通过的事实回填");
      }
      const parsed = JSON.parse(verified.rawJson) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || ["A1", "A2", "A3"].some(stage => !parsed[stage] || typeof parsed[stage] !== "object")) {
        throw new Error("MARKETING_G1_REQUIRED：本次事实回填未覆盖三站");
      }
      if (!verified.productQuery || typeof verified.productQuery.name !== "string" || !verified.productQuery.name.trim()
        || Object.keys(verified.productQuery).some(key => !["name", "brand", "category", "model"].includes(key))) {
        throw new Error("MARKETING_G1_REQUIRED：商品查询必须来自本次已审事实包");
      }
      metadata.dataMining = structuredClone(verified.productQuery);
      verifiedRaw = parsed;
      if (!verified.prdAuthority) throw new Error("MARKETING_PRD_AUTHORITY_REQUIRED：营销 PRD 缺少本次宿主私有 G1 权威原件");
      const prepared = preparePrdAuthority({ metadata, marketing: verified.prdAuthority, workDir: cfg.workDir, projectId: input.projectId });
      const portraitArchive = cfg.portraits && cfg.portraits.enabled !== false ? cfg.portraits.archivedCharacters : undefined;
      const portraitSources = preparePrdPortraitSources(portraitArchive, prepared.metadata);
      const frozenBrief = prepared.metadata.brief as Record<string, unknown> | undefined;
      const portraitReferenceSelection = preparePrdPortraitReferenceSelection(frozenBrief?.portraitReferenceSelection, portraitSources);
      prdAuthority = { ...prepared, ...(portraitSources.length ? { portraitSources } : {}),
        ...(portraitReferenceSelection ? { portraitReferenceSelection } : {}) };
      const preparedHash = requirementHash(prepared);
      const rawHash = verified.sha256, queryHash = requirementHash(verified.productQuery);
      if (cfg.marketingResume) {
        if (portraitArchive?.realPersonConsent) {
          // The host verifies the signed G4. A portrait continuation must
          // still run the ordinary copy, G5 acceptance and G6/G7 bindings.
          const { previousOutput: previous, resumeGate } = cfg.marketingResume;
          const gates = (previous.productionEvidence as Record<string, unknown> | undefined)?.gates;
          const interruption = previous.insightInterruption as Record<string, unknown> | undefined;
          if (resumeGate !== "G6_PROMPT" || interruption?.gate !== resumeGate || interruption.dispatchOutcome !== "not-dispatched"
            || !Array.isArray(gates) || gates.length !== 4 || typeof previous.g4ApprovalSha256 !== "string"
            || !/^[a-f0-9]{64}$/u.test(previous.g4ApprovalSha256) || portraitSources.length !== 1
            || portraitSources[0]?.ownerAuthorization.basis !== "task-bound-real-person-consent") {
            throw new Error("MARKETING_G3_RESUME_INVALID: 实名续办仅限本次 G4 签收后且 G5、G6 仍待验收");
          }
        }
        resume = prepareMarketingG3Resume(cfg.marketingResume, prdAuthority);
        prdAuthority.marketingReviewSupplement = resume.supplement;
        if (cfg.marketingResume.researchProfiles?.length) {
          prdAuthority.marketingResearchProfiles = structuredClone(cfg.marketingResume.researchProfiles);
        }
        if (resume.reviseTheme) prdAuthority.reviseMarketingTheme = true;
      } else if (cfg.marketingArchiveDirectory !== undefined
        && cfg.marketingArchiveDirectory !== path.dirname(prepared.marketing.g1Artifact.path)) {
        throw new Error("MARKETING_ARCHIVE_PATH: 首轮归档必须使用当前 G1 原件目录");
      }
      validateRequirementAuthority = () => {
        resume?.verify();
        const current = cfg.dataMining?.verifiedRaw;
        if (current !== verified || current.projectId !== input.projectId || current.sha256 !== rawHash
          || createHash("sha256").update(current.rawJson).digest("hex") !== rawHash
          || requirementHash(current.productQuery) !== queryHash || !current.prdAuthority) {
          throw new Error("REQUIREMENT_AUTHORITY_CHANGED：本次宿主私有 G1 回填入口已经变化");
        }
        // Reuse the existing verifier with Studio-owned workDir/project, including
        // exact current file bytes. Do not infer a path from untrusted metadata.
        const checked = preparePrdAuthority({ metadata: prepared.metadata, marketing: current.prdAuthority,
          workDir: cfg.workDir, projectId: input.projectId });
        if (requirementHash(checked) !== preparedHash) {
          throw new Error("REQUIREMENT_AUTHORITY_CHANGED：本次宿主私有 G1 或客户口径与冻结快照不一致");
        }
      };
    }
    const log = cfg.log ?? ((line: string) => console.log(line));
    const emit: EventSink = (e) => (cfg.onEvent ? cfg.onEvent(e) : undefined);
    let runId: string | null = null;
    const noPeople = metadata.builtinCharacterSelection
      && typeof metadata.builtinCharacterSelection === "object"
      && (metadata.builtinCharacterSelection as Record<string, unknown>).mode === "none";
    const brief = metadata.brief && typeof metadata.brief === "object"
      ? metadata.brief as Record<string, unknown>
      : {};
    // Only a validated, explicit policy may change narrative speech handling.
    // Capture it from the private copy before the first vendor call.
    const requirements = brief.productionRequirements;
    const declaredSpeech = requirements && typeof requirements === "object" && Object.hasOwn(requirements, "speechPolicy");
    const titleDisabled = requirements && typeof requirements === "object" && Object.hasOwn(requirements, "titleCard")
      && (requirements as Record<string, unknown>).titleCard === false;
    const happyWanNarrative = !input.isMarketing && brief.videoModelId === "happywan";
    const profile = prdAuthority?.profile ?? (declaredSpeech || titleDisabled || happyWanNarrative ? normalizePrdProductionProfile(metadata) : undefined);
    const titleFree = !input.isMarketing && profile?.titleCard === false;
    const speechDirection = resolveSpeechDirection(noPeople ? { ...brief, character: "none" } : brief,
      typeof metadata.customerOriginalIntent === "string" ? metadata.customerOriginalIntent : input.intent);
    const silent = profile?.speechPolicy === "none" || speechDirection.mode === "silent";
    let reviewedSilence = false;
    if (cfg.narrativeDraft && (!happyWanNarrative || !titleFree || !silent || !noPeople
      || cfg.deferRender !== true || cfg.portraits?.enabled !== false || cfg.dataMining
      || profile?.resolution !== "480p" || profile?.frameRate !== 24)) {
      throw new Error("NARRATIVE_REVISION_POLICY");
    }
    const portraitCfg = cfg.portraits;
    const archive = portraitCfg && portraitCfg.enabled !== false ? portraitCfg.archivedCharacters : undefined;
    const currentContract = () => currentRequirementMetadata()?._workloomRequirementContract;
    if (archive?.realPersonConsent && !realPortraitRouteAllowed({
      isMarketing: input.isMarketing === true,
      videoModelId: brief.videoModelId,
      noPeople: Boolean(noPeople),
      deferRender: cfg.deferRender === true,
      portraitsEnabled: Boolean(portraitCfg && portraitCfg.enabled !== false),
      archivedCharactersOnly: Boolean(portraitCfg && portraitCfg.enabled !== false && portraitCfg.archivedCharactersOnly === true),
      rawIntentMatches: archive.approvedSelection.rawIntent === metadata.customerOriginalIntent,
    })) {
      throw new Error("NARRATIVE_PORTRAIT_UNVERIFIED: 本次真人授权只允许原项目复用并由宿主审核后提交");
    }
    const realPortraits: NarrativePortraitTiming | undefined = archive?.realPersonConsent
      ? new NarrativePortraitTiming(currentContract, archive) : undefined;
    const requestedDuration = Number(prdAuthority?.profile.targetDuration ?? brief.duration ?? 0);
    const frozenSegments = prdAuthority
      ? frozenSegmentContract((prdAuthority.metadata.brief ?? {}) as Record<string, unknown>, requestedDuration)
      : undefined;
    const promptOptions = {
      targetDuration: Number.isFinite(requestedDuration) && requestedDuration > 0 ? requestedDuration : 30,
      noPeople: Boolean(noPeople),
      abstractOnly: input.isMarketing && isAbstractMarketingIntent(input.intent),
      frameRate: prdAuthority?.profile.frameRate ?? 30,
      aspectRatio: prdAuthority?.profile.aspectRatio,
      resolution: prdAuthority?.profile.resolution,
      subtitleMode: prdAuthority?.profile.subtitleMode,
      allowedVisibleText: prdAuthority ? marketingVisibleTextFromG1(prdAuthority.marketing.g1Artifact.content) : [],
    };

    let themeReviewStarted = false;
    let narrativeMotionV2: NarrativeMotionV2Application | null = null;
    const handler: ConfirmationHandler = async (req) => {
      const gate = resolveGate(req.type);
      if (resume) {
        validateRequirementAuthority?.();
        if (resume.final) {
          if (gate !== "G7_FINAL") throw new Error("MARKETING_G3_RESUME_INVALID: 原 G6 已通过，只能进入终审");
        } else if (gate === "G2_THEME" && resume.reviseTheme && !themeReviewStarted && !approvedRequirementTheme) {
          themeReviewStarted = true;
        } else if (!approvedRequirementTheme || gate === "G1_DOSSIER" || gate === "G2_THEME") {
          throw new Error("MARKETING_G3_RESUME_INVALID: 禁止重审既有批准或在恢复前请求审批");
        }
        // Restore only the bound original decision. The PRD authority bridge
        // observes it in the ordinary native confirmation loop. A G6 resume
        // binds the original G4 decision within that same PRD bridge.
        if (gate === "G3_INSIGHT" && resume.restoreApproval) return resume.restoreApproval(req.content);
      }
      if (gate === "G6_PROMPT") nativeArchive?.beforeReview(req.structured);
      if (frozenSegments && (gate === "G6_PROMPT" || gate === "G7_FINAL")) {
        assertFrozenProductionTiming(req.structured, frozenSegments, gate, false);
      }
      if (titleFree && (gate === "G6_PROMPT" || gate === "G7_FINAL")) assertNarrativeTitleFree(req.structured);
      if (happyWanNarrative && (gate === "G6_PROMPT" || gate === "G7_FINAL")) assertNarrativeRhythm(req.structured);
      if ((silent || realPortraits?.approvedNoDialogue) && (gate === "G6_PROMPT" || gate === "G7_FINAL")) {
        assertNoSpokenPromptPackage(req.structured, gate, req.content);
      }
      if (!silent && (gate === "G6_PROMPT" || gate === "G7_FINAL")) {
        assertSpeechPackage(req.structured, speechDirection, gate, reviewedSilence);
      }
      if (narrativeMotionV2 && (gate === "G6_PROMPT" || gate === "G7_FINAL") && Array.isArray(req.structured)) {
        assertCoolMotionV2(req.structured as Record<string, unknown>[]);
      }
      const normalizedPrompt = input.isMarketing && gate === "G6_PROMPT"
        ? normalizeMarketingPromptText(req.content, promptOptions)
        : null;
      if (normalizedPrompt && normalizedPrompt.changes.length > 0) {
        log(`[studio] ${gate} 宿主提示词归一：${normalizedPrompt.changes.join("、")}`);
      }
      const themeAuthority = gate === "G2_THEME" ? prdAuthority : undefined;
      if (themeAuthority) {
        approvedRequirementTheme = undefined;
        validateRequirementAuthority?.();
      }
      const contentMd = themeAuthority ? requirementThemeApprovalPayload(themeAuthority, req.content)
        : (normalizedPrompt?.value ?? req.content) + (resume && (gate === "G3_INSIGHT" || gate === "G4_PRD") ? resume.supplement : "");
      if (cfg.narrativeGateResume) {
        const restored = cfg.narrativeGateResume;
        if (gate === "G2_THEME") {
          // The replay must reproduce exactly the bytes the original G2
          // reviewer approved. Otherwise stop; never mint a fresh approval.
          if (!narrativeGateReplayAccepted(restored, "G2_THEME", contentMd)) {
            throw new Error("NARRATIVE_GATE_RESUME_INVALID: 恢复主题生成的 G2 摘要与已审原件不一致");
          }
          return { approved: true, reason: "same-round restored G2_THEME", suggestions: [] };
        }
        if (gate === "G3_INSIGHT" && restored.resumeGate === "G4_PRD") {
          if (!narrativeGateReplayAccepted(restored, "G3_INSIGHT", contentMd)) {
            throw new Error("NARRATIVE_GATE_RESUME_INVALID: 恢复的 G3 洞察报告与已审原件不一致");
          }
          return { approved: true, reason: "same-round restored G3_INSIGHT", suggestions: [] };
        }
      }
      await emit({
        kind: "pipeline.gate.requested",
        projectId: input.projectId,
        runId: req.runId ?? runId,
        gate,
        payload: { vendorType: req.type }
      });
      const verdict = await cfg.onApproval({
        gate,
        vendorType: req.type,
        title: `预生产确认门 · ${gate}`,
        contentMd,
        runId: req.runId ?? runId,
        ...(themeAuthority ? { themeDraft: req.content } : {}),
        ...(req.structured !== undefined
          ? { structuredArtifact: gate === "G6_PROMPT" || resume?.final ? req.structured : structuredClone(req.structured) }
          : {})
      });
      if (resume) validateRequirementAuthority?.();
      if (gate === "G6_PROMPT") nativeArchive?.afterReview(req.structured);
      if (themeAuthority) {
        validateRequirementAuthority?.();
        approvedRequirementTheme = captureRequirementTheme(themeAuthority, contentMd, verdict);
      }
      await emit({
        kind: "pipeline.gate.resolved",
        projectId: input.projectId,
        runId: req.runId ?? runId,
        gate,
        payload: { approved: verdict.approved, reason: verdict.reason }
      });
      return verdict;
    };

    return runWithConfirmationHandler(handler, async () => {
      const disposers: Array<() => void> = [];
      const keep = (dispose: () => void): void => { disposers.push(dispose); };
      let runFailure: { error: unknown } | undefined;
      try {
        if (resume?.final) {
          validateRequirementAuthority?.();
          if (realPortraits) throw new Error("MARKETING_G3_RESUME_INVALID: 终审续办缺少本轮人物核验");
          runId = prdAuthority!.marketing.scope.runId;
          reviewedSilence = speechDirection.mode === "preferred" && approvedStorySilence(resume.final.approvedPrd);
          await emit({ kind: "pipeline.started", projectId: input.projectId, runId });
          const result = await resume.final.run(handler);
          validateRequirementAuthority?.();
          await emit({ kind: result.success ? "pipeline.finished" : "pipeline.failed",
            projectId: input.projectId, runId, payload: { stages: Object.keys(result.stages) } });
          return result;
        }
        // The entry is pinned and patched in memory before any consumer obtains its
        // constructor. Its ready CJS cache is process-lived; this lease owns only a
        // run reference, and temporary prototype bridges are released first.
        const vendorEntry = acquireVendorRequirementEntry(resolveVendorEntry());
        keep(vendorEntry.release);
        const { HyperrealitySystem } = vendorEntry.exports as unknown as { HyperrealitySystem: HyperrealitySystemCtor };
        /**
         * 注入依赖保活（vendor ConfigIsolator 会摊平类实例，见 vendor-compat.ts）：
         * 必须在本实例装配之前打上，否则注入的 LLM 引擎在隔离后变成"空心对象"，
         * 链路最开头的创意主题生成器会静默降级成规则兜底（真机 2026-09-22 事故）。
         */
        keep(installSharedBridge("vendor-config-isolator", installVendorConfigIsolatorBridge));
        keep(installSharedBridge("vendor-portrait-archive-plan", installPortraitArchivePlanBridge));
        /** 阶段异常栈诊断：Phase 3/3.5 失败时把栈写进 run 日志（vendor 只打 message，真机无法定位行号） */
        keep(installSharedBridge("vendor-phase-diagnostics", () => installVendorPhaseDiagnosticsBridge({ log: logVendorCompatibility })));
        /**
         * 字段质检桥：Phase 3.5 对结构化 timeline 崩 `tl.match` / `result.reports` 缺失导致整套质检失败
         * （真机：FieldGuard 默认模板覆盖 6 镜并标记降级）。入参归一 + 结果兜底。
         */
        keep(installSharedBridge("vendor-field-quality", () => installVendorFieldQualityBridge({ log: logVendorCompatibility, currentMetadata: currentRequirementMetadata })));
        /**
         * 微动作桥：`_extractCameraDistance` 只读 `camera`（实际字段是 camera_movement）+ 模板缺 neutral
         * → 真机两次 run 均 0/6 增强（环节空转）。补齐字段映射与 neutral 模板。
         */
        keep(installSharedBridge("vendor-micro-motion", () => installVendorMicroMotionBridge({ log: logVendorCompatibility })));
        /**
         * 契约桥：Phase1→2/2→3/3→Output 的类型不匹配此前只告警（且 autoFix 对逐镜头字段不生效），
         * 导致对象字段以 `[object Object]` 进入提示词。这里做入参归一 + 契约账本留痕。
         */
        keep(installSharedBridge("vendor-contract", () => installVendorContractBridge({ log: logVendorCompatibility })));
        /**
         * 提示词重建桥：Phase 3 失败（真机 `Assignment to constant variable.`）时 6 镜 prompt 为空，
         * 最终被 PipelineGuard 严格模式拦下、整条 run 无产物。用 vendor 自己的组装器按字段重建，
         * 并标记 promptRebuilt（非静默兜底）。
         */
        keep(installVendorPromptRebuildBridge({ log: logVendorCompatibility, currentMetadata: currentRequirementMetadata }));
        /** 需求洞察 _fillDefaults 修复（数组保形 + 消除 const 重赋值，静态审计发现） */
        keep(installSharedBridge("vendor-discovery-fix", () => installVendorDiscoveryFixBridge({ log: logVendorCompatibility })));
        keep(installSharedBridge("vendor-requirement-contract-v1", () => installVendorRequirementContractBridge(
          HyperrealitySystem as unknown as { prototype: Record<string, unknown> }, vendorEntry.identity.entryPath
        )));
        assertRequirementContractBridge((HyperrealitySystem as unknown as { prototype: Record<string, unknown> }).prototype);
        if (prdAuthority) {
          keep(installSharedBridge("vendor-prd-authority-v1", () => installVendorPrdAuthorityBridge(
            HyperrealitySystem as unknown as { prototype: Record<string, unknown> }, vendorEntry.identity.entryPath
          )));
          assertPrdAuthorityBridge((HyperrealitySystem as unknown as { prototype: Record<string, unknown> }).prototype);
        }
        /** Phase 3 后融合链路深栈诊断（vendor 内部 catch 会吞掉栈帧） */
        keep(installSharedBridge("vendor-phase-internals", () => installVendorPhaseInternalsDiagnostics({ log: logVendorCompatibility })));
        /** 镜头内音频纪律（禁止 BGM）与本次运行的模型时长策略 */
        keep(installSharedBridge("vendor-audio-discipline", () => installVendorAudioDisciplineBridge({
          clause: AUDIO_DISCIPLINE_CLAUSE,
          negativeTerms: AUDIO_NEGATIVE_TERMS,
          log: logVendorCompatibility
        })));
        // 原生剧本决定节奏；只把选定模型的边界交给已有投影器，避免提前抹平短镜头。
        const durationRules = loadDurationRules(happyWanNarrative ? "happywan" : undefined);
        const maxSingleShot = cfg.durationPolicy?.maxSingleShotSeconds ?? durationRules.modelMax;
        const minSingleShot = cfg.durationPolicy?.minSingleShotSeconds ?? durationRules.modelMin;
        if (happyWanNarrative && (!Number.isSafeInteger(minSingleShot) || !Number.isSafeInteger(maxSingleShot)
          || minSingleShot < durationRules.modelMin || maxSingleShot > durationRules.modelMax || minSingleShot > maxSingleShot)) {
          throw new Error("DURATION_POLICY_INVALID: HappyWan 单镜时长须在媒体目录范围内，且上下限为有效整数秒");
        }
        /**
         * 桥按"进程级共享 + 引用计数"安装（T-2026-0925-0001）：
         * 预生产 run 允许并发，而桥是进程全局的；若每个 run 各自装卸，
         * 先结束的 run 会把仍在运行的 run 的补丁一起还原（时长口径中途分裂）。
         */
        keep(installSharedBridge("vendor-duration-policy", () =>
          installVendorDurationPolicyBridge({
            maxSingleShotSeconds: maxSingleShot,
            minSingleShotSeconds: minSingleShot,
            log: logVendorCompatibility
          })
        ));
        /**
         * 镜头时长单点守恒投影桥（T-2026-0925-0001）：
         * 把 vendor 的四处时长决策（剧本总量对齐 / 制作归一 / 运行期约束 / 台词修复后的重排）
         * 全部收敛到宿主投影器；`WORKLOOM_DURATION_PROJECTION=off` 可一键回到原行为（回滚开关）。
         */
        const projectionEnabled = (process.env.WORKLOOM_DURATION_PROJECTION ?? "on") !== "off";
        if ((frozenSegments || silent || realPortraits) && !projectionEnabled) {
          throw new Error("FROZEN_PRODUCTION_CONTRACT_UNVERIFIED: 本次明确剧本要求须启用原生制作检查");
        }
        let lastProjectedTarget: number | null = null;
        const projectionOptions: DurationProjectionBridgeOptions = {
          speechDirection,
          ...(happyWanNarrative ? { narrativeTiming: realPortraits ?? new NarrativeTiming(currentContract) } : {}),
          minShotSeconds: minSingleShot,
          maxShotSeconds: maxSingleShot,
          ...(frozenSegments ? { frozenSegments } : {}),
          ...(silent ? { speechPolicy: "none" as const, narrative: !prdAuthority } : {}),
          log,
          onEvent: (event) => {
            if (typeof event.targetSeconds === "number" && event.targetSeconds > 0) {
              lastProjectedTarget = event.targetSeconds;
            }
            void emit({
              kind: `pipeline.duration.${event.kind}`,
              projectId: input.projectId,
              runId,
              payload: {
                source: event.source,
                modelId: durationRules.modelId,
                minShotSeconds: minSingleShot,
                maxShotSeconds: maxSingleShot,
                shotDurations: event.shots.map(({ shotId, planSeconds, seconds, voiceFloorSeconds, planSource,
                  startSeconds, endSeconds, sourceSceneId, sourceSeconds, sourceActionCount, sceneOverlaps }) =>
                  ({ shotId, planSeconds, seconds, voiceFloorSeconds, planSource, startSeconds, endSeconds,
                    sourceSceneId, sourceSeconds, sourceActionCount, sceneOverlaps })),
                targetSeconds: event.targetSeconds,
                totalSeconds: event.totalSeconds,
                raised: event.shots.filter((shot) => shot.raised).map((shot) => shot.shotId),
                lowered: event.shots.filter((shot) => shot.lowered).map((shot) => shot.shotId),
                message: event.message ?? null
              }
            });
            if (event.kind !== "projected") {
              log(`[studio] 时长投影 ${event.kind}（${event.source}）：${event.message ?? ""}`);
            }
          }
        };
        keep(projectionEnabled
          ? installSharedBridge("vendor-duration-projection", () => installVendorDurationProjectionBridge())
          : () => undefined);
        if (!projectionEnabled) log("[studio] 时长投影桥已按 WORKLOOM_DURATION_PROJECTION=off 关闭（回滚态）");
        log(
          `[studio] 时长策略：单镜 ${minSingleShot}–${maxSingleShot}s（${durationRules.modelId} 目录 ${durationRules.modelMin}–${durationRules.modelMax}s）`
          + `；口径清单 ${durationRules.sources.length} 条（在用 ${durationRules.sources.filter((s) => s.live).length} / 未接线 ${durationRules.nonLive.length}）`
        );
        if (!durationRules.aligned) {
          log(
            `[studio] ⚠️ 仍有在用口径低于模型上限：`
            + durationRules.blockers.map((b) => `${b.id}=${b.value}s`).join("；")
          );
        }

        // Install after the existing compatibility wrappers; private ALS selects
        // this run's policy, and reverse disposal restores those exact wrappers.
        if (prdAuthority) keep(installSharedBridge("vendor-prd-production-authority-v1", () => installVendorPrdProductionBridge(
          HyperrealitySystem as unknown as { prototype: Record<string, unknown> }, vendorEntry.identity.entryPath
        )));

        // 与 vendor CLI（app/commands/preproduction.js）保持同一装配口径
        process.env.STORMAXE_TOTAL_DEADLINE_MS =
          process.env.STORMAXE_TOTAL_DEADLINE_MS ?? String(cfg.totalDeadlineMs ?? 3_600_000);

        /**
         * 项目产物目录：checkpoints / characters / 渲染输出一律收在同一 workDir 下。
         * vendor 的三个引擎各自读 `options.<engine>.charactersDir`（顶层 charactersDir 不生效），
         * 必须逐个显式下发，否则引擎回落到 vendor 仓库自带的 characters/，定妆照与绑定清单会对不上。
         */
        const charactersDir = path.join(cfg.workDir, "characters", input.projectId);
        const renderOutputDir = path.join(cfg.workDir, "video-output", input.projectId);

        /**
         * 定妆照真实出图（2026-09-21 真机修复）：不开则 vendor 停在 interactive+spec →
         * completedPortraits=0 → 渲染门 BINDING_MANIFEST_INVALID。
         */
        const portraitRuntime = portraitCfg && portraitCfg.enabled !== false && (portraitCfg.apiKey || realPortraits)
          ? createPortraitRuntime({
              ...portraitCfg,
              workDir: cfg.workDir,
              projectId: input.projectId,
              log
            })
          : null;
        if (portraitCfg && portraitCfg.enabled !== false && !portraitCfg.apiKey && !realPortraits) {
          log("[studio] 定妆照真实出图未启用：缺少图像模型密钥（保持 vendor 规格包口径，不出图）");
        }

        const system = new HyperrealitySystem({
          llmEngine: cfg.llm,
          skillUsageDir: path.join(cfg.workDir, "logs", "skill-usage"),
          skillUsageRunId: cfg.skillUsageRunId ?? (cfg.narrativeDraft ? randomUUID() : undefined),
          ...(happyWanNarrative ? castEnhancementOptions(metadata) : {}),
          productionEngine: {
            charactersDir,
            agentConfig: {
              enableLLMAgents: true,
              llmTimeout: cfg.llmTimeoutMs ?? 180_000,
              llmMaxRetries: 2,
              llmModel: cfg.llm.model,
              fastModel: cfg.llm.fastModel,
              totalDeadlineMs: cfg.totalDeadlineMs ?? 3_600_000,
              promptFusionConcurrency: 1,
              // Per-shot caches ignore enableResume. A fresh directory also keeps
              // failed title-free and portrait attempts out of ordinary and concurrent runs.
              checkpointDir: path.join(cfg.workDir, "checkpoints", input.projectId, ...(titleFree || realPortraits ? [randomUUID()] : [])),
              enableResume: !prdAuthority && !silent && !titleFree && !realPortraits
            }
          },
          scriptEngine: { charactersDir },
          renderingEngine: { charactersDir, outputDir: renderOutputDir },
          charactersDir,
          durationConstraint: { maxSingleShot, minSingleShot }
        });
        // The shield belongs to this system instance, not the process-wide
        // entry lease. Dispose it on refusal, exception, cancellation and success.
        const monitor = system.stabilityShield?.healthMonitor;
        if (monitor) keep(() => monitor.stop());
        const checkOpening = titleFree ? bindNarrativeOpening(system, metadata) : undefined;
        if (input.isMarketing && noPeople && isAbstractMarketingIntent(input.intent)) {
          const guard = (system as unknown as { pipelineGuard?: { check?: unknown } }).pipelineGuard;
          if (!guard || typeof guard.check !== "function") {
            throw new Error("MARKETING_PIPELINE_GUARD_BRIDGE_UNAVAILABLE: vendor 缺少渲染前守卫");
          }
          const nativeGuardCheck = guard.check as (
            this: unknown,
            prompts: Array<Record<string, unknown>>,
            options?: Record<string, unknown>,
          ) => unknown;
          guard.check = function workloomMarketingPipelineGuard(
            this: unknown,
            prompts: unknown,
            guardOptions?: Record<string, unknown>,
          ): unknown {
            const list = Array.isArray(prompts) ? prompts.filter((item): item is Record<string, unknown> =>
              Boolean(item && typeof item === "object" && !Array.isArray(item))) : [];
            return Reflect.apply(nativeGuardCheck, this, [normalizeMarketingPromptList(list, promptOptions), guardOptions]);
          };
          const vendorReport = (system as unknown as { _generatePreproductionReport?: unknown })._generatePreproductionReport;
          if (typeof vendorReport !== "function") {
            throw new Error("MARKETING_PREPRODUCTION_REPORT_BRIDGE_UNAVAILABLE: vendor 缺少预生产报告生成器");
          }
          (system as unknown as Record<string, unknown>)._generatePreproductionReport = function workloomPreproductionReport(
            productionResult: Record<string, unknown>,
            scriptResult: Record<string, unknown> | null,
            timing: Record<string, unknown> | null,
            confirmations: Record<string, unknown> | null,
          ): string {
            const live = currentRequirementMetadata() ?? metadata;
            const contract = live._workloomRequirementContract;
            const contractScenes = contract && typeof contract === "object" && !Array.isArray(contract)
              ? (contract as Record<string, unknown>).scenes
              : undefined;
            return buildMarketingPreproductionReport({
              productionResult, scriptResult, timing, confirmations, options: promptOptions,
              contractScenes: Array.isArray(contractScenes) ? contractScenes : [],
            });
          };
        }
        /**
         * G6/G7 need the exact raw prompt package, not the human-readable
         * Markdown report. The vendor methods already know the package; keep
         * the native report formatting and route through the same scoped
         * confirmation handler with an explicit structured companion.
         */
        const structuredSystem = system as unknown as {
          _generatePromptsReport?: (prompts: Record<string, unknown>[]) => string;
          _confirmPrompts?: (prompts: Record<string, unknown>[]) => Promise<Record<string, unknown>>;
          _generatePreproductionReport?: (
            productionResult: Record<string, unknown>,
            scriptResult: Record<string, unknown> | null,
            timing: Record<string, unknown> | null,
            confirmations: Record<string, unknown> | null,
          ) => string;
          _confirmPreproductionResult?: (
            productionResult: Record<string, unknown>,
            scriptResult: Record<string, unknown> | null,
            timing: Record<string, unknown> | null,
            confirmations: Record<string, unknown> | null,
          ) => Promise<Record<string, unknown>>;
        };
        const nativeConfirmPrompts = structuredSystem._confirmPrompts;
        if (nativeConfirmPrompts && structuredSystem._generatePromptsReport) {
          structuredSystem._confirmPrompts = async function confirmPromptsWithStructuredPackage(
            this: typeof structuredSystem,
            prompts: Record<string, unknown>[],
            direction?: CutDirection, validateRevision?: () => Promise<void>,
          ) {
            checkOpening?.();
            if (happyWanNarrative && titleFree && silent) {
              const written = await writeTimedPrompts(prompts, metadata, input.projectId, cfg.workDir, cfg.llm,
                cfg.narrativeDraft ? validateRevision ?? cfg.narrativeDraft.assertCurrent : undefined,
                cfg.narrativeDraft ? direction : undefined);
              if (cfg.narrativeDraft && written !== true) throw new Error("NARRATIVE_REVISION_WRITER_REQUIRED");
            }
            if (realPortraits && input.isMarketing) {
              // Marketing has no narrative duration-projection bridge to call link() for it.
              realPortraits.linkMarketingShots(prompts as Record<string, unknown>[]);
            }
            const index = realPortraits && portraitRuntime?.snapshot();
            if (realPortraits && (!index || verifiedReusedPortraitCount(index, input.projectId) !== archive?.approvedSelection.expectedPortraits)) {
              throw new Error("NARRATIVE_PORTRAIT_UNVERIFIED: 本次真人定妆照没有完整复用回执");
            }
            resume?.restorePrompts?.(prompts);
            if (input.isMarketing && !frozenSegments && !resume?.final && !realPortraits) {
              for (const shot of prompts) {
                const edits = alignMarketingNarration(shot);
                if (edits.length) log(`[studio] G6 送审前核对旁白留白与配乐：${shot.shotId} ${edits.join(",")}`);
              }
            }
            const placedPortraitReferences = realPortraits && index
              ? realPortraits.bind(prompts, index) : bindApprovedPrdPortraitSelection(prompts);
            if (!input.isMarketing && brief.motion !== undefined) {
              const productionEngine = (this as unknown as {
                productionEngine?: {
                  assemblePromptFromFields?: (shot: Record<string, unknown>, fields: Record<string, unknown>, ratio: string) => string;
                };
              }).productionEngine;
              if (!productionEngine || typeof productionEngine.assemblePromptFromFields !== "function") {
                throw new Error("MOTION_V2_ASSEMBLER_UNAVAILABLE: 缺少原生提示词重组器");
              }
              const ratio = typeof brief.aspectRatio === "string" ? brief.aspectRatio
                : typeof promptOptions.aspectRatio === "string" ? promptOptions.aspectRatio : "16:9";
              const applied = applyNarrativeMotionV2(prompts, {
                brief, intent: input.intent,
                assemble: (shot, fields) => Reflect.apply(productionEngine.assemblePromptFromFields!, productionEngine,
                  [shot, fields, typeof shot.ratio === "string" ? shot.ratio : ratio]),
              });
              if (applied) {
                narrativeMotionV2 = applied;
                for (const shot of prompts) {
                  if (typeof shot.prompt === "string" && shot.promptCharCount !== undefined) shot.promptCharCount = shot.prompt.length;
                }
                log(`[studio] 酷炫运镜 v2：cool ${applied.policy.count}/${applied.policy.total}`
                  + `（最低 ${applied.policy.minimum}，${Math.round(applied.policy.share * 100)}%），`
                  + applied.shots.map(shot => shot.shotId + ":" + shot.motionId + (shot.cool ? "*" : "")).join(" "));
              }
            }
            const motionReport = narrativeMotionV2
              ? `\n\n## 酷炫运镜 v2 硬约束（edit-test）\n\n本片必须满足：至少 max(1, ceil(镜头数×30%)) 个镜头使用 cool 运镜。`
                + `\n本片 ${narrativeMotionV2.policy.count}/${narrativeMotionV2.policy.total} cool（最低 ${narrativeMotionV2.policy.minimum}，`
                + `${Math.round(narrativeMotionV2.policy.share * 100)}%），摘要 ${narrativeMotionV2.digest}。\n`
                + narrativeMotionV2.shots.map(shot => `${shot.shotId} ${shot.motionId} ${shot.name} ${shot.cool ? "cool" : "basic"}`).join("\n") + "\n"
              : "";
            const report = this._generatePromptsReport!(prompts)
              + (placedPortraitReferences ? `\n\n## ${realPortraits ? "本次授权的真人" : "本次 G4 批准的"}定妆参考绑定（等待 G6 读取当前文件）\n\n${JSON.stringify(placedPortraitReferences)}\n` : "")
              + motionReport;
            const verdict = await handler({
              type: "prompt",
              content: report,
              runId,
              structured: prompts,
            });
            return {
              approved: verdict.approved,
              reviewedAt: new Date().toISOString(),
              report,
              reason: verdict.reason,
              suggestions: verdict.suggestions,
              waitTimeMs: 0,
            };
          };
        }
        const nativeConfirmPreproduction = structuredSystem._confirmPreproductionResult;
        if (nativeConfirmPreproduction && structuredSystem._generatePreproductionReport) {
          structuredSystem._confirmPreproductionResult = async function confirmPreproductionWithStructuredPackage(
            this: typeof structuredSystem,
            productionResult: Record<string, unknown>,
            scriptResult: Record<string, unknown> | null,
            timing: Record<string, unknown> | null,
            confirmations: Record<string, unknown> | null,
          ) {
            checkOpening?.();
            realPortraits?.verify(productionResult.prompts);
            if (titleFree) assertNarrativeTitleFree(productionResult.shots);
            const report = this._generatePreproductionReport!(productionResult, scriptResult, timing, confirmations);
            const verdict = await handler({
              type: "preproduction",
              content: report,
              runId,
              structured: productionResult.prompts,
            });
            return {
              approved: verdict.approved,
              reviewedAt: new Date().toISOString(),
              report,
              reason: verdict.reason,
              suggestions: verdict.suggestions,
              waitTimeMs: 0,
            };
          };
        }
        // Only the PRD returned from the current native review can grant a story exception.
        const reviewOwner = system as unknown as Record<string, unknown>;
        const confirmPrd = reviewOwner._confirmPRD;
        if (typeof confirmPrd === "function" && !silent) {
          reviewOwner._confirmPRD = async function(this: unknown, ...args: unknown[]) {
            reviewedSilence = false;
            const decision = await Reflect.apply(confirmPrd, this, args);
            if (decision?.approved === true && decision.prd === args[1] && !decision.suggestions?.length
                && speechDirection.mode === "preferred") reviewedSilence = approvedStorySilence(args[1]);
            return decision;
          };
        }
        const retryPolicy = configureRequirementRetryPolicy(
          (system as unknown as { requirementDiscoveryEngine?: unknown }).requirementDiscoveryEngine,
        );
        if (retryPolicy.changed.length > 0) {
          log(`[studio] 需求洞察重试策略：${retryPolicy.changed.join("、")}`);
        }
        const creativeThemeGenerator = (system as unknown as {
          creativeThemeGenerator?: Record<string, unknown>;
        }).creativeThemeGenerator;
        if (!creativeThemeGenerator || typeof creativeThemeGenerator.generate !== "function") {
          throw new Error("CREATIVE_THEME_CONTRACT_BRIDGE_UNAVAILABLE: vendor 缺少 CreativeThemeGenerator.generate");
        }
        // The native create loop catches generator errors and then enters
        // the truth gate before discovery. Stop there with the original cause,
        // without manufacturing any approval, rejection or replacement draft.
        const requirePortraitTheme = !prdAuthority && portraitNarrative(metadata);
        let blockedTheme: { error: unknown } | undefined;
        if (requirePortraitTheme) {
          const instance = system as unknown as Record<string, unknown>;
          const truthGate = instance._runProductTruthCheckGate;
          if (typeof truthGate !== "function") throw new Error("CREATIVE_THEME_CONTRACT_BRIDGE_UNAVAILABLE: 缺少下游入口");
          instance._runProductTruthCheckGate = function (this: unknown, ...args: unknown[]) {
            if (blockedTheme) throw blockedTheme.error;
            return Reflect.apply(truthGate, this, args);
          };
        }
        const originalThemeGenerate = creativeThemeGenerator.generate as (
          this: Record<string, unknown>,
          themeInput: string,
        ) => Promise<Record<string, unknown>>;
        creativeThemeGenerator.generate = async function workloomThemeGenerate(
          this: Record<string, unknown>,
          themeInput: string,
        ): Promise<Record<string, unknown>> {
          if (blockedTheme) throw blockedTheme.error;
          try {
            const receiver = prdAuthority ? this : creativeThemeInputView(this, metadata);
            const generated = await Reflect.apply(originalThemeGenerate, receiver, [themeInput]);
            validateRequirementAuthority?.();
            const normalized = normalizeCreativeThemeContract(generated, metadata, prdAuthority ? requirementThemeUsageBoundary(prdAuthority) : "");
            if (normalized.changes.length > 0) {
              log(`[studio] 创意主题合同归一：${normalized.changes.join("、")}`);
            }
            return normalized.result;
          } catch (error) {
            if (requirePortraitTheme) blockedTheme = { error };
            throw error;
          }
        };
        // Vendor catches G4 twice. Its inner catch would fabricate a PRD and
        // enter paid script work. Its outer catch returns a plain failed result.
        // Keep the cause on this invocation only, including regeneration.
        let blockedPrd: { error: unknown } | undefined;
        if (!prdAuthority) {
          const prdGenerator = (system as unknown as { prdGenerator?: Record<string, unknown> }).prdGenerator;
          if (!prdGenerator || typeof prdGenerator.generate !== "function") {
            throw new Error("NARRATIVE_PRD_CONTRACT_BRIDGE_UNAVAILABLE: vendor 缺少 PRDGenerator.generate");
          }
          const originalGenerate = prdGenerator.generate as (
            this: Record<string, unknown>,
            discoveryResult: Record<string, unknown>,
          ) => Promise<Record<string, unknown>>;
          prdGenerator.generate = async function narrativePrdGenerate(
            this: Record<string, unknown>,
            discoveryResult: Record<string, unknown>,
          ): Promise<Record<string, unknown>> {
            const scopedMetadata = currentRequirementMetadata() ?? metadata;
            const receiver = narrativeProductionView(this, scopedMetadata, {
              minShotSeconds: minSingleShot, maxShotSeconds: maxSingleShot,
            });
            const generated = await Reflect.apply(originalGenerate, receiver, [discoveryResult]);
            const normalized = normalizeNarrativePrdContract(generated, scopedMetadata);
            if (normalized.changes.length > 0) {
              log(`[studio] 叙事 PRD 合同归一：${normalized.changes.join("、")}`);
            }
            return normalized.prd;
          };
          if (happyWanNarrative && !cfg.narrativeDraft) {
            const instance = system as unknown as Record<string, unknown>;
            let cause: unknown;
            const remember = (error: unknown): never => {
              cause = error ?? new Error("NARRATIVE_PRD_FAILED: G4 未提供失败原因");
              throw cause;
            };
            for (const [owner, key] of [[prdGenerator, "generate"], [instance, "_confirmPRD"]] as const) {
              const original = owner[key];
              if (typeof original !== "function") continue;
              owner[key] = async function (this: unknown, ...args: unknown[]) {
                try {
                  const result = await Reflect.apply(original, this, args);
                  if (key === "_confirmPRD" && realPortraits) {
                    realPortraits.bindApprovedPortraitSpeech(args[1], result, metadata.customerOriginalIntent);
                    if (realPortraits.approvedNoDialogue && !silent && !reviewedSilence) {
                      throw new Error("SPEECH_REQUIRED: G4 真人场景全片无台词，缺少已审剧情留白理由");
                    }
                    if (realPortraits.approvedNoDialogue) log("[studio] G3 与已审 G4 逐场一致，编剧及后续制作执行零对白核验");
                  }
                  return result;
                }
                catch (error) { return remember(error); }
              };
            }
            const markdown = prdGenerator.generateMarkdown;
            if (typeof markdown === "function") {
              prdGenerator.generateMarkdown = function (this: unknown, ...args: unknown[]) {
                try { return Reflect.apply(markdown, this, args); }
                catch (error) { return remember(error); }
              };
            }
            instance._generateMinimalPRD = (): never => {
              blockedPrd = { error: cause ?? new Error("NARRATIVE_PRD_FALLBACK: G4 失败，禁止使用简版 PRD 继续制作") };
              throw blockedPrd.error;
            };
          }
        }
        /** 实例级放宽 rhythmProfiles（standard 12 / slow 15 → 模型上限），否则 30s 单镜会被重新夹紧 */
        applyDurationPolicyToManager(
          (system as unknown as { durationConstraintManager?: unknown }).durationConstraintManager,
          maxSingleShot,
          minSingleShot
        );

        await emit({ kind: "pipeline.started", projectId: input.projectId, runId: null });
        /**
         * vendor create 的第三参是"运行期开关"（batchMode/portraitExecutor/portraitRuntime/dryRun/skipRender）。
         * deferRender=true 时 Layer 3 不提交（渲染由宿主 render-operator 走 G8 围栏提交），
         * Layer 4 也必须跳过：没有本次真实成片字节时，后期无法成立，而且会把已完成的
         * 预生产错误标记为失败。避免 vendor 与宿主对同一批镜头各提交一次、双份烧额度。
         */
        const createOptions: Record<string, unknown> = {};
        if (cfg.deferRender === true) {
          createOptions.skipRender = true;
          createOptions.skipPostProduction = true;
        }
        /**
         * 商品情报档案（Stage -2）开关透传：只有宿主显式装配才生效，
         * 未装配时 vendor 保持原有行为（spec 模式出任务书、不落档案）。
         */
        if (cfg.dataMining) {
          createOptions.dataMiningMode = cfg.dataMining.mode ?? "api";
          createOptions.dataMiningStoreRoot = cfg.dataMining.storeRoot
            ?? path.join(cfg.workDir, "dossiers");
          if (cfg.dataMining.executor) createOptions.dataMiningExecutor = cfg.dataMining.executor;
          if (cfg.dataMining.refresh) createOptions.dataMiningRefresh = true;
          if (cfg.dataMining.raw) createOptions.dataMiningRaw = cfg.dataMining.raw;
          if (cfg.dataMining.staleAfterDays) createOptions.dataMiningStaleDays = cfg.dataMining.staleAfterDays;
          log(
            `[studio] 商品情报档案已装配：mode=${String(createOptions.dataMiningMode)}`
            + `${cfg.dataMining.executor ? " + 真实检索执行器" : "（无执行器：只出采集任务书）"}`
            + `；档案根 ${String(createOptions.dataMiningStoreRoot)}`
          );
        }
        if (verifiedRaw) {
          createOptions.dataMiningRaw = verifiedRaw;
          createOptions.dataMiningRefresh = true;
          // G1已经由宿主在vendor.create之前评审；不受portrait batchMode影响，也不再次挑选旧缓存。
          createOptions.skipDataMiningReview = true;
        }
        if (portraitRuntime) {
          createOptions.batchMode = true;
          createOptions.portraitExecutor = "api";
          createOptions.portraitRuntime = portraitRuntime;
          const modelName = portraitCfg && portraitCfg.enabled !== false ? portraitCfg.model : "未指定模型";
          log(realPortraits ? "[studio] 按本次授权复用真人定妆照，禁止新出图"
            : `[studio] 定妆照真实出图已启用（${modelName}，产物根 ${charactersDir}）`);
        }
        if (resume) {
          validateRequirementAuthority?.();
          createOptions.dataMiningStoreRoot = resume.createDossierStore();
          delete createOptions.dataMiningExecutor;
          resume.bind(system, approved => { approvedRequirementTheme = approved; });
        }
        const archiveDirectory = resume?.directory ?? cfg.marketingArchiveDirectory;
        if (archiveDirectory !== undefined) {
          const replay = cfg.marketingResume?.resumeGate === "G6_PROMPT" || cfg.marketingResume?.resumeGate === "G7_FINAL";
          nativeArchive = installMarketingResumeArchive(system, archiveDirectory, replay ? undefined : cfg.onMarketingG4Archived, archive);
        }
        if (cfg.narrativeGateResume) {
          const restored = cfg.narrativeGateResume;
          const themeTask = structuredClone(restored.theme);
          if (!themeTask || typeof themeTask !== "object" || Array.isArray(themeTask)) {
            throw new Error("NARRATIVE_GATE_RESUME_INVALID: 缺少已审 G2 主题");
          }
          const themeResult: Record<string, unknown> = { tasks: [themeTask] };
          if (typeof themeTask._originalStoryText === "string") themeResult._originalStoryText = themeTask._originalStoryText;
          const themeGenerator = (system as unknown as { creativeThemeGenerator?: Record<string, unknown> }).creativeThemeGenerator;
          if (!themeGenerator || typeof themeGenerator.generate !== "function") {
            throw new Error("NARRATIVE_GATE_RESUME_INVALID: vendor 缺少 CreativeThemeGenerator.generate");
          }
          themeGenerator.generate = async () => structuredClone(themeResult);
          if (restored.resumeGate === "G4_PRD") {
            const discovery = structuredClone(restored.discovery);
            const requirementList = structuredClone(restored.requirements);
            if (!discovery || typeof discovery !== "object" || Array.isArray(discovery)
              || !requirementList || typeof requirementList !== "object" || Array.isArray(requirementList)) {
              throw new Error("NARRATIVE_GATE_RESUME_INVALID: 缺少已审 G3 discovery/需求清单快照");
            }
            const engine = (system as unknown as { requirementDiscoveryEngine?: Record<string, unknown> }).requirementDiscoveryEngine;
            if (!engine || typeof engine.discover !== "function") {
              throw new Error("NARRATIVE_GATE_RESUME_INVALID: vendor 缺少 requirementDiscoveryEngine.discover");
            }
            const sanitize = engine._sanitizeUpstreamFields;
            engine.discover = async function(this: unknown, upstreamFields: unknown) {
              if (typeof sanitize === "function") {
                const sanitized = (sanitize as (this: unknown, value: unknown) => unknown).call(this, upstreamFields);
                if (!isDeepStrictEqual(sanitized, (discovery as Record<string, unknown>).upstreamFields)) {
                  throw new Error("NARRATIVE_GATE_RESUME_INVALID: 恢复的 G3 discovery 上游字段与当前已审主题不一致");
                }
              }
              return structuredClone(discovery);
            };
            (system as unknown as Record<string, unknown>)._convertDiscoveryToRequirementList = async () => structuredClone(requirementList);
          }
        }
        const create = () => withVendorDurationProjectionScope(projectionOptions, () => withPrdAuthorityScope(prdAuthority, () => withRequirementContractScope(metadata, () => withPortraitArchivePlan(portraitRuntime, () =>
          cfg.narrativeDraft
            ? reviseNarrativeDraft({ source: cfg.narrativeDraft, projectId: input.projectId, metadata,
                workDir: cfg.workDir, target: requestedDuration, min: minSingleShot, max: maxSingleShot, handler, system })
            : system.create(input.intent, metadata, createOptions)
        ), prdAuthority ? { authority: prdAuthority, validateAuthority: validateRequirementAuthority!,
          approvedTheme: () => approvedRequirementTheme && structuredClone(approvedRequirementTheme) } : undefined), validateRequirementAuthority,
          prdAuthority ? () => approvedRequirementTheme && structuredClone(approvedRequirementTheme) : undefined));
        const nativeResult = archiveDirectory !== undefined && validateRequirementAuthority
          ? await withMarketingFusionCheckpoint({
            directory: archiveDirectory, scope: prdAuthority?.marketing.scope,
            ...resume?.fusionSource, verify: validateRequirementAuthority,
          }, create)
          : await create();
        if (blockedTheme) throw blockedTheme.error;
        if (blockedPrd) throw blockedPrd.error;
        checkOpening?.();
        const normalizedResult = input.isMarketing
          ? normalizeMarketingPromptResult(nativeResult, promptOptions)
          : { value: nativeResult, changes: [] as string[] };
        if (normalizedResult.changes.length > 0) {
          log(`[studio] 营销提示词合同归一：${normalizedResult.changes.join("、")}`);
        }
        const result = normalizedResult.value;
        // Reuse accounting proves a completed successful stage. A native refusal
        // can return before G5 while the runtime already contains prepared copies;
        // keep that original failure instead of replacing it with a success assertion.
        if (portraitRuntime && result.success === true) {
          realPortraits?.handoff(result.shots, result.prompts);
          const index = portraitRuntime.snapshot();
          const characters = Object.keys(index.characters).length;
          const products = Object.keys(index.products).length;
          log(`[studio] 定妆照索引落盘：${portraitRuntime.indexPath()}（角色 ${characters} / 商品 ${products}）`);
          const reused = verifiedReusedPortraitCount(index, input.projectId);
          if (reused > 0) {
            const stage = result.stages?.portraitStudio;
            if (!stage || typeof stage !== "object" || Array.isArray(stage)) {
              throw new Error("PORTRAIT_REUSE_COUNT_INVALID: 缺少实际定妆照执行结果");
            }
            const portraitStage = stage as Record<string, unknown>;
            const completed = portraitStage.completedPortraits;
            if (typeof completed !== "number" || !Number.isSafeInteger(completed) || completed < reused) {
              throw new Error("PORTRAIT_REUSE_COUNT_INVALID: 复用数量超过实际完成数量");
            }
            portraitStage.reusedPortraits = reused;
            portraitStage.generatedPortraits = completed - reused;
          }
        }
        /**
         * 作品级校验（T-2026-0925-0001，问题 P10）：
         * vendor 的 `PromptDeliveryGuard.verifyPackage`（片头在场 / 平台时长带 / 禁全部同长 / 总时长 ±15%）
         * 此前**全仓 0 处调用**，等于不存在；这里在预生产产物返回后、宣告 finished 之前补上，
         * 结果落 `pipeline.duration.package_check` 事件（只报告不阻断；阻断由渲染提交侧负责）。
         */
        await withVendorDurationProjectionScope(projectionOptions, async () => {
          try {
            const shots = (
              (result?.stages?.productionEngine as { shots?: Array<Record<string, unknown>> } | undefined)?.shots ?? []
            ).filter((shot) => Number(shot.duration ?? 0) > 0);
            if (shots.length > 0) {
              const nativeCheck = nativePackageCheck(shots, lastProjectedTarget ?? undefined);
              const check = titleFree ? narrativePackageCheck(nativeCheck) : nativeCheck;
              await emit({
                kind: "pipeline.duration.package_check",
                projectId: input.projectId,
                runId,
                payload: {
                  pass: check.pass,
                  issueCount: check.issues.length,
                  issues: check.issues.slice(0, 20),
                  targetSeconds: lastProjectedTarget,
                  shots: shots.length,
                  totalSeconds: shots.reduce((sum, shot) => sum + Number(shot.duration ?? 0), 0)
                }
              });
              if (!check.pass) {
                log(`[studio] ⚠️ 作品级时长校验未通过（${check.issues.length} 项）：${check.issues.slice(0, 5).join("；")}`);
              }
            }
          } catch (err) {
            log(`[studio] 作品级校验跳过：${err instanceof Error ? err.message : String(err)}`);
          }
        });
        await emit({
          kind: result.success ? "pipeline.finished" : "pipeline.failed",
          projectId: input.projectId,
          runId,
          payload: { stages: Object.keys(result.stages ?? {}) }
        });
        return result;
      } catch (err) {
        runFailure = { error: err };
        await emit({
          kind: "pipeline.failed",
          projectId: input.projectId,
          runId,
          payload: { error: err instanceof Error ? err.message : String(err) }
        });
        throw err;
      } finally {
        const cleanupErrors: unknown[] = [];
        for (const dispose of disposers.reverse()) {
          try {
            dispose();
          } catch (err) {
            cleanupErrors.push(err);
          }
        }
        if (cleanupErrors.length > 0) {
          throw new AggregateError(
            [...(runFailure ? [runFailure.error] : []), ...cleanupErrors],
            "video-studio-bridge-cleanup-failed"
          );
        }
      }
    });
  }
}
