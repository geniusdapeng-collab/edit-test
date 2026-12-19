/**
 * video/studio-worker.ts —— 预生产运行工作器（融合设计 §3 门矩阵 G1–G7 接线）
 *
 * 职责：
 *  1. 内存 run 注册表（runId → 运行投影），studio.start 异步启动不阻塞 tRPC 响应
 *  2. onApproval：确认门 → gatewayAppendOnClient 落门动作事件 + INSERT approvals（pending）
 *     → 轮询审批状态（HR_APPROVAL_POLL_MS / HR_APPROVAL_TIMEOUT_MS）→ 映射 GateVerdict
 *  3. onEvent：pipeline.* 生命周期事件经 gatewayAppend 落五元事件库
 *  4. LLM engine：WorkloomLLMEngine.fromEnv()；为 null 拒绝启动（禁止静默降级，vendor 纪律）
 *
 * 纪律：门事件与 approvals 行同一事务同一 COMMIT（D16）；事件一律经 workdata 安全网关。
 * 注意：ApprovalCallback 签名（packages/video-studio，冻结）不透传 vendor 的 shouldAbort，
 *      本工作器以 run 注册表 aborted 位实现同等中止语义（轮询每拍检查）。
 */
import path from "node:path";
import { validControlPlan } from "./control-plan.js";
import { controlDelivery as controlReceipt } from "./control-delivery.js";
import { controlledCompile, controlledHandoff, projectControlSources } from "@hyperreality/video-studio/control-projection";
import { legacyPromptOrder } from "./g6-contract-order.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getAppPool, getGatewayPool } from "@workloom/db";
import { GatewayEventSink, poolFromEnv } from "@workloom/base/model-router";
import { modelPolicyFor } from "../service/llm.js";
import { gatewayAppend, gatewayAppendOnClient, insertWithReadableId, VIDEO_PROJECT_ID_SOURCE } from "@workloom/base/workdata";
import { makeReadableId, newId } from "@workloom/shared";
import {
  VideoStudio,
  WorkloomLLMEngine,
  ArchiveStore,
  StageRunner,
  auditScenePolicy,
  attachStructuredLog,
  bindExplicitAudienceMetadata,
  classifyError,
  fieldSpec,
  type DeterministicCheck,
  installVendorEngineBridge,
  installVendorPortraitBindingBridge,
  installVendorRenderCompatBridge,
  providerRejectsCameraFixed,
  resolveVideoModel,
  reviewStage,
  updateContextBundle,
  type ApprovalCallback,
  type EventSink,
  type GateKey,
  type GateVerdict,
  type PipelineKind,
  type PortraitIndex,
  type ProducerArtifact,
  type ProducerStage,
  type ProducerVerdict,
  type PromptCompileOptions,
  type RunInput,
  type ScenePolicyException,
  type ScenePolicyShot,
  type StudioConfig,
  type StudioPortraitConfig,
} from "@hyperreality/video-studio";
import { buildServerGateRecord, withGateLedger } from "./gate-ledger-bridge.js";
import { saveG6Checkpoint, saveG6ReviewedCheckpoint, type G6CheckpointReceipt } from "./g6-checkpoint.js";
import { prepareG6Resume, type G6ResumeContext } from "./g6-resume-runner.js";
import { prepareG7Resume, type G7ResumeContext } from "./g7-resume-runner.js";
import { G5_RESUME_STATE_SCHEMA, prepareG5Resume, type G5ResumeContext } from "./g5-resume-runner.js";
import { narrativeGateShort, prepareNarrativeGateResume, NARRATIVE_GATE_STATE_MAX_BYTES,
  NARRATIVE_GATE_STATE_SCHEMA, type NarrativeGateResumeContext } from "./narrative-gate-resume-runner.js";
import { nativeArtifacts, prepareG3Resume, saveMarketingG4Approval, type G3ResumeContext } from "./g3-resume-runner.js";
import { verifyMarketingPortraitResume } from "./marketing-portrait-resume.js";
import { regionalSourceContext, regionalSourceNote } from "./g3-regional-source.js";
import { composeG3Repair, interruptedMarketingGate, individualCheckStatus } from "./g3-repair.js";
import { reviewRecoveredFinalPackage, reviewRecoveredPackage } from "./g6-resume-review.js";
import { awaitSceneManifest, sceneInbox } from "@hyperreality/video-studio";
import { attachSceneBindings, sceneManifest } from "./scene-binding.js";
import { readApprovedProductionPlan } from "./approved-production-plan.js";
import { startApprovedSourceRepairWorker } from "./approved-source-worker.js";
import { narrativeBudgetRoute } from "./narrative-budget-route.js";
import { selectNarrativeDraft } from "./narrative-revision-selection.js";
import type { ApprovedSourceScope, VerifiedApprovedSourcePlan } from "./approved-source-plan.js";
import { createDataMiningExecutor } from "./data-mining-executor.js";
import { prepareMarketingFacts, finalizeMarketingFacts, toJennyMarketingRaw, type PreparedMarketingFacts } from "./marketing-authority.js";
import { createMarketingGateEvidenceGuard } from "./marketing-gate-evidence.js";
import { checkMarketingSceneCompatibility } from "./marketing-scene-compatibility.js";
import { canonicalRenderJson, renderSha256 } from "./gen/compiled-request.js";
import { acceptPortraitArchiveReuse, bindRealPortraitProject, loadPortraitReuseManifest, portraitReuseEvidence,
  readCurrentPortraitArchiveCopies, verifyRealPortraitPromptShots } from "./portrait-reuse-acceptance.js";
import { applyBuiltinCharacters, appendBuiltinCharacterGuidance, resolveBuiltinCharacters, type BuiltinCharacterResolution } from "./builtin-character-selection.js";
import { acquireProjectLease, archiveWorkDir, makeLedgerWriter, readProjectMeta, serializeProjectArchive, type ProjectLease } from "./archive-host.js";
import {
  createPreproductionResumeSnapshot, verifyPreproductionResumeSource,
  type PreproductionResumeLaunch, type PreproductionResumeSource,
} from "./archive-resume.js";
import { ingestPortraitsFromIndex } from "./media/library.js";
import { upsertProductProfileFromDossier } from "./media/products.js";
import { appendScenePolicyGuidance, resolveScenePolicyForIntent } from "./scene-policy-routing.js";
import { appendPlatformGuidance, resolvePlatformForIntent } from "./platform-routing.js";
import { loadVideoPipelinePlan, type CompiledVideoPipelinePlan } from "@hyperreality/video-pipeline";
import { effectiveVideoPolicy, sha256Json, type EffectiveVideoPolicy } from "@workloom/pipeline-control";
import { findModelByProviderModel, getModel, loadCatalog, resolveProviderModel } from "./gen/catalog.js";
import { PipelineShadowObserver, pipelineControlMode } from "./pipeline/shadow.js";
import {
  AUTO_GATES,
  GATE_PRODUCER_STAGE,
  GATE_RUBRIC,
  gateDeterministicChecks,
  isProducerRejection,
  producerModeFromEnv,
  portraitGateEvidence,
  systemAutoApprovalEnabled,
  writeGateArtifact,
  type ProducerMode,
} from "./gate-policy.js";
import {
  evaluateVideoSystemAutoApproval,
  VIDEO_SYSTEM_AUTO_APPROVAL_POLICY,
} from "@hyperreality/video-pipeline";
import type { AutoApprovalCheck } from "@workloom/pipeline-control";
import {
  compilePromptPackage,
  createLlmSemanticQualityReviewer,
  bindPriorPromptReview,
  evaluatePromptPackage,
  promptContractSummary,
  promptQualityAutoChecks,
  promptQualityRunProjection,
  resolvePromptAssets,
  verifyCurrentPromptContracts,
  writePromptQualityEvidence,
  type PromptContractSummary,
  type PromptQualityResult,
  type SemanticDispatchObservation,
} from "./prompt-quality-gate.js";

/* ================= 可配项（环境变量） ================= */

/** 审批等待上限（默认 2 小时；超时 → { approved:false, fatal:'timeout' }） */
const APPROVAL_TIMEOUT_MS = Number(process.env.HR_APPROVAL_TIMEOUT_MS ?? 7_200_000);
/** 审批状态轮询间隔（默认 2s） */
const APPROVAL_POLL_MS = Number(process.env.HR_APPROVAL_POLL_MS ?? 2_000);
/** 流水线总截止（透传 vendor STORMAXE_TOTAL_DEADLINE_MS 口径，默认 1 小时） */
const TOTAL_DEADLINE_MS = Number(process.env.VM_TOTAL_DEADLINE_MS ?? 3_600_000);

/**
 * 内部门与逐门口径见 `./gate-policy.js`。视频门不再生成 approvals 或
 * pending_review；统一由版本化系统策略输出 passed/repair/blocked。
 */
const PRODUCER_MODE: ProducerMode = producerModeFromEnv();

type PreproductionResumeCheckpoint = G6ResumeContext | G3ResumeContext | G7ResumeContext | NarrativeGateResumeContext | G5ResumeContext;

function isG7ResumeCheckpoint(value: PreproductionResumeCheckpoint | undefined): value is G7ResumeContext {
  return Boolean(value && !("kind" in value) && (value as G7ResumeContext).resumeGate === "G7_FINAL");
}

function isNarrativeGateResumeCheckpoint(value: PreproductionResumeCheckpoint | undefined): value is NarrativeGateResumeContext {
  return Boolean(value && "kind" in value && value.kind === "narrative-gate");
}

function isG5ResumeCheckpoint(value: PreproductionResumeCheckpoint | undefined): value is G5ResumeContext {
  return Boolean(value && "kind" in value && value.kind === "g5-portrait");
}

const here = path.dirname(fileURLToPath(import.meta.url));
/** 仓库根（apps/server/src/video → 上溯四级）：参考图相对路径按此解析 */
const REPO_ROOT = path.resolve(here, "../../../..");
/**
 * 运行产物根（checkpoints/characters/confirmations/archive）：默认仓库根 `.vm-work/`。
 * 与 archive-watch / archive-resume CLI 共用 `archiveWorkDir()` 解析（相对路径按仓库根，
 * 历史 cwd 相对路径自动兼容），避免"服务器写一处、巡检读另一处"的路径漂移。
 */
const WORK_DIR = archiveWorkDir();

/**
 * 营销路由判定 → 情报层装配开关（2026-09-25 激活）。
 *
 * 判定与 vendor 的激活条件同源（`metadata.dataMining` / `metadata.brief.product`），
 * 另接受 `metadata.pipelineRoute.kind === 'marketing'`（分流器的落库口径）与 `products[]`
 * （产品所有者给的实拍图登记）。命中即为本次 run 装配**真实检索执行器**：
 *   - 情报五站由 api 模式的 executor 真跑（Bing 公开 RSS + 模型结构化回填）；
 *   - 档案落盘按工作区隔离：`<WORK_DIR>/dossiers/<workspaceId>`；
 *   - 未命中（叙事片）保持原行为，vendor 不会进情报层。
 */
function dataMiningConfigFor(
  metadata: Record<string, unknown> | undefined,
  llm: WorkloomLLMEngine,
  workspaceId: string,
): StudioConfig["dataMining"] | undefined {
  if ((process.env.VM_DATA_MINING ?? "1") === "0") return undefined;
  const dm = metadata?.dataMining as { name?: unknown } | undefined;
  const brief = metadata?.brief as { product?: unknown } | undefined;
  const route = metadata?.pipelineRoute as { kind?: unknown } | undefined;
  const products = metadata?.products;
  const marketing = Boolean(
    (dm && typeof dm.name === "string" && dm.name.trim())
    || (brief && typeof brief.product === "string" && brief.product.trim())
    || route?.kind === "marketing"
    || (Array.isArray(products) && products.length > 0),
  );
  if (!marketing) return undefined;
  const mode = (process.env.VM_DATA_MINING_MODE ?? "api").trim() === "spec" ? "spec" : "api";
  return {
    mode,
    ...(mode === "api"
      ? {
          // vendor 侧按 `executor(stage, plan)` 调用（stage 为 A1/A2/A3），此处收敛为宿主类型
          executor: createDataMiningExecutor({ llm, log: (line) => console.log(line) }) as unknown as (
            stage: string,
            plan: Record<string, unknown>,
          ) => Promise<Record<string, unknown> | null>,
        }
      : {}),
    refresh: (process.env.VM_DATA_MINING_REFRESH ?? "") === "1",
    storeRoot: path.join(WORK_DIR, "dossiers", workspaceId),
    staleAfterDays: Number(process.env.VM_DATA_MINING_STALE_DAYS ?? 30) || 30,
  };
}

/**
 * 运行日志 tee（2026-09-22 真机审计需求）：
 * 预生产的 vendor 环节日志此前只进服务端 stdout（TTY），run 结束即丢，事后无法逐环节审计。
 * 这里在 run 期间把 console 输出旁路落盘到 `.vm-work/logs/<projectId>.log`（原样透传，不改语义），
 * 供 `scripts/tools/pipeline-audit.mts` 逐环节核对"是否正常产出/是否流转".
 */
/**
 * C-07 修复：全局 console 劫持改为"单一包装 + 订阅者引用计数"。
 * 此前每个 run 各自捕获"当前"console 为 originals——并发两个 run 时 B 捕获的是 A 的包装器，
 * A 先结束恢复后，B 结束会把 console 永久还原成 A 的包装器（日志继续写入已结束 run 的文件，
 * 且后续 run 的恢复链彻底错位）。
 * 现在：console 只被包装一次（真正 originals 只捕获一次），各 run 以订阅者身份注册自己的
 * 日志文件，取消订阅时引用计数归零才还原 console——先后结束顺序任意都不错位。
 */
const teeSubscribers = new Map<string, (level: string, args: unknown[]) => void>();
const runLogScopes = new AsyncLocalStorage<string>();
let teeInstalled: { originals: Array<(...args: unknown[]) => void> } | null = null;

function formatTeeLine(args: unknown[]): string {
  return args
    .map((a) => (typeof a === "string" ? a : a instanceof Error ? `${a.name}: ${a.message}` : (() => {
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    })()))
    .join(" ");
}

function installTee(): void {
  if (teeInstalled) return;
  const methods = ["log", "warn", "error"] as const;
  const originals = methods.map((m) => console[m] as (...args: unknown[]) => void);
  methods.forEach((m, i) => {
    (console as unknown as Record<string, unknown>)[m] = (...args: unknown[]) => {
      const key = runLogScopes.getStore();
      const write = key ? teeSubscribers.get(key) : undefined;
      if (write) {
        try {
          write(m.toUpperCase(), args);
        } catch {
          /* 单个订阅者失败不影响其他订阅者与原输出 */
        }
      }
      originals[i]!.apply(console, args);
    };
  });
  teeInstalled = { originals };
}

function uninstallTeeIfIdle(): void {
  if (!teeInstalled || teeSubscribers.size > 0) return;
  const methods = ["log", "warn", "error"] as const;
  methods.forEach((m, i) => {
    (console as unknown as Record<string, unknown>)[m] = teeInstalled!.originals[i];
  });
  teeInstalled = null;
}

function teeRunLogs(projectId: string, runLogKey: string): () => void {
  const logDir = path.join(WORK_DIR, "logs");
  const logFile = path.join(logDir, `${projectId}.log`);
  try {
    mkdirSync(logDir, { recursive: true });
  } catch {
    return () => undefined;
  }
  const write = (level: string, args: unknown[]) => {
    try {
      appendFileSync(logFile, `[${new Date().toISOString()}] ${level} ${formatTeeLine(args)}\n`, "utf8");
    } catch {
      /* 日志落盘失败不影响运行 */
    }
  };
  teeSubscribers.set(runLogKey, write);
  installTee();
  let released = false;
  return () => {
    if (released) return; // 幂等：重复调用不破坏其他 run 的订阅
    released = true;
    teeSubscribers.delete(runLogKey);
    uninstallTeeIfIdle();
  };
}

/** 工作器系统身份（事件归因；网关段① human/system 无额外校验） */
const WORKER_ACTOR = { id: "video-studio", type: "system" } as const;

/**
 * 软失败原因提取（T-2026-0926-0005）：vendor 返回 `success:false` 但不抛异常时，
 * 注册表 `entry.error` 往往是空串——`?? 兜底` 会落成空消息并被分类成 BUG。
 * 取因顺序：运行器异常 → result.error/errorMessage → vendor failures/errors → 被拒确认门 → 通用兜底。
 */
export function terminalFailureMessageOf(result: unknown, entryError?: string | null): string {
  const r = (result ?? {}) as {
    error?: unknown;
    errorMessage?: unknown;
    failures?: Array<{ message?: unknown }>;
    errors?: Array<{ message?: unknown; error?: unknown }>;
    confirmations?: Record<string, unknown>;
  };
  const candidates: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === "string" && value.trim()) candidates.push(value.trim());
  };
  push(entryError);
  push(r.error);
  push(r.errorMessage);
  if (Array.isArray(r.failures)) for (const failure of r.failures) push(failure?.message);
  if (Array.isArray(r.errors)) for (const failure of r.errors) push(failure?.message ?? failure?.error);
  for (const confirmation of Object.values(r.confirmations ?? {})) {
    if (confirmation && typeof confirmation === "object") {
      const verdict = confirmation as { approved?: unknown; reason?: unknown };
      if (verdict.approved === false) push(verdict.reason);
    }
  }
  return (candidates[0] ?? "vendor 返回 success:false").slice(0, 500);
}

type HandoffQuality = Pick<PromptQualityResult, "schemaVersion" | "mode" | "status" | "g6Eligible" | "renderEligible"
  | "approvedProductionPlanSha256"> & {
    decision: Pick<PromptQualityResult["decision"], "id">;
    shotContracts: Array<Pick<PromptQualityResult["shotContracts"][number], "contract" | "source">>;
  };

/** Native cards carry metadata; enforced prompt fields come from the separately guarded native array. */
function completePreproductionShots(
  result: Awaited<ReturnType<VideoStudio["runPreproduction"]>>,
  authority?: { quality: HandoffQuality | null; gates: ReadonlyMap<string, Record<string, unknown>> },
): Array<Record<string, unknown>> {
  const fail = (detail: string): never => { throw new Error(`PREPRODUCTION_HANDOFF_INVALID: ${detail}`); };
  if (result.degraded === true) fail("本次原生制作已降级，不能签出正式 CLI 草稿");
  if (!Array.isArray(result.shots) || !result.shots.length) fail("缺少本次完整 result.shots；阶段摘要不能替代原始镜头");
  const seen = new Set<string>();
  const shots: Array<Record<string, unknown>> = (result.shots as unknown[]).map((value, index) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return fail(`第 ${index + 1} 镜不是完整对象`);
    const shot = value as Record<string, unknown>, id = shot.shotId ?? shot.shot_id;
    if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || id.includes("..") || seen.has(id)
      || (shot.shotId !== undefined && shot.shot_id !== undefined && shot.shotId !== shot.shot_id)) return fail(`第 ${index + 1} 镜镜号无效、重复或互相冲突`);
    if (typeof shot.duration !== "number" || !Number.isFinite(shot.duration) || shot.duration <= 0) fail(`镜头 ${id} 缺少原始正数时长`);
    if (typeof shot.prompt !== "string" || !shot.prompt.trim()) fail(`镜头 ${id} 缺少完整原始 prompt`);
    if (!shot.fields || typeof shot.fields !== "object" || Array.isArray(shot.fields) || !Object.keys(shot.fields).length) fail(`镜头 ${id} 缺少完整原始 fields`);
    if (shot.degraded === true || shot.status === "degraded") fail(`镜头 ${id} 已降级`);
    seen.add(id);
    // No casts, dialogue, policy tags, durations or creative fields are inferred here.
    return { ...structuredClone(shot), shotId: id };
  });
  if (!Number.isFinite(shots.reduce((sum, shot) => sum + Number(shot.duration), 0))) fail("完整原始镜头总时长不是有效数值");
  canonicalRenderJson(shots); // Reject raw cards that JSON cannot faithfully preserve.
  if (!authority) return shots;
  const { quality, gates } = authority;
  const g6 = gates.get("G6_PROMPT");
  const g7 = gates.get("G7_FINAL");
  const eligibility = g7?.renderEligibility as { eligible?: unknown } | undefined;
  if (!quality || quality.mode !== "enforce" || !quality.g6Eligible
    || g6?.approved !== true || g6.decisionId !== quality.decision.id || g7?.approved !== true || eligibility?.eligible !== true) {
    return fail("缺少本次 G6/G7 已批准的最终提示词合同");
  }
  const expected = promptContractSummary(quality.shotContracts.map(item => item.contract));
  if (canonicalRenderJson(g6.promptContract) !== canonicalRenderJson(expected)
    || canonicalRenderJson(g7.promptContract) !== canonicalRenderJson(expected)) {
    return fail("本次 G6/G7 最终提示词合同摘要不一致");
  }
  const nativePrompts = result.prompts;
  if (!Array.isArray(nativePrompts) || nativePrompts.length !== shots.length || expected.length !== shots.length) {
    return fail("原生最终提示词、镜头卡与已批准合同不能逐镜对应");
  }
  const boundShots = shots.map((shot, index) => {
    const raw: unknown = nativePrompts[index];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail(`第 ${index + 1} 镜缺少原生最终提示词对象`);
    const native = raw as Record<string, unknown>;
    const { contract, source } = quality.shotContracts[index]!;
    if (shot.shotId !== contract.shotId || (native.shotId ?? native.shot_id) !== shot.shotId
      || (native.shotId !== undefined && native.shot_id !== undefined && native.shotId !== native.shot_id)
      || native.duration !== shot.duration || native.duration !== contract.request.parameters.duration_sec) {
      return fail(`镜头 ${String(shot.shotId)} 的原生最终提示词镜号、顺序或时长不一致`);
    }
    if (native.degraded === true || native.status === "degraded" || native.prompt !== contract.prompt) {
      return fail(`镜头 ${String(shot.shotId)} 的原生最终提示词降级或与 G6 字节不一致`);
    }
    if (!native.fields || typeof native.fields !== "object" || Array.isArray(native.fields)
      || canonicalRenderJson(native.fields) !== canonicalRenderJson(source.fields)) {
      return fail(`镜头 ${String(shot.shotId)} 的原生最终字段与 G6 不一致`);
    }
    const fields = native.fields as Record<string, unknown>;
    if (jsonRecord(gates.get("G5_PORTRAIT")?.archiveReuse)?.realPersonConsent) {
      for (const key of ["_workloomNarrativePortrait", "portraits"]) {
        if (source[key] === undefined || native[key] === undefined || shot[key] === undefined
          || canonicalRenderJson(native[key]) !== canonicalRenderJson(source[key])
          || canonicalRenderJson(shot[key]) !== canonicalRenderJson(source[key])) return fail(`镜头 ${String(shot.shotId)} 的真人参考声明与 G6 不一致`);
      }
    }
    if (contract.bindings.some(binding => !Object.hasOwn(fields, binding.field)
      || fields[binding.field] === undefined || sha256Json(fields[binding.field]) !== binding.valueSha256)) {
      return fail(`镜头 ${String(shot.shotId)} 的原生最终字段摘要与 G6 不一致`);
    }
    return { ...shot, fields: structuredClone(fields), prompt: contract.prompt, promptCharCount: contract.prompt.length };
  });
  canonicalRenderJson(boundShots);
  return boundShots;
}

/* ================= run 注册表 ================= */

export type RunStatus = "running" | "awaiting_approval" | "finished" | "failed";

export interface RunEntry {
  runId: string;
  projectId: string;
  workspaceId: string;
  status: RunStatus;
  /** 当前待审批门（无待审批为 null） */
  currentGate: GateKey | null;
  /** 当前待审批单号（G8 队列可直查） */
  pendingApprovalId: string | null;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  resultSummary: Record<string, unknown> | null;
  /** Immutable policy snapshot for this run; safe to expose and contains no secrets. */
  effectivePolicy?: EffectiveVideoPolicy;
  /** Latest G6 projection; includes per-shot outcome and next backend action. */
  promptQuality?: ReturnType<typeof promptQualityRunProjection> | null;
  /** shouldAbort 位：置 true 后轮询下一拍中断（见文件头说明） */
  aborted: boolean;
}

const runs = new Map<string, RunEntry>();

/** Explicit repaired-source host run; the durable startup barrier transfers the existing project lease. */
export function startApprovedSourceRepairRun(scope: ApprovedSourceScope,
  input: { plan: VerifiedApprovedSourcePlan; lease: ProjectLease }): Promise<{ runId: string; attempt: number }> {
  return startApprovedSourceRepairWorker(scope, input, entry => { runs.set(entry.runId, entry); });
}

/** run 投影（studio.status 数据源；L7.1：跨工作区查询返回 null） */
export function getRun(runId: string, workspaceId: string): RunEntry | null {
  const entry = runs.get(runId);
  if (!entry || entry.workspaceId !== workspaceId) return null;
  return entry;
}

/** 工作区 run 聚合（studio.active 数据源：只读内存投影，不改变任何运行语义） */
export interface WorkspaceRunSummary {
  /** 正在执行的 run 数 */
  running: number;
  /** 停在人审门上的 run 数 */
  awaitingApproval: number;
  /** 最近失败（窗口内）的 run 数 */
  failedRecent: number;
  /** 活跃 run 的编号（running + awaitingApproval，供 UI 深链） */
  activeRunIds: string[];
}

/**
 * 汇总本工作区 run 状态（供「织伴」全局状态球与运维面板使用）。
 * 语义边界：run 注册表是**进程内**投影（服务重启即清空），这里只做只读汇总，
 * 不写库、不改变 run 生命周期；失败窗口默认 15 分钟（够一次 10s/20s 轮询看见）。
 */
export function summarizeWorkspaceRuns(
  workspaceId: string,
  options: { now?: number; failedWindowMs?: number } = {},
): WorkspaceRunSummary {
  const now = options.now ?? Date.now();
  const failedWindowMs = options.failedWindowMs ?? 15 * 60_000;
  const summary: WorkspaceRunSummary = { running: 0, awaitingApproval: 0, failedRecent: 0, activeRunIds: [] };
  for (const entry of runs.values()) {
    if (entry.workspaceId !== workspaceId) continue;
    if (entry.status === "running") {
      summary.running += 1;
      summary.activeRunIds.push(entry.runId);
    } else if (entry.status === "awaiting_approval") {
      summary.awaitingApproval += 1;
      summary.activeRunIds.push(entry.runId);
    } else if (entry.status === "failed" && entry.finishedAt) {
      const finishedAt = Date.parse(entry.finishedAt);
      if (!Number.isNaN(finishedAt) && now - finishedAt <= failedWindowMs) summary.failedRecent += 1;
    }
  }
  summary.activeRunIds.sort();
  return summary;
}

export class StudioWorkerError extends Error {
  constructor(
    public readonly code: "LLM_MISSING" | "ARCHIVE_REQUIRED" | "PORTRAIT_REUSE_INVALID",
    message: string,
  ) {
    super(message);
    this.name = "StudioWorkerError";
  }
}

/* ================= 门对象映射（§3 审批点矩阵逐字口径） ================= */

function gateObjectOf(gate: GateKey, vendorType: string): { type: string; action: string } {
  switch (gate) {
    case "G1_DOSSIER": return { type: "dossier", action: "dossier.confirm" };
    case "G2_THEME": return { type: "theme", action: "theme.confirm" };
    case "G3_INSIGHT": return { type: "insight", action: "insight.confirm" };
    case "G4_PRD": return { type: "prd", action: "prd.confirm" };
    case "G5_PORTRAIT": return { type: "portrait_set", action: "portrait.confirm" };
    case "G6_PROMPT": return { type: "prompt_package", action: "prompt.confirm" };
    case "G7_FINAL": return { type: "project", action: "preproduction.finalize" };
    default: return { type: vendorType || "gate", action: `${vendorType || "gate"}.confirm` };
  }
}

/* ================= 审批轮询 ================= */

interface ApprovalPollRow {
  status: string;
  gesture: { reason_enum?: string; reason_text?: string; edited_after?: unknown } | null;
}

async function readApproval(
  scope: { tenantId: string; workspaceId: string },
  approvalId: string,
): Promise<ApprovalPollRow | null> {
  const client = await getAppPool().connect();
  try {
    // 事务级 RLS 上下文必须在显式事务内设置：autocommit 下 set_config(...,true) 语句结束即失效
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.workspace_id', $1, true)", [scope.workspaceId]);
    const r = await client.query<ApprovalPollRow>(
      `SELECT status, gesture FROM approvals WHERE approval_id=$1 AND workspace_id=$2`,
      [approvalId, scope.workspaceId],
    );
    await client.query("COMMIT");
    return r.rows[0] ?? null;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 轮询审批状态 → GateVerdict（尊重 entry.aborted；超时 fatal='timeout'） */
async function pollApproval(
  entry: RunEntry,
  scope: { tenantId: string; workspaceId: string },
  approvalId: string,
): Promise<GateVerdict> {
  const deadline = Date.now() + APPROVAL_TIMEOUT_MS;
  for (;;) {
    if (entry.aborted) return { approved: false, reason: "run-aborted", fatal: "abort" };
    if (Date.now() >= deadline) {
      // C-05 修复：超时出口把审批行置 expired——否则审批中心仍显示可办，
      // 人后来批准了也没有任何消费者（僵尸审批；与 expireSweep 口径一致）
      try {
        const client = await getAppPool().connect();
        try {
          await client.query("BEGIN");
          await client.query("SELECT set_config('app.workspace_id', $1, true)", [scope.workspaceId]);
          await client.query(
            `UPDATE approvals SET status='expired' WHERE approval_id=$1 AND workspace_id=$2 AND status='pending'`,
            [approvalId, scope.workspaceId],
          );
          await client.query("COMMIT");
        } catch (inner) {
          // 事务不得带着未决状态归还连接池（否则后续借用者接手一个已中止事务）
          await client.query("ROLLBACK").catch(() => undefined);
          throw inner;
        } finally {
          client.release();
        }
      } catch (err) {
        console.warn(`[studio-worker] 审批超时置 expired 失败（${approvalId}）：`, err instanceof Error ? err.message : err);
      }
      return { approved: false, reason: "approval-timeout", fatal: "timeout" };
    }
    const row = await readApproval(scope, approvalId);
    if (row && row.status !== "pending") {
      if (row.status === "approved") return { approved: true };
      if (row.status === "edited") {
        // 编辑后采纳：edited_after 文本作为 suggestions 回传引擎（F5.2 手势语义）
        const edited = row.gesture?.edited_after;
        const text = typeof edited === "string" ? edited : edited !== undefined ? JSON.stringify(edited) : "";
        return { approved: true, suggestions: text ? [text] : [] };
      }
      if (row.status === "rejected") {
        return { approved: false, reason: row.gesture?.reason_text ?? row.gesture?.reason_enum ?? "rejected" };
      }
      // expired 等其余终态按驳回处理（L5.4：不存在超时自动放行）
      return { approved: false, reason: `approval-${row.status}` };
    }
    await sleep(APPROVAL_POLL_MS);
  }
}

/* ================= 启动入口 ================= */

interface Scope { tenantId: string; workspaceId: string }

/**
 * 从 brief 的 metadata 收集真实参考图（产品所有者给到的实拍图）。
 * 支持两种登记口径：字符串路径，或情报档案对象 `{ localPath | path | url }`；
 * 只接受本地可读路径（远端 URL 需先落地，避免出图阶段访问不到）。
 */
function collectReferenceImages(metadata?: Record<string, unknown>): string[] {
  const products = Array.isArray(metadata?.products) ? (metadata!.products as Array<Record<string, unknown>>) : [];
  const out: string[] = [];
  for (const product of products) {
    const manifest = (product?.referenceManifest ?? product?.reference_manifest) as
      | Record<string, unknown>
      | undefined;
    const images = (manifest?.reference_images ?? manifest?.referenceImages) as unknown;
    if (!Array.isArray(images)) continue;
    for (const image of images) {
      if (typeof image === "string" && image.trim()) {
        out.push(image.trim());
        continue;
      }
      if (image && typeof image === "object") {
        const record = image as Record<string, unknown>;
        const local = record.localPath ?? record.path ?? (typeof record.url === "string" && !/^https?:/i.test(record.url) ? record.url : null);
        if (typeof local === "string" && local.trim()) out.push(local.trim());
      }
    }
  }
  return Array.from(new Set(out));
}

/**
 * Prompt-contract compilation needs a concrete model capability card. The
 * preproduction stage runs before a user chooses a paid model, so use the
 * explicit project model when present and otherwise the repository's wired
 * Seedance 2.5 default. Provider credentials are checked again at G8; this
 * resolver only reads the static capability catalog.
 */
function contractModelFor(metadata?: Record<string, unknown>) {
  const brief = metadata?.brief && typeof metadata.brief === "object" && !Array.isArray(metadata.brief)
    ? metadata.brief as Record<string, unknown>
    : {};
  const candidates = [metadata?.modelId, metadata?.videoModelId, brief.modelId, brief.videoModelId]
    .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
    .map((value) => value.trim());
  let model = candidates.map((candidate) => getModel(candidate)).find(Boolean) ?? null;
  if (!model) {
    for (const candidate of candidates) {
      model = findModelByProviderModel("seedance", candidate, process.env) ?? model;
      if (model) break;
    }
  }
  model ??= getModel("doubao-seedance-2-5");
  model ??= loadCatalog().models.find((item) => item.kind === "video" && item.availability === "wired") ?? null;
  if (!model) throw new Error("PROMPT_CONTRACT_MODEL_UNAVAILABLE: 媒体目录没有可用的视频模型能力卡");
  return model;
}

function jsonRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}


function promptCompileOptionsFor(
  metadata: Record<string, unknown> | undefined,
  model: ReturnType<typeof contractModelFor>,
  workDir: string,
  charactersDir: string,
  source: Record<string, unknown>,
  applyFrozenDelivery = false,
  archiveCopies?: ReturnType<typeof readCurrentPortraitArchiveCopies>,
  enforceProviderCapabilities = false,
): PromptCompileOptions {
  const brief = metadata?.brief && typeof metadata.brief === "object" && !Array.isArray(metadata.brief)
    ? metadata.brief as Record<string, unknown>
    : {};
  const production = brief.productionRequirements && typeof brief.productionRequirements === "object"
    && !Array.isArray(brief.productionRequirements)
    ? brief.productionRequirements as Record<string, unknown>
    : {};
  const aspect = typeof (metadata?.aspectRatio ?? brief.aspectRatio ?? brief.aspect_ratio) === "string"
    ? String(metadata?.aspectRatio ?? brief.aspectRatio ?? brief.aspect_ratio)
    : "9:16";
  const rawResolution = typeof (production.resolution ?? metadata?.resolution ?? brief.resolution) === "string"
    ? String(production.resolution ?? metadata?.resolution ?? brief.resolution)
    : "1080p";
  const resolution = /^\d+p$/i.test(rawResolution) ? rawResolution.toLowerCase() : "1080p";
  const fpsNumber = Number(production.frameRate ?? production.fps ?? metadata?.fps ?? 30);
  const fps = Number.isInteger(fpsNumber) && fpsNumber > 0 && fpsNumber <= 120 ? fpsNumber : 30;
  const generateAudio = production.audio !== false && metadata?.audio !== false && brief.audio !== false;
  const limits = model.limits;
  const providerModel = resolveProviderModel(model, process.env);
  return {
    ...(typeof production.titleCard === "boolean" ? { titleCard: production.titleCard } : {}),
    ...(applyFrozenDelivery && typeof production.resolution === "string" && typeof production.frameRate === "number"
      ? { applyFrozenDelivery: true } : {}),
    delivery: { aspectRatio: aspect, resolution, fps, format: "mp4", generateAudio },
    model: {
      modelId: model.id,
      provider: model.provider,
      providerModel,
      version: `workloom.media-catalog/v1:${providerModel}`,
      modes: [...model.modes],
      durationSec: limits?.durationSec
        ? { min: limits.durationSec.min, max: limits.durationSec.max }
        : { min: 1, max: 120 },
      aspectRatios: limits?.aspectRatios?.length ? [...limits.aspectRatios] : [aspect],
      resolutions: limits?.resolutions?.length ? [...limits.resolutions] : [resolution],
      maxReferenceImages: limits?.maxReferenceImages ?? 0,
      maxPromptChars: limits?.maxPromptChars ?? 4000,
      ...(enforceProviderCapabilities && providerRejectsCameraFixed(model.provider, providerModel) ? { cameraFixedSupported: false } : {}),
    },
    assets: resolvePromptAssets({
      source,
      workDir,
      charactersDir,
      extraAllowedRoots: [path.join(REPO_ROOT, "bundles", "ai-video", "library", "characters")],
      archiveCopies,
    }),
    requiredClauses: [
      "声音须遵守本镜台词和音频字段；禁止镜头外 BGM 与配乐。",
      "人物与场景必须服从镜头卡；不得用参考图背景、光线或色调替换本镜场景。",
    ],
  };
}

/** Resolve the separately pinned real-person path before consulting any image generation configuration. */
function portraitConfig(metadata: Record<string, unknown>, selectedCharacters: BuiltinCharacterResolution,
  scope: Scope, enforce: boolean): StudioPortraitConfig {
  const enabled = (process.env.HR_PORTRAIT_ENABLED ?? "1") !== "0";
  const reuseManifest = selectedCharacters.mode === "none" ? undefined : process.env.HR_PORTRAIT_REUSE_MANIFEST?.trim();
  const brief = jsonRecord(metadata.brief);
  const selectedReal = selectedCharacters.characters.some(person => person.kind === "authorized-real"
    || jsonRecord(person.authorization)?.status === "real-authorized");
  const portraitDigest = jsonRecord(brief?.constraints)?.portraitReuseSha256;
  const modelIds = [metadata.modelId, metadata.videoModelId, brief?.modelId, brief?.videoModelId].filter(value => value !== undefined);
  // Legacy planning with the portrait stage disabled does not select, copy, or dispatch portrait bytes.
  if (selectedReal && !enabled && !reuseManifest && portraitDigest === undefined
    && !modelIds.includes("happywan")) return { enabled: false };
  if (selectedReal || portraitDigest !== undefined) {
    try {
      if (!enabled || !reuseManifest || !selectedReal || !enforce || selectedCharacters.mode !== "builtin"
        || selectedCharacters.characters.length !== 1 || selectedCharacters.decision.characters.length !== 1
        || typeof portraitDigest !== "string" || !/^[a-f0-9]{64}$/.test(portraitDigest)
        || process.env.HR_REAL_PORTRAIT_MANIFEST_SHA256?.trim() !== portraitDigest) {
        throw new Error("真人参考须启用完整提示词合同，绑定本人许可、内置档案和本次清单摘要");
      }
      const selected = selectedCharacters.decision.characters[0]!;
      const model = contractModelFor(metadata);
      if (!modelIds.length || modelIds.some(value => value !== "happywan") || model.id !== "happywan"
        || model.provider !== "happywan" || model.providerModel !== "happywan" || model.availability !== "wired"
        || !model.modes.includes("r2v") || (model.limits?.maxReferenceImages ?? 0) < 4) {
        throw new Error("真人授权仅适用于明确指定且支持多图参考的 HappyWan");
      }
      const archive = loadPortraitReuseManifest(reuseManifest, portraitDigest);
      const actor = archive.characters[0]!, consent = archive.realPersonConsent;
      if (!consent || consent.tenantId !== scope.tenantId || consent.workspaceId !== scope.workspaceId
        || archive.approvedSelection.rawIntent !== metadata.customerOriginalIntent
        || selected.source !== "builtin" || selected.id !== actor.id || selected.name !== actor.name
        || actor.profile.path !== selected.profilePath || actor.profile.sha256 !== selected.profileSha256
        || selectedCharacters.characters[0]?.kind !== "authorized-real"
        || selectedCharacters.characters[0]?.id !== actor.id || selectedCharacters.characters[0]?.name !== actor.name) {
        throw new Error("真人授权与本任务租户、工作区、原话或受控人物档案不一致");
      }
      if (archive.approvedSelection.expectedPortraits > (model.limits?.maxReferenceImages ?? 0)) {
        throw new Error("本次实名选图超过所选模型的图片数量上限");
      }
      if (brief?.portraitReferenceSelection !== undefined && canonicalRenderJson(brief.portraitReferenceSelection)
        !== canonicalRenderJson({ characterId: actor.id, portraitVersion: actor.version, angles: Object.keys(actor.files) })) {
        throw new Error("真人参考选择与已授权人物、版本或选图顺序不一致");
      }
      return { enabled: true, apiKey: "", model: "", archivedCharacters: archive, archivedCharactersOnly: true };
    } catch (error) {
      throw new StudioWorkerError("PORTRAIT_REUSE_INVALID", `真人参考证据不足，拒绝回退生成：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const apiKey = (process.env.VOLCENGINE_ARK_API_KEY ?? process.env.ARK_API_KEY ?? "").trim();
  const model = (process.env.ARK_IMAGE_MODEL ?? process.env.SEEDREAM_MODEL ?? "").trim();
  let archivedCharacters: ReturnType<typeof loadPortraitReuseManifest> | undefined;
  if (reuseManifest) {
    try {
      const supplied = loadPortraitReuseManifest(path.resolve(REPO_ROOT, reuseManifest));
      if (supplied.realPersonConsent) throw new Error("真人授权不得用于无关角色或合成角色复用");
      const matchesSelected = !selectedCharacters || (selectedCharacters.characters.length === supplied.characters.length
        && selectedCharacters.characters.every(selected => supplied.characters.some(item => [item.id, item.name, ...(item.aliases ?? [])].some(alias => alias === selected.id || alias === selected.name))));
      if (matchesSelected) {
        archivedCharacters = supplied;
        if (!enabled || !apiKey || !model) throw new Error("复用定妆照要求启用真实运行后端并保留完整模型配置");
      }
    } catch (error) {
      throw new StudioWorkerError("PORTRAIT_REUSE_INVALID", `既有角色复用配置不可核实，拒绝回退生成：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!enabled || !apiKey || !model) {
    return { enabled: false };
  }
  const anchors = (process.env.HR_PORTRAIT_ANCHORS ?? "")
    .split(",").map((value) => value.trim()).filter(Boolean);
  return {
    enabled: true,
    apiKey,
    model,
    baseUrl: process.env.ARK_BASE_URL?.trim(),
    size: process.env.ARK_IMAGE_SIZE?.trim(),
    timeoutMs: Number(process.env.HR_PORTRAIT_TIMEOUT_MS ?? 240_000),
    maxReferenceImages: 4,
    /** 参考图相对仓库根解析（brief 里登记的是 var/media/... 相对路径） */
    referenceImages: collectReferenceImages(metadata).map((image) =>
      path.isAbsolute(image) ? image : path.join(REPO_ROOT, image)),
    characterAnchorImages: anchors.map((image) => (path.isAbsolute(image) ? image : path.join(REPO_ROOT, image))),
    /**
     * 生产链路 fail-closed：角色定妆照必须带"角色档案"描述。
     * 真机事故 2026-09-23：描述为空时模型自由发挥，要求"三十岁上下女性"却出了男性模特，
     * 直接污染真人出镜链路。（vendor 直跑保持默认 false，不影响其它产品。）
     */
    requireCharacterDescription: true,
    ...(archivedCharacters ? { archivedCharacters, archivedCharactersOnly: true } : {}),
  };
}

/**
 * 异步启动一条预生产流水线（不阻塞 tRPC 响应；失败只反映在注册表投影）
 * @throws StudioWorkerError LLM_MISSING —— LLM_* 四环境变量未配齐（禁止静默降级）
 */
type StudioRunInput = RunInput & {
  /** 原始客户需求；pipelineIntent 可能清理过路由语句并追加了系统口径。 */
  rawIntent?: string;
  /** 同一入口已经做过选型时复用其受控结果，避免二次选型改写取证依据。 */
  selectedScenePolicy?: ReturnType<typeof resolveScenePolicyForIntent>;
  /** 同一入口已经做过平台识别时复用其受控结果。 */
  selectedPlatform?: ReturnType<typeof resolvePlatformForIntent>;
  /** 仅服务内建档入口传入；HTTP metadata 中同名字段不参与可信选角。 */
  selectedBuiltinCharacters?: BuiltinCharacterResolution;
};

export function startRun(scope: Scope, input: StudioRunInput): string {
  return startRunWithLease(scope, input);
}

export async function startResumedRun(
  scope: Scope, input: StudioRunInput, source: PreproductionResumeSource,
): Promise<PreproductionResumeLaunch> {
  if (input.projectId !== source.projectId || scope.workspaceId !== source.workspaceId || scope.tenantId !== source.tenantId) {
    return { kind: "stale" };
  }
  const lease = await acquireProjectLease(scope, input.projectId);
  if (!lease) return { kind: "busy" };
  try {
    if (await verifyPreproductionResumeSource(scope, lease, source)) {
      // Ownership transfers to the worker only after a verified start.
      return { kind: "started", runId: startRunWithLease(scope, input, lease) };
    }
  } catch (error) {
    try { await lease.release(); }
    catch (releaseError) { throw new AggregateError([error, releaseError], "resume-start-lease-release-failed"); }
    throw error;
  }
  await lease.release();
  return { kind: "stale" };
}

/** Re-enter the original failed prompt stage. No new project, run, attempt or payment grant. */
export async function continuePromptCheckpoint(scope: Scope, input: {
  projectId: string; expectedRunId: string; expectedAttempt: number; operatorId: string; expectedOutputSha256?: string;
}) {
  // Select by the service-owned project kind, never client metadata or fallback after a failed check.
  const project = await readProjectMeta(scope, input.projectId);
  if (!project) throw new Error("PREPRODUCTION_PROJECT_NOT_FOUND");
  let checkpoint: PreproductionResumeCheckpoint;
  if (project.kind === "marketing") {
    try { checkpoint = await prepareG3Resume(scope, input); }
    catch (g3Error) {
      try { checkpoint = await prepareG5Resume(scope, input); }
      catch (g5Error) {
        if (g5Error instanceof Error && g5Error.message.startsWith("G5_RESUME_")
          && g5Error.message !== "G5_RESUME_NOT_GATE") throw g5Error;
        throw g3Error;
      }
    }
  } else {
    try {
      checkpoint = await prepareG6Resume(scope, input);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/^G6_(?:RESUME|CHECKPOINT)_/u.test(message)) throw error;
      // A narrative attempt that failed at G2–G4 has no G6 checkpoint.
      // Ask the gate adapter; a non-gate source keeps its original G6
      // result instead of adopting a different breakpoint.
      try { checkpoint = await prepareNarrativeGateResume(scope, input); }
      catch (gateError) {
        if (!(gateError instanceof Error) || gateError.message !== "G2_RESUME_NOT_GATE") throw gateError;
        // G7 has its own verified continuation shape (five gates, G6 passed).
        // G5 is also tried for both pipelines below; keep the original G6
        // error only when neither G7 nor G5 accepts the source.
        try { checkpoint = await prepareG7Resume(scope, input); }
        catch {
          try { checkpoint = await prepareG5Resume(scope, input); }
          catch (g5Error) {
            if (g5Error instanceof Error && g5Error.message.startsWith("G5_RESUME_")
              && g5Error.message !== "G5_RESUME_NOT_GATE") throw g5Error;
            throw error;
          }
        }
      }
    }
  }
  const resumePrefix = isNarrativeGateResumeCheckpoint(checkpoint)
    ? narrativeGateShort(checkpoint.resumeGate) : isG7ResumeCheckpoint(checkpoint) ? "G7"
      : isG5ResumeCheckpoint(checkpoint) ? "G5" : "G6";
  try {
    if (checkpoint.projectId !== input.projectId || checkpoint.lease.projectId !== input.projectId
      || checkpoint.runId !== input.expectedRunId || checkpoint.attempt !== input.expectedAttempt) {
      throw new Error(`${resumePrefix}_RESUME_BINDING_CHANGED`);
    }
    if (!("kind" in checkpoint) && input.expectedOutputSha256 !== undefined
      && checkpoint.failure.outputSha256 !== input.expectedOutputSha256) throw new Error(`${resumePrefix}_RESUME_SOURCE_UNBOUND`);
    if ("kind" in checkpoint && checkpoint.kind === "marketing-g3") {
      if (!input.expectedOutputSha256 || input.expectedOutputSha256 !== checkpoint.failure.outputSha256) {
        throw new Error("G3_RESUME_SOURCE_UNBOUND");
      }
      await regionalSourceNote(checkpoint.marketing);
      composeG3Repair(checkpoint, "");
    }
    if (isNarrativeGateResumeCheckpoint(checkpoint) && input.expectedOutputSha256 !== undefined
      && checkpoint.failure.outputSha256 !== input.expectedOutputSha256) {
      throw new Error(`${narrativeGateShort(checkpoint.resumeGate)}_RESUME_SOURCE_UNBOUND`);
    }
    if (isG5ResumeCheckpoint(checkpoint) && input.expectedOutputSha256 !== undefined
      && checkpoint.failure.outputSha256 !== input.expectedOutputSha256) {
      throw new Error("G5_RESUME_SOURCE_UNBOUND");
    }
    const runId = startRunWithLease(scope, { ...checkpoint.request, projectId: input.projectId }, checkpoint.lease, checkpoint);
    return { kind: "resumed" as const, runId, attempt: checkpoint.attempt, stage: "preproduction" as const };
  } catch (error) {
    try { await checkpoint.lease.release(); }
    catch (releaseError) {
      throw new AggregateError([error, releaseError], `${resumePrefix}_RESUME_RELEASE_FAILED`);
    }
    throw error;
  }
}

/** Re-enter G7 only, reusing the passed G6 contract and its reviewed cards. */
export async function continueG7Review(scope: Scope, input: {
  projectId: string; expectedRunId: string; expectedAttempt: number; operatorId: string; expectedOutputSha256?: string;
}) {
  const project = await readProjectMeta(scope, input.projectId);
  if (!project) throw new Error("PREPRODUCTION_PROJECT_NOT_FOUND");
  if (project.kind !== "narrative") throw new Error("G7_RESUME_PIPELINE_REQUIRED");
  const checkpoint = await prepareG7Resume(scope, input);
  try {
    if (checkpoint.projectId !== input.projectId || checkpoint.lease.projectId !== input.projectId
      || checkpoint.runId !== input.expectedRunId || checkpoint.attempt !== input.expectedAttempt) {
      throw new Error("G7_RESUME_BINDING_CHANGED");
    }
    if (input.expectedOutputSha256 !== undefined && checkpoint.failure.outputSha256 !== input.expectedOutputSha256) {
      throw new Error("G7_RESUME_SOURCE_UNBOUND");
    }
    const runId = startRunWithLease(scope, { ...checkpoint.request, projectId: input.projectId }, checkpoint.lease, checkpoint);
    return { kind: "resumed" as const, runId, attempt: checkpoint.attempt, stage: "preproduction" as const };
  } catch (error) {
    try { await checkpoint.lease.release(); }
    catch (releaseError) { throw new AggregateError([error, releaseError], "G7_RESUME_RELEASE_FAILED"); }
    throw error;
  }
}

function startRunWithLease(scope: Scope, input: StudioRunInput, heldLease?: ProjectLease,
  checkpoint?: PreproductionResumeCheckpoint): string {
  const controls = input.metadata?.shotControlPlan === undefined ? undefined : validControlPlan(input.metadata.shotControlPlan);
  const insight = checkpoint && "kind" in checkpoint && checkpoint.kind === "marketing-g3" ? checkpoint : undefined;
  const g7Resume = isG7ResumeCheckpoint(checkpoint) ? checkpoint : undefined;
  const narrativeGateResume = isNarrativeGateResumeCheckpoint(checkpoint) ? checkpoint : undefined;
  const g5Resume = isG5ResumeCheckpoint(checkpoint) ? checkpoint : undefined;
  const g6Resume = checkpoint && !("kind" in checkpoint) && !g7Resume ? checkpoint as G6ResumeContext : undefined;
  let background: string | undefined;
  const resumeRequest = {
    intent: input.intent,
    rawIntent: input.rawIntent ?? input.intent,
    isMarketing: input.isMarketing === true,
    metadata: structuredClone(input.metadata ?? {}),
  };
  // 补跑/恢复同样经过选型；歧义或知识库损坏在任何供应商调用之前同步失败。
  const selectedScenePolicy = input.selectedScenePolicy
    ?? resolveScenePolicyForIntent(input.rawIntent ?? input.intent, input.metadata);
  /**
   * 平台识别同样在任何供应商调用之前完成：未识别到平台时按默认口径（抖音）落地，
   * 并把画幅/语速/钩子窗口口径写进需求正文——此前只在 CLI 传 --platform 时生效。
   */
  const selectedPlatform = input.selectedPlatform
    ?? resolvePlatformForIntent(input.rawIntent ?? input.intent, input.metadata);
  const selectedBuiltinCharacters = input.selectedBuiltinCharacters ?? resolveBuiltinCharacters(input.rawIntent ?? input.intent, input.metadata);
  const audienceBound = bindExplicitAudienceMetadata({
    ...(input.metadata ?? {}),
    customerOriginalIntent: input.rawIntent ?? input.intent,
    platform: selectedPlatform.decision.id,
    scenePolicySelection: selectedScenePolicy.decision,
    platformSelection: selectedPlatform.decision,
    ...(selectedScenePolicy.policy ? { scenePolicy: selectedScenePolicy.metadata.scenePolicy } : {}),
  }, input.rawIntent ?? input.intent);
  if (audienceBound.changed) console.log(`[studio-worker] 客户明确受众绑定：${audienceBound.audience}`);
  const resolvedMetadata: Record<string, unknown> = applyBuiltinCharacters(audienceBound.metadata, selectedBuiltinCharacters);
  // Creative directions are supplied separately from immutable customer evidence.
  // Never infer an identity, an authorized asset, or a delivery downgrade from a draft.
  const guidance = controls ? "\n分镜设计补充。逐镜保留以下镜号、时长、出镜与原句。不得据此添加事实、授权或改变客户要求。\n"
    + JSON.stringify(controls.shots.map(({ shotId, duration, subject, cast, scene, action, line, opening, speech, purpose }) =>
      ({ shotId, duration, subject, cast, scene, action, line, opening, speech, purpose }))) : "";
  const runInput: RunInput = {
    projectId: input.projectId,
    intent: appendBuiltinCharacterGuidance(appendPlatformGuidance(appendScenePolicyGuidance(input.intent, selectedScenePolicy.policy), selectedPlatform.decision), selectedBuiltinCharacters) + guidance,
    metadata: resolvedMetadata,
    isMarketing: input.isMarketing,
  };
  if ((process.env.ARCHIVE_ENABLED ?? "1") === "0") {
    throw new StudioWorkerError("ARCHIVE_REQUIRED", "生产预生产必须启用档案与运行租约，拒绝 ARCHIVE_ENABLED=0");
  }
  // 在模型、vendor 桥、运行注册表和异步任务之前读取完整复用配置；坏 manifest 不可回退新出图。
  const effectivePolicy = effectiveVideoPolicy(process.env);
  if (controls) {
    const profile = jsonRecord(jsonRecord(resolvedMetadata.brief)?.productionRequirements);
    const limits = contractModelFor(resolvedMetadata).limits?.durationSec;
    if (effectivePolicy.promptContract !== "enforce" || PRODUCER_MODE !== "review"
      || !systemAutoApprovalEnabled() || process.env.HR_PRODUCER_FALLBACK_APPROVE === "1") {
      throw new Error("CONTROL_POLICY_REQUIRED: 逐镜精控需要正式合同和完整审核");
    }
    if (!limits || controls.shots.some(s => s.duration < limits.min || s.duration > limits.max)) throw new Error("CONTROL_TIMING_UNSAT");
    if (controls.shots.some(s => s.cast) && selectedBuiltinCharacters.mode === "none") throw new Error("CONTROL_CAST_MISMATCH");
    if (profile?.speechPolicy === "none" && controls.shots.some(s => s.line !== null)) throw new Error("CONTROL_SPEECH_CONFLICT");
    if (typeof profile?.titleCard === "boolean" && profile.titleCard !== !!controls.shots[0]?.opening) throw new Error("CONTROL_OPENING_CONFLICT");
  }
  const inbox = sceneInbox(process.env);
  let scenePin = inbox && !checkpoint ? undefined : sceneManifest(process.env);
  if (checkpoint && !narrativeGateResume && !g5Resume && checkpoint.gates.at(-1)?.sceneArchiveSha256 !== scenePin?.sha256) {
    throw new Error(g7Resume ? "G7_RESUME_SCENE_CHANGED" : "G6_RESUME_SCENE_CHANGED");
  }
  if (g5Resume) {
    const sceneProof = [...g5Resume.gates].reverse().find(gate => gate.sceneArchiveSha256 !== undefined);
    if (sceneProof?.sceneArchiveSha256 !== scenePin?.sha256) throw new Error("G5_RESUME_SCENE_CHANGED");
  }
  // Persist only a requirement marker in the hashed restart snapshot, never a private path or grant.
  const sceneRequirement = inbox ? "inbox" : scenePin?.sha256;
  if (heldLease && resumeRequest.metadata._requiredSceneArchive !== undefined
    && resumeRequest.metadata._requiredSceneArchive !== sceneRequirement) throw new Error("SCENE_RESUME_CONFIG_CHANGED");
  delete resumeRequest.metadata._requiredSceneArchive;
  if (sceneRequirement) resumeRequest.metadata._requiredSceneArchive = sceneRequirement;
  const sceneDeadline = Date.now() + TOTAL_DEADLINE_MS;
  if ((inbox || scenePin) && (effectivePolicy.promptContract !== "enforce" || contractModelFor(resolvedMetadata).id !== "happywan")) {
    throw new Error("SCENE_MODEL_UNSUPPORTED: 场景档案要求正式 HappyWan 提示词合同");
  }
  const portraitOptions = portraitConfig(resolvedMetadata, selectedBuiltinCharacters, scope, effectivePolicy.promptContract === "enforce");
  const realArchive = portraitOptions.enabled && portraitOptions.archivedCharacters?.realPersonConsent
    ? portraitOptions.archivedCharacters : undefined;
  const runWorkDir = path.join(WORK_DIR, "workspaces", scope.workspaceId);
  const portraitProject = { ...scope, workDir: runWorkDir, projectId: input.projectId };
  const marketingCast = Boolean(realArchive) || (!portraitOptions.enabled && selectedBuiltinCharacters.mode === "none");
  if (insight && (!input.isMarketing || !marketingCast
    || jsonRecord(runInput.metadata?.brief)?.segmentContract !== undefined
    || effectivePolicy.promptContract !== "enforce" || PRODUCER_MODE !== "review" || !systemAutoApprovalEnabled()
    || process.env.HR_PRODUCER_FALLBACK_APPROVE === "1" || process.env.HR_DEFER_RENDER === "0"
    || insight.projectId !== input.projectId || heldLease !== insight.lease
    || contractModelFor(runInput.metadata).availability !== "wired")) throw new Error("G3_RESUME_CONFIGURATION_CHANGED");
  if (insight && realArchive) verifyMarketingPortraitResume(insight, realArchive, portraitProject);
  if ((g6Resume || g7Resume) && (!realArchive || input.isMarketing || effectivePolicy.promptContract !== "enforce"
    || PRODUCER_MODE !== "review" || !systemAutoApprovalEnabled() || process.env.HR_PRODUCER_FALLBACK_APPROVE === "1"
    || checkpoint!.projectId !== input.projectId || heldLease !== checkpoint!.lease
    || contractModelFor(runInput.metadata).id !== "happywan")) {
    throw new Error(g7Resume ? "G7_RESUME_CONFIGURATION_CHANGED" : "G6_RESUME_CONFIGURATION_CHANGED");
  }
  if (narrativeGateResume && (input.isMarketing || effectivePolicy.promptContract !== "enforce"
    || PRODUCER_MODE !== "review" || !systemAutoApprovalEnabled() || process.env.HR_PRODUCER_FALLBACK_APPROVE === "1"
    || narrativeGateResume.projectId !== input.projectId || heldLease !== narrativeGateResume.lease)) {
    throw new Error("G2_RESUME_CONFIGURATION_CHANGED");
  }
  if (g5Resume && ((g5Resume.pipelineKind === "marketing") !== Boolean(input.isMarketing)
    || g5Resume.projectId !== input.projectId || heldLease !== g5Resume.lease)) {
    throw new Error("G5_RESUME_CONFIGURATION_CHANGED");
  }
  const configured = WorkloomLLMEngine.fromEnv();
  if (!configured) {
    throw new StudioWorkerError(
      "LLM_MISSING",
      "LLM 引擎未配置（需 LLM_BASE_URL/LLM_API_KEY/LLM_MODEL），拒绝启动预生产（vendor 纪律：禁止静默降级）",
    );
  }
  // v3.0 收口：注入路由配置——预生产全部 LLM 调用经 routeSmart
  // （preproduction 场景 × 降级链 × 真实计量 × model.call 事件留痕，fastModel 快速调用强制 L1）
  const forceModel = resolveVideoModel(process.env) || undefined;
  const runId = checkpoint?.runId ?? newId("RUN");
  let writing = !checkpoint || Boolean(narrativeGateResume) || Boolean(g5Resume);
  let reviewing = 0;
  const { providers, sink, transport } = narrativeBudgetRoute({
    providers: poolFromEnv(),
    sink: new GatewayEventSink(getGatewayPool(), scope, { id: "video-studio" }),
  }, scope, runInput, runId, () => writing && reviewing === 0);
  // The native review proof must see the same transport as the attached provider.
  const llm = transport ? new WorkloomLLMEngine({ ...transport, model: configured.model }) : configured;
  llm.attachRouter({
    providers, sink,
    ...(transport ? { narrativeReviewRunId: runId } : {}),
    policy: modelPolicyFor("ai-video"),
    scene: "preproduction",
    forceModel,
  });

  /**
   * vendor 自建 LLMEngine 也要接到宿主模型路由（2026-09-21 真机修复）：
   * 剧本引擎/需求洞察等子引擎会自己 new 一个引擎读 vendor 的环境变量与模型名，
   * 不桥接就会出现「LLM引擎返回失败: API Key 未配置」→ 预生产在 Layer 1 直接失败。
   */
  installVendorEngineBridge(llm);
  // 逐镜渲染的入参归一（空 portraits 数组会以 characterRef.split 崩溃，见 vendor-compat.ts）
  installVendorRenderCompatBridge();
  /**
   * 定妆照绑定桥：把「定妆照集」回填成渲染认得 `characterRef`（真机 2026-09-21：
   * vendor 只写 portraitBindings，渲染侧读 characterRef，中间断线 → 出了图也报
   * BINDING_MANIFEST_INVALID）。索引跑完预生产才落盘，故用惰性读取。
   */
  const portraitIndexPath = path.join(runWorkDir, "characters", input.projectId, "portrait-index.json");
  const promptContractMode = effectivePolicy.promptContract;
  const promptContractModel = promptContractMode === "off" ? null : contractModelFor(runInput.metadata);
  const modelCallOutcomes: SemanticDispatchObservation[] = [];
  const semanticQualityReviewer = promptContractMode === "off" ? null : createLlmSemanticQualityReviewer(llm, undefined,
    observation => { modelCallOutcomes.push(observation); });
  const uninstallPortraitBinding = installVendorPortraitBindingBridge({
    resolveIndex: () => {
      try {
        if (!existsSync(portraitIndexPath)) return null;
        return JSON.parse(readFileSync(portraitIndexPath, "utf8")) as PortraitIndex;
      } catch {
        return null;
      }
    },
    maxCharactersPerShot: 1,
    log: (line) => console.log(line),
  });
  /** run 期间的全部 console 输出落盘（逐环节审计证据；run 结束摘除） */
  const runLogKey = `${scope.workspaceId}/${input.projectId}/${newId("LOG")}`;
  const restoreRunLogs = teeRunLogs(input.projectId, runLogKey);

  const entry: RunEntry = {
    runId,
    projectId: input.projectId,
    workspaceId: scope.workspaceId,
    status: "running",
    currentGate: null,
    pendingApprovalId: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    resultSummary: null,
    effectivePolicy: structuredClone(effectivePolicy),
    promptQuality: null,
    aborted: false,
  };
  runs.set(entry.runId, entry);

  /**
   * ================= 制片档案（T-2026-0926-0001） =================
   *
   * 认领、输入、输出及终结回执是执行前置证据；初始化失败即停止。
   * 生产入口禁止通过 ARCHIVE_ENABLED=0 关闭档案与运行租约。
   * 管线类型：营销片（含情报层）/ 叙事片，落进 manifest.pipelineKind 供跨会话承接。
   */
  const pipelineKind: PipelineKind = input.isMarketing ? "marketing" : "narrative";
  const controlMode = pipelineControlMode();
  let shadowExpectedPlan: CompiledVideoPipelinePlan | null = null;
  let shadowObserver: PipelineShadowObserver | null = null;
  if (controlMode !== "off") {
    try {
      shadowExpectedPlan = loadVideoPipelinePlan(
        path.join(REPO_ROOT, "bundles", "ai-video", "pipelines", `${pipelineKind}-film.yml`),
        `${pipelineKind}-film`,
      );
      shadowObserver = new PipelineShadowObserver(scope, input.projectId, entry.runId);
      console.log(`[pipeline-shadow] enabled mode=${controlMode} plan=${shadowExpectedPlan.planHash.slice(0, 12)}`);
    } catch (error) {
      console.warn(`[pipeline-shadow] disabled: ${error instanceof Error ? error.message : String(error)}`);
      shadowExpectedPlan = null;
      shadowObserver = null;
    }
  }
  const archive = new ArchiveStore(path.resolve(WORK_DIR), scope.workspaceId, input.projectId, pipelineKind, {
    aspectRatio: runInput.metadata?.aspectRatio ?? null,
    scenePolicy: selectedScenePolicy.decision,
  }, serializeProjectArchive(scope, input.projectId));
  /** 结构化日志镜像的"当前环节"（StageRunner 在环节边界更新；与文本 tee 并行） */
  const stageRef: { name: string | null; attempt: number } = { name: null, attempt: 0 };
  if (checkpoint) {
    stageRef.name = "preproduction";
    stageRef.attempt = checkpoint.attempt;
  }
  const runner = checkpoint?.runner ?? new StageRunner(archive, makeLedgerWriter(scope), entry.runId, {
    onStart: (stageId, attempt) => {
      stageRef.name = stageId;
      stageRef.attempt = attempt;
    },
  });
  /** 交接包线索（来自真实事件，不猜）：门裁决 + 时长投影 */
  const decisionLog: string[] = [];
  const gateProofs = new Map<string, Record<string, unknown>>();
  const marketingGateEvidence = pipelineKind === "marketing" ? createMarketingGateEvidenceGuard({
    workDir: runWorkDir,
    ...(insight ? { insightSourceSha256: insight.failure.outputSha256 } : {}),
    ...(g5Resume ? { continuationDirectory: g5Resume.continuationDir } : {}),
    scope: { tenantId: scope.tenantId, workspaceId: scope.workspaceId, projectId: input.projectId, runId: entry.runId },
  }) : undefined;
  const brief = jsonRecord(runInput.metadata?.brief);
  const resumableMarketing = pipelineKind === "marketing" && marketingCast && brief?.segmentContract === undefined
    && promptContractMode === "enforce" && PRODUCER_MODE === "review";
  const usesApprovedProductionPlan = promptContractMode === "enforce" && input.isMarketing
    && brief?.segmentContract !== undefined && jsonRecord(brief.productionRequirements)?.speechPolicy === "none";
  const approvedProductionPlanFor = (shots: ReadonlyArray<Record<string, unknown>>) =>
    usesApprovedProductionPlan && marketingGateEvidence ? readApprovedProductionPlan({
      workDir: runWorkDir, metadata: runInput.metadata ?? {}, marketing: marketingGateEvidence.forPrd(),
      proof: gateProofs.get("G4_PRD"), shots,
    }) : undefined;
  let reviewedG4ArtifactSha256: string | undefined;
  let completedVendorResult: Awaited<ReturnType<VideoStudio["runPreproduction"]>> | null = null;
  const promptQualityRef: { current: HandoffQuality | null } = { current: null };
  const currentPromptQuality = (): HandoffQuality | null => promptQualityRef.current;

  const startedReviews = new Set<string>();
  let projectionFailure: string | undefined;
  const onEvent: EventSink = async (e) => {
    if (input.isMarketing && e.kind === "pipeline.duration.infeasible" && e.projectId === input.projectId) {
      const event = jsonRecord(e.payload);
      if (event && event.source === "phase-3" && typeof event.message === "string") projectionFailure = event.message;
    }
    try {
      if (e.kind === "pipeline.duration.projected") {
        const target = (e.payload as { targetSeconds?: unknown } | undefined)?.targetSeconds;
        const source = (e.payload as { source?: unknown } | undefined)?.source;
        if (typeof target === "number" && target > 0) {
          decisionLog.push(`时长：投影目标 ${target}s${typeof source === "string" ? `（source=${source}）` : ""}`);
        }
      } else if (e.kind === "pipeline.gate.resolved") {
        const payload = (e.payload ?? {}) as { approved?: unknown; reason?: unknown };
        shadowObserver?.observeGate(e.gate);
        decisionLog.push(
          `门 ${e.gate ?? "-"}：${payload.approved ? "放行" : "打回"}${payload.reason ? `（${String(payload.reason).slice(0, 120)}）` : ""}`,
        );
      }
      if (decisionLog.length > 20) decisionLog.splice(0, decisionLog.length - 20);
    } catch (err) {
      console.error(`[archive] 交接线索采集失败（不影响运行）: ${(err as Error).message}`);
    }
    /**
     * 进度心跳（规格书 §5.2 写盘点②）：预生产单环节跑几十分钟，没有心跳就无法区分
     * 「慢」与「死」。vendor 的门请求/放行、时长投影就是真实进度信号，直接转成档案心跳
     * （文件 events.jsonl + PG last_heartbeat_at，PG 侧 5s 节流）。
     */
    if (runner && (e.kind === "pipeline.gate.requested" || e.kind === "pipeline.gate.resolved" || e.kind === "pipeline.duration.projected")) {
      const ctx = runner.currentContext();
      if (ctx) {
        void ctx.heartbeat({ event: e.kind, ...(e.gate ? { gate: e.gate } : {}) }).catch((err) => {
          console.error(`[archive] heartbeat 写入失败: ${(err as Error).message}`);
        });
      }
    }
    await gatewayAppend(getGatewayPool(), { ...scope, actor: { ...WORKER_ACTOR } }, {
      who: { ...WORKER_ACTOR },
      context: {
        tenant_id: scope.tenantId, workspace_id: scope.workspaceId,
        time: new Date().toISOString(), channel: "inapp",
      },
      object: { type: "video_project", id: e.projectId },
      decision: {
        action: e.kind,
        after: { runId: e.runId ?? entry.runId, gate: e.gate ?? null, ...(e.payload ?? {}) },
      },
      rule_impact: [],
    });
  };

  const stageEvents: Array<{ gate:string; runId:string; attempt:number; startedAt:string; finishedAt:string; ms:number;
    status:"passed"|"rejected"|"error"|"not_applicable"; errorClass?:string }> = [];
  const onApproval: ApprovalCallback = async (req) => {
    const startedAt = new Date().toISOString();
    const t0 = performance.now();
    let status: (typeof stageEvents)[number]["status"] = "error";
    let errorClass: string | undefined;
    try {
      if (req.gate === "G6_PROMPT" || req.gate === "G7_FINAL") writing = false;
      reviewing++;
      const verdict = await decideGate(req);
      status = !verdict.approved ? "rejected" : gateProofs.get(req.gate)?.status === "not_applicable" ? "not_applicable" : "passed";
      return verdict;
    } catch (error) {
      errorClass = classifyError(error instanceof Error ? error : new Error(String(error)));
      throw error;
    } finally {
      reviewing--;
      const event = { gate:req.gate, runId:entry.runId, attempt:stageRef.attempt, startedAt, finishedAt:new Date().toISOString(),
        ms:Math.ceil(performance.now()-t0), status, ...(errorClass ? { errorClass } : {}) };
      stageEvents.push(event);
      try { await archive.appendJsonl("events.jsonl", {kind:"gate.timing", ...event}); }
      catch (failure) { console.warn("[gate.timing] 无法记录阶段用时", failure instanceof Error ? failure.message : String(failure)); }
    }
  };
  const decideGate: ApprovalCallback = async (req) => {
    // ApprovalCallback.gate 声明为 string，但适配层（studio.ts）保证已 resolveGate 过，运行时为 GateKey
    const gate = req.gate as GateKey;
    if (insight && (gateProofs.has(gate) || startedReviews.has(gate))) {
      if (gate === "G5_PORTRAIT" && gateProofs.get(gate)?.status === "not_applicable"
        && selectedBuiltinCharacters.mode === "none" && !portraitOptions.enabled) {
        return { approved: true, reason: "no-characters-or-products", suggestions: [] };
      }
      throw new Error("G3_RESUME_REPEAT_GATE:" + gate);
    }
    if (narrativeGateResume && gateProofs.has(gate)) {
      throw new Error(narrativeGateShort(narrativeGateResume.resumeGate) + "_RESUME_REPEAT_GATE:" + gate);
    }
    if (input.isMarketing) startedReviews.add(gate);
    if (gate === "G1_DOSSIER") shadowObserver?.observeGate(gate);
    if (gate === "G5_PORTRAIT" && selectedBuiltinCharacters.mode === "none" && !portraitOptions.enabled) {
      gateProofs.set(gate, {
        gate,
        approved: true,
        status: "not_applicable",
        via: "deterministic",
        degraded: false,
        model: null,
        evidence: [],
        basis: "no-characters-or-products",
        ...(g5Resume ? { supersedesDecisionId: g5Resume.failure.decisionId } : {}),
      });
      return { approved: true, reason: "no-characters-or-products", suggestions: [] };
    }
    const gateObj = gateObjectOf(gate, req.vendorType);
    const objectId = gate === "G7_FINAL" ? input.projectId : `${input.projectId}:${gate.toLowerCase()}`;
    if (gate === "G5_PORTRAIT" && portraitOptions.enabled && portraitOptions.archivedCharactersOnly && portraitOptions.archivedCharacters) {
      try {
        const reuse = acceptPortraitArchiveReuse({ workDir: runWorkDir, projectId: input.projectId,
          stage: completedVendorResult?.stages?.portraitStudio,
          manifest: { path: portraitOptions.archivedCharacters.manifestPath, sha256: portraitOptions.archivedCharacters.manifestSha256 } });
        const evidence = portraitReuseEvidence(reuse);
        const proof = { gate, approved: true, status: "passed", via: "archive-reuse-acceptance", degraded: false,
          model: null, evidence, archiveReuse: reuse,
          ...(g5Resume ? { supersedesDecisionId: g5Resume.failure.decisionId } : {}) };
        await gatewayAppend(getGatewayPool(), { ...scope, actor: { ...WORKER_ACTOR } }, {
          who: { ...WORKER_ACTOR }, context: { tenant_id: scope.tenantId, workspace_id: scope.workspaceId,
            time: new Date().toISOString(), channel: "inapp" },
          object: { type: gateObj.type, id: objectId }, decision: { action: gateObj.action,
            after: withGateLedger({ vendorType: req.vendorType, runId: entry.runId, title: req.title, ...proof },
              buildServerGateRecord({ gate, vendorType: req.vendorType, projectId: input.projectId, runId: entry.runId,
                approved: true, verdict: { approved: true, via: proof.via, degraded: false,
                  reason: realArchive
                    ? "本任务获本人授权，仅供 HappyWan 视频参考。已选参考与当前项目复制图逐字节一致，未进行供应商身份认证。"
                    : "本任务明确选择既有合成角色；四角度、来源、选择快照与当前复制图逐字节一致" }, producerMode: PRODUCER_MODE })),
            basis: ["仅消费本次明确选定既有角色的复用授权，不是新定妆照人工审批、模型图像评审或历史生成证明"] }, rule_impact: [],
        });
        gateProofs.set(gate, proof);
        return { approved: true, reason: "archive-reuse-acceptance", suggestions: [] };
      } catch (error) {
        const reason = `portrait-reuse-evidence-failed：${error instanceof Error ? error.message : String(error)}`;
        gateProofs.set(gate, { gate, approved: false, status: "failed", via: "archive-reuse-acceptance", degraded: false, model: null, evidence: [], reason,
          ...(g5Resume ? { supersedesDecisionId: g5Resume.failure.decisionId } : {}) });
        return { approved: false, reason, suggestions: [], fatal: "portrait_evidence_missing" };
      }
    }
    /**
     * Every video production gate now runs deterministic checks first and then
     * a versioned system policy. A human approval row or pending_review state is
     * not created here. The policy is fail-closed when any mandatory control is
     * missing, stale or blocked.
     */
    if (AUTO_GATES.has(gate)) {
      const producerStage = GATE_PRODUCER_STAGE[gate] ?? "script";
      let producerVerdict: Awaited<ReturnType<typeof reviewStage>> | null = null;
      const gateDirectory = checkpoint ? path.relative(path.join(runWorkDir, "gates"), checkpoint.continuationDir)
        : path.join(input.projectId, `attempt-${stageRef.attempt}`);
      const artifact = writeGateArtifact(runWorkDir, gateDirectory, gate, req.contentMd ?? "");
      const currentArtifact: ProducerArtifact = { path: artifact.path, kind: "text", note: req.title,
        ...(marketingGateEvidence ? { expectedSha256: renderSha256(req.contentMd ?? "") } : {}) };
      const gateCheckContent = gate === "G2_THEME" && marketingGateEvidence ? req.themeDraft ?? req.contentMd : req.contentMd;
      const portrait = gate === "G5_PORTRAIT" ? portraitGateEvidence({ workDir: runWorkDir, projectId: input.projectId,
        stage: completedVendorResult?.stages?.portraitStudio,
        scriptReport: (completedVendorResult?.stages?.scriptEngine as { report?: unknown } | undefined)?.report }) : null;
      const baseChecks: DeterministicCheck[] = portrait?.notApplicable
        ? [{
            id: "portrait-applicability",
            status: "not_applicable" as const,
            pass: false,
            hard: true,
            detail: "本次剧本结构 characters_count=0 且 PortraitStudio 无角色/商品任务",
          }]
        : [...(portrait?.deterministic ?? gateDeterministicChecks(gate, gateCheckContent ?? ""))];
      const marketingReview = marketingGateEvidence?.forReview(gate, currentArtifact);
      const supplement = controls && gate === "G4_PRD" ? JSON.stringify(controls) : undefined;
      const controlArtifact: ProducerArtifact | undefined = supplement ? {
        path: writeGateArtifact(runWorkDir, gateDirectory, "G4_CONTROL", supplement).path,
        kind: "text", expectedSha256: renderSha256(supplement), note: "本次逐镜精控草稿，核对原始要求和分镜设计，不提供事实或授权"
      } : undefined;
      const startedReview = performance.now();
      let receipt: ReturnType<typeof controlReceipt> | undefined;
      const structuredPromptPackage = Array.isArray(req.structuredArtifact)
        ? req.structuredArtifact.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
        : null;
      const archive = portraitOptions.enabled && portraitOptions.archivedCharactersOnly ? portraitOptions.archivedCharacters : undefined;
      const archiveCopies = archive && (gate === "G6_PROMPT" || gate === "G7_FINAL")
        && promptContractMode !== "off" && structuredPromptPackage?.length
        ? readCurrentPortraitArchiveCopies({ workDir: runWorkDir, projectId: input.projectId,
          manifest: { path: archive.manifestPath, sha256: archive.manifestSha256 } })
        : undefined;
      let promptQualityEvidence: ReturnType<typeof writePromptQualityEvidence> | null = null;
      let promptQualityEvidenceFiles: Array<{ path: string; sha256: string; scope: "complete-text" }> = [];
      let promptQualityChecks: AutoApprovalCheck[] = [];
      let promptCheckpoint: G6CheckpointReceipt | undefined;
      let promptQualityForGate: PromptQualityResult | null = null;
      if (gate === "G6_PROMPT" && promptContractMode !== "off") {
        if (!structuredPromptPackage || structuredPromptPackage.length === 0) {
          baseChecks.push({
            id: "prompt-package-present",
            pass: false,
            hard: promptContractMode === "enforce",
            detail: "G6 缺少原始结构化镜头包，不能解析 Markdown 报告替代字段合同",
          });
        } else if (!promptContractModel || !semanticQualityReviewer) {
          baseChecks.push({
            id: "prompt-contract-runtime-present",
            pass: false,
            hard: promptContractMode === "enforce",
            detail: "G6 提示词合同缺少模型能力卡或语义评审器",
          });
        } else {
          const approvedProductionPlan = approvedProductionPlanFor(structuredPromptPackage);
          // Only pass explicitly labelled review hints within this attempt.
          // They can trigger verification, never confer authority on a fact.
          const realityHints = ["G3_INSIGHT", "G4_PRD"].flatMap(stage => {
            const proof = gateProofs.get(stage);
            if (!proof?.approved || !Array.isArray(proof.advisories)) return [];
            return proof.advisories.filter((line): line is string => typeof line === "string" && /^常识检查/u.test(line.trim()))
              .slice(0, 8).map(line => ({ stage, note: line.trim().slice(0, 320) }));
          });
          if (controls && gateProofs.get("G4_PRD")?.controlPlanSha256 !== sha256Json(controls)) {
            throw new Error("CONTROL_G4_PROOF_MISMATCH");
          }
          const projected = controls ? projectControlSources(controls, structuredPromptPackage,
            jsonRecord(brief?.productionRequirements)?.titleCard as boolean | undefined) : undefined;
          const packageShots = (projected?.map(row => row.source) ?? structuredPromptPackage).map((source) => ({
            source: {
              ...source,
              shotId: String(source.shotId ?? source.shot_id ?? ""),
            },
            compile: promptCompileOptionsFor(runInput.metadata, promptContractModel, runWorkDir,
              path.join(runWorkDir, "characters", input.projectId), source, input.isMarketing, archiveCopies, promptContractMode === "enforce"),
          }));
          if (projected) packageShots.forEach((item, i) => {
            item.compile = controlledCompile(item.compile, projected[i]!.required);
          });
          if (realArchive) {
            if (!archiveCopies) throw new Error("PORTRAIT_REUSE_UNVERIFIED: G6 缺少真人复制证据");
            verifyRealPortraitPromptShots(archiveCopies, packageShots, runWorkDir);
            if ((!checkpoint || narrativeGateResume) && !input.isMarketing && promptContractMode === "enforce") {
              promptCheckpoint = saveG6Checkpoint({ ...scope, projectId: input.projectId, runId: entry.runId,
                attempt: stageRef.attempt, workDir: runWorkDir, manifest: archiveCopies.manifest,
                shots: packageShots.map(item => item.source) });
            }
          }
          if (inbox && !scenePin) {
            scenePin = await awaitSceneManifest(inbox, {
              ...scope, projectId: input.projectId, modelId: promptContractModel.id,
              aspectRatio: packageShots[0]!.compile.delivery.aspectRatio,
              shots: packageShots.map(item => item.source),
            }, {
              timeoutMs: Math.min(APPROVAL_TIMEOUT_MS, sceneDeadline - Date.now()), aborted: () => entry.aborted,
              heartbeat: async () => {
                await runner?.currentContext()?.heartbeat({ event: "scene.selection.requested", gate });
              },
            });
          }
          attachSceneBindings(scenePin, { ...scope, projectId: input.projectId }, packageShots);
          const priorGate = checkpoint?.gates.find(proof => proof.gate === "G6_PROMPT" && proof.approved === false);
          if (g6Resume) {
            if (!priorGate?.promptCheckpoint) throw new Error("G6_RESUME_MISSING_CHECKPOINT");
            promptCheckpoint = structuredClone(priorGate.promptCheckpoint) as G6CheckpointReceipt;
          }
          promptQualityForGate = await evaluatePromptPackage({
            ...(priorGate ? { previousReview: bindPriorPromptReview(priorGate, entry.runId) } : {}),
            mode: promptContractMode === "enforce" ? "enforce" : "shadow",
            projectId: input.projectId,
            runId: entry.runId,
            stageRunId: `${entry.runId}:g6`,
            revision: Math.max(1, stageRef.attempt),
            shots: packageShots,
            ...(promptContractMode === "enforce" ? { maxFinalPromptChars: fieldSpec().lengths.hardMax } : {}),
            reviewer: semanticQualityReviewer,
            upstreamContext: {
              ...(transport ? { runId: entry.runId } : {}),
              pipelineKind,
              intent: input.intent,
              brief: runInput.metadata?.brief ?? null,
              ...(realityHints.length ? { realityHints } : {}),
              ...(background ? { regionalBackground: background } : {}),
              ...(approvedProductionPlan ? { approvedProductionPlan } : {}),
            },
          });
          if (approvedProductionPlan) {
            const currentPlan = approvedProductionPlanFor(structuredPromptPackage);
            const expectedPlanSha256 = sha256Json(approvedProductionPlan);
            if (!currentPlan || sha256Json(currentPlan) !== expectedPlanSha256
              || promptQualityForGate?.approvedProductionPlanSha256 !== expectedPlanSha256) {
              throw new Error("G6_APPROVED_PRODUCTION_PLAN_UNVERIFIED: 评审使用的计划或 G4 原件发生变化");
            }
            reviewedG4ArtifactSha256 = approvedProductionPlan.g4ArtifactSha256;
          }
          if (controls && promptQualityForGate.status === "passed") {
            receipt = controlReceipt(controls, promptQualityForGate.shotContracts.map(item => item.contract));
          }
          promptQualityRef.current = promptQualityForGate;
          entry.promptQuality = promptQualityRunProjection(promptQualityForGate);
          promptQualityEvidence = writePromptQualityEvidence(
            path.join(path.dirname(artifact.path), "prompt-quality"),
            promptQualityForGate,
          );
          const qualityEvidence = [
            ...promptQualityEvidence.contracts.map((item) => ({ path: item.path, sha256: item.sha256, scope: "complete-text" as const })),
            { path: promptQualityEvidence.semanticReportPath, sha256: promptQualityEvidence.sha256.semanticReport, scope: "complete-text" as const },
            { path: promptQualityEvidence.decisionPath, sha256: promptQualityEvidence.sha256.decision, scope: "complete-text" as const },
            ...(promptQualityEvidence.repairPlanPath && promptQualityEvidence.sha256.repairPlan
              ? [{ path: promptQualityEvidence.repairPlanPath, sha256: promptQualityEvidence.sha256.repairPlan, scope: "complete-text" as const }] : []),
            ...(promptQualityEvidence.repairAttemptPath && promptQualityEvidence.sha256.repairAttempt
              ? [{ path: promptQualityEvidence.repairAttemptPath, sha256: promptQualityEvidence.sha256.repairAttempt, scope: "complete-text" as const }] : []),
          ];
          promptQualityEvidenceFiles = qualityEvidence;
          if (promptContractMode === "enforce") {
            promptQualityChecks = promptQualityAutoChecks(promptQualityForGate);
            // A rejected marketing package is never handed to rendering. Its post-review
            // copy still needs the actual fields so the next repair can keep valid shots.
            if (promptQualityForGate.status === "passed" || (input.isMarketing && !portraitOptions.enabled
              && selectedBuiltinCharacters.mode === "none" && jsonRecord(runInput.metadata?.brief)?.segmentContract === undefined)) {
              const patched = new Map(promptQualityForGate.shotContracts.map((item) => [item.shotId, item]));
              for (const target of structuredPromptPackage) {
                const item = patched.get(String(target.shotId ?? target.shot_id ?? ""));
                if (!item || (promptQualityForGate.status !== "passed" && item.hardErrors.length)) continue;
                target.fields = structuredClone(item.source.fields);
                target.prompt = item.contract.prompt;
                target.promptCharCount = item.contract.prompt.length;
              }
            }
            producerVerdict = {
              stage: producerStage,
              status: promptQualityForGate.status === "passed" ? "passed" : "failed",
              approved: promptQualityForGate.status === "passed",
              score: promptQualityForGate.status === "passed" ? 100 : 0,
              hardFailures: promptQualityForGate.findings.map((finding) => `${finding.shotId}/${finding.code}`),
              issues: promptQualityForGate.findings.map((finding) => finding.detail),
              suggestions: promptQualityForGate.findings.filter((finding) => finding.repairClass === "semantic").map((finding) => finding.detail),
              rerun: false,
              via: "llm",
              model: promptQualityForGate.decision.reviewer.model ?? semanticQualityReviewer.model,
              ms: Math.ceil(performance.now() - startedReview),
              reason: promptQualityForGate.status,
              degraded: false,
              evidence: qualityEvidence,
            };
          }
        }
      }
      let renderEligibilityEvidence: { path: string; sha256: string; eligible: boolean; reasons: string[] } | null = null;
      if (gate === "G7_FINAL" && promptContractMode !== "off") {
        const prior = gateProofs.get("G6_PROMPT")?.promptContract as PromptContractSummary[] | undefined;
        if (!prior || !structuredPromptPackage || !promptContractModel) {
          baseChecks.push({
            id: "g6-prompt-contract-present",
            pass: false,
            hard: promptContractMode === "enforce",
            detail: "G7 找不到当前 G6 字段合同或原始镜头包，不能只凭预生产报告放行",
          });
        } else {
          const approvedProductionPlan = approvedProductionPlanFor(structuredPromptPackage);
          const approvedProductionPlanSha256 = approvedProductionPlan ? sha256Json(approvedProductionPlan) : undefined;
          if (usesApprovedProductionPlan && (!reviewedG4ArtifactSha256
            || approvedProductionPlan?.g4ArtifactSha256 !== reviewedG4ArtifactSha256
            || approvedProductionPlanSha256 !== currentPromptQuality()?.approvedProductionPlanSha256)) {
            throw new Error("G6_APPROVED_PRODUCTION_PLAN_UNVERIFIED: G7 缺少与 G6 评审一致的当前 G4 原件和动作计划");
          }
          const currentShots = structuredPromptPackage.map((source) => ({
            source: { ...source, shotId: String(source.shotId ?? source.shot_id ?? "") },
            compile: promptCompileOptionsFor(runInput.metadata, promptContractModel, runWorkDir,
              path.join(runWorkDir, "characters", input.projectId), source, false, archiveCopies, promptContractMode === "enforce"),
          }));
          if (realArchive) {
            if (!archiveCopies) throw new Error("PORTRAIT_REUSE_UNVERIFIED: G7 缺少真人复制证据");
            verifyRealPortraitPromptShots(archiveCopies, currentShots, runWorkDir);
          }
          attachSceneBindings(scenePin, { ...scope, projectId: input.projectId }, currentShots);
          const currentness = verifyCurrentPromptContracts({
            shots: currentShots,
            ...(promptContractMode === "enforce" ? { maxFinalPromptChars: fieldSpec().lengths.hardMax } : {}),
          }, prior, legacyPromptOrder(gateProofs.get("G6_PROMPT")));
          if (controls && currentness.valid) {
            receipt = controlReceipt(controls, currentness.contracts);
            if (gateProofs.get("G6_PROMPT")?.controlReceiptSha256 !== sha256Json(receipt)) {
              throw new Error("CONTROL_G7_PROOF_MISMATCH");
            }
          }
          // Vendor PipelineGuard consumes the assigned prompt, not a fresh compile.
          // Require both representations to match before recording an eligible G7.
          const assignedPrompts = new Map(structuredPromptPackage.map((shot) => [String(shot.shotId ?? shot.shot_id ?? ""), shot.prompt]));
          const assignedDrift = promptContractMode === "enforce" ? currentness.contracts
            .filter((contract) => assignedPrompts.get(contract.shotId) !== contract.prompt)
            .map(({ shotId }) => `FINAL_ASSIGNED_PROMPT_DRIFT:${shotId}`) : [];
          const reasons = [...currentness.reasons, ...assignedDrift];
          const current = currentness.valid && assignedDrift.length === 0;
          if (current && insight?.resumeGate === "G7_FINAL") {
            // Verified ledger evidence supplies the decision. Never synthesize a new verdict.
            const gate6 = gateProofs.get("G6_PROMPT");
            const accepted = jsonRecord(gate6?.promptQuality);
            const entries = jsonRecord(accepted?.evidence)?.contracts;
            if (!gate6?.approved || !accepted || accepted.g6Eligible !== true || accepted.renderEligible !== false
              || accepted.status !== "passed" || accepted.mode !== "enforce" || accepted.decisionId !== gate6.decisionId
              || typeof accepted.decisionId !== "string" || typeof accepted.schemaVersion !== "string"
              || !Array.isArray(entries) || entries.length !== structuredPromptPackage.length) {
              throw new Error("G7_RESUME_G6_BINDING");
            }
            const shotContracts = entries.map(({ contract }, i) => {
              const source = structuredPromptPackage[i]!;
              if (contract.shotId !== (source.shotId ?? source.shot_id) || contract.prompt !== source.prompt
                || !currentness.contracts.some(c => c.shotId === contract.shotId && c.requestSha256 === contract.requestSha256
                  && c.promptSha256 === contract.promptSha256 && c.fieldsSha256 === contract.fieldsSha256)) {
                throw new Error("G7_RESUME_G6_CONTRACT");
              }
              return { contract, source: structuredClone(source) };
            });
            promptQualityRef.current = { mode: accepted.mode, status: accepted.status, g6Eligible: true, renderEligible: false,
              schemaVersion: accepted.schemaVersion as HandoffQuality["schemaVersion"], decision: { id: accepted.decisionId }, shotContracts };
          }
          const eligibility = {
            schemaVersion: "workloom.video-render-eligibility/v2",
            projectId: input.projectId,
            runId: entry.runId,
            attempt: stageRef.attempt,
            g6DecisionId: gateProofs.get("G6_PROMPT") ? String(gateProofs.get("G6_PROMPT")!.decisionId ?? "") : "",
            ...(approvedProductionPlanSha256 ? { approvedProductionPlanSha256 } : {}),
            promptContracts: prior,
            current,
            eligible: current,
            reasons,
          };
          const eligibilityPath = path.join(path.dirname(artifact.path), "render-eligibility.json");
          const body = JSON.stringify(eligibility, null, 2);
          writeFileSync(eligibilityPath, body, "utf8");
          renderEligibilityEvidence = {
            path: eligibilityPath,
            sha256: renderSha256(body),
            eligible: current,
            reasons,
          };
          baseChecks.push({
            id: "g6-contract-current",
            pass: current,
            hard: promptContractMode === "enforce",
            detail: current ? "G6 字段/提示词/请求哈希与当前镜头包一致"
              : `G6 合同漂移：${reasons.join(",")}`,
          });
        }
      }
      const promptQualityEnforced = gate === "G6_PROMPT"
        && promptContractMode === "enforce"
        && promptQualityForGate !== null;
      const g7PromptEnforced = gate === "G7_FINAL"
        && promptContractMode === "enforce"
        && renderEligibilityEvidence !== null;
      if (PRODUCER_MODE === "review" && !promptQualityEnforced && !g7PromptEnforced) {
        if (portrait?.notApplicable) {
          producerVerdict = {
            stage: "keyframe", status: "not_applicable", approved: true, score: 100, hardFailures: [], issues: [], suggestions: [],
            rerun: false, via: "deterministic", ms: 0, reason: "no-characters-or-products", degraded: false, evidence: [],
          };
        } else if (portrait?.deterministic.some((check) => check.hard === true && check.pass === false)) {
          producerVerdict = {
            stage: "keyframe",
            status: "failed",
            approved: false,
            score: 0,
            hardFailures: portrait.deterministic.filter((check) => check.hard === true && check.pass === false).map((check) => check.detail),
            issues: [],
            suggestions: [],
            rerun: false,
            via: "deterministic",
            ms: 0,
            reason: portrait.deterministic.filter((check) => check.hard === true && check.pass === false).map((check) => check.detail).join("；"),
            degraded: false,
            evidence: [],
          };
        } else {
          producerVerdict = await reviewStage({
            requireVerifiedReceipt: Boolean(insight) || Boolean(narrativeGateResume)
              || resumableMarketing && studioConfig.deferRender === true,
            stage: producerStage,
            projectId: input.projectId,
            artifacts: [currentArtifact, ...(controlArtifact ? [controlArtifact] : []), ...(marketingReview?.artifacts ?? []), ...(portrait?.artifacts ?? [])],
            deterministic: [...baseChecks, ...(marketingReview?.deterministic ?? [])],
            ...(marketingReview ? { requiredCheckIds: marketingReview.requiredCheckIds } : {}),
            rubric: [
              ...((GATE_RUBRIC[gate] ?? []) as string[]),
              ...(controlArtifact ? ["逐镜比对精控附件、客户原话和本稿的镜序、主体、人物、台词、动作顺序、镜长和视听要求。冲突或遗漏必须退修，附件不能代替事实依据。"] : []),
              ...(marketingReview?.rubric ?? []),
              ...(background && marketingReview ? [
                "本轮附件包含受限的非商品背景和研究索引。独立核对原文、出处、适用对象和客户用途。引用地方文化、教育或使用背景不能据此推定商品属性、批次或交付保证。",
                "先区分客户原句与中间稿的创作建议。客户明确需要真实实物、具体造型或指定素材时必须逐项核验。客户未要求实拍时，核查原创示意是否清楚可信、符合已审动作，不得虚构客户同意或把中间稿的美术选择当成客户授权。",
                "逐项区分资料搜集要求和实际出镜要求。只作研究时按档案索引核实搜集结果，仍禁止把无权外发的素材用于生成。如要求真实素材出镜，核对实际授权。",
                "以当前修订稿为审核对象，附录的旧退修意见和编导建议均非本次完成证明。修订稿中仍存在的冲突应逐项指出。",
              ] : []),
              `门内容全长 ${artifact.chars} 字，已随附件送审；摘录（供定位，不是全文）：${(req.contentMd ?? "").slice(0, 600)}`
            ],
            context: { gate, vendorType: req.vendorType, runId: entry.runId, contentChars: (req.contentMd ?? "").length,
              ...(marketingReview ? { marketingFactsAuthority: marketingReview.context } : {}) },
            // 内部准备门默认 fail-closed：评审模型不可用即打回，不静默放行
            allowFallbackApprove: (process.env.HR_PRODUCER_FALLBACK_APPROVE ?? "0") === "1",
            log: (line) => console.log(line)
          });
          if (controlArtifact && producerVerdict.approved && !producerVerdict.evidence?.some(e =>
            e.path === controlArtifact.path && e.scope === "complete-text" && e.sha256 === controlArtifact.expectedSha256)) {
            throw new Error("CONTROL_G4_PROOF_MISSING");
          }
          if (marketingReview && marketingGateEvidence) producerVerdict = marketingGateEvidence.verifyReview(marketingReview, producerVerdict);
        }
      }
      if (g7PromptEnforced && renderEligibilityEvidence) {
        producerVerdict = {
          stage: producerStage,
          status: renderEligibilityEvidence.eligible ? "passed" : "failed",
          approved: renderEligibilityEvidence.eligible,
          score: renderEligibilityEvidence.eligible ? 100 : 0,
          hardFailures: renderEligibilityEvidence.eligible ? [] : renderEligibilityEvidence.reasons,
          issues: [],
          suggestions: [],
          rerun: false,
          via: "deterministic",
          ms: Math.ceil(performance.now() - startedReview),
          reason: renderEligibilityEvidence.eligible ? "G6 contract hashes remain current" : renderEligibilityEvidence.reasons.join("；"),
          degraded: false,
          evidence: [{ path: renderEligibilityEvidence.path, sha256: renderEligibilityEvidence.sha256, scope: "complete-text" }],
        };
      }
      // A semantic verdict has its own check. It cannot relabel a measured length or a verified digest.
      const deterministicStatus = (check: DeterministicCheck): AutoApprovalCheck["status"] => individualCheckStatus(check);
      const deterministicChecks: AutoApprovalCheck[] = [
        ...baseChecks.filter((check) => check.hard !== false).map((check) => ({
          id: check.id,
          category: "deterministic" as const,
          status: deterministicStatus(check),
          detail: check.detail,
          evidenceRef: currentArtifact.path,
          repairClass: deterministicStatus(check) === "failed" ? "local_patch" as const : undefined,
        })),
        ...(marketingReview?.deterministic ?? []).filter((check) => check.hard !== false).map((check) => ({
          id: check.id,
          category: "deterministic" as const,
          status: deterministicStatus(check),
          detail: check.detail,
          evidenceRef: currentArtifact.path,
          repairClass: deterministicStatus(check) === "failed" ? "local_patch" as const : undefined,
        })),
        ...promptQualityChecks,
      ];
      if (producerVerdict && !producerVerdict.approved && producerVerdict.status !== "not_applicable") {
        deterministicChecks.push({
          id: `producer-${producerStage}`,
          category: producerVerdict.via === "llm" ? "semantic" : "deterministic",
          status: "failed",
          detail: producerVerdict.reason,
          evidenceRef: currentArtifact.path,
          repairClass: producerVerdict.status === "failed" ? "local_patch" : "no_repair",
        });
      }
      if (deterministicChecks.length === 0) {
        deterministicChecks.push({
          id: "gate-content",
          category: "deterministic",
          status: "failed",
          detail: "门没有可核验的确定性证据",
          evidenceRef: currentArtifact.path,
          repairClass: "no_repair",
        });
      }
      const contentHash = renderSha256(req.contentMd ?? "");
      const auto = evaluateVideoSystemAutoApproval(systemAutoApprovalEnabled(), {
        gateKey: gate,
        action: gateObj.action,
        artifactSha256: contentHash,
        factHash: contentHash,
        expectedFactHash: contentHash,
        deterministicChecks,
        budget: {
          status: "not_applicable",
          detail: "this preproduction gate does not dispatch a paid provider request",
          evidenceRef: `gate:${gate}:budget`,
        },
        qualification: {
          status: "passed",
          detail: "the current gate artifact is the exact bytes evaluated by the policy",
          evidenceRef: `sha256:${contentHash}`,
        },
        permission: {
          status: "passed",
          detail: "current tenant/workspace worker scope is authorized for the video gate",
          evidenceRef: `${scope.tenantId}/${scope.workspaceId}`,
        },
        fence: {
          status: "passed",
          level: "review",
          detail: "the review-level video gate is convertible only after every mandatory check passes",
          evidenceRef: `fence:${gate}:${VIDEO_SYSTEM_AUTO_APPROVAL_POLICY.version}`,
          triggeredBy: [gate],
        },
        evidenceRefs: [{
          id: `gate:${gate}`,
          kind: "file",
          sha256: contentHash,
          ref: path.relative(runWorkDir, currentArtifact.path),
        }],
      });
      const approved = auto.outcome === "passed";
      /**
       * 门外账本字段（2026-09-25）：把平台门按 **step_key** 记账，与 CLI 运行时同一套口径。
       * 能一一对应的门（G5/G6/G7）在事件 payload 里带 `stepKey` 与规范化 `gateEvent`；
       * 未知/未映射门返回 null，payload 保持原样（**不猜映射**，审计一眼能看出"这个门没有 step_key"）。
       */
      const gateRecord = buildServerGateRecord({
        gate,
        vendorType: String(req.vendorType ?? ""),
        projectId: input.projectId,
        runId: entry.runId,
        approved,
        verdict: producerVerdict,
        producerMode: PRODUCER_MODE
      });
      const autoClient = await getAppPool().connect();
      try {
        await autoClient.query("BEGIN");
        await autoClient.query("SELECT set_config('app.workspace_id', $1, true)", [scope.workspaceId]);
        await autoClient.query("SELECT set_config('app.tenant_id', $1, true)", [scope.tenantId]);
        await gatewayAppendOnClient(autoClient, { ...scope, actor: { id: "system", type: "system" } }, {
          who: { id: "system", type: "system" },
          context: {
            tenant_id: scope.tenantId, workspace_id: scope.workspaceId,
            time: new Date().toISOString(), channel: "inapp",
          },
          object: { type: gateObj.type, id: objectId },
          decision: {
            action: "system-auto-approval",
            after: withGateLedger({
              gate: req.gate, vendorType: req.vendorType, runId: entry.runId, title: req.title,
              approved,
              outcome: auto.outcome,
              policyId: auto.receipt.policyId,
              policyVersion: auto.receipt.policyVersion,
              evidenceDigest: auto.receipt.evidenceDigest,
              checks: auto.checks,
              ...(producerVerdict
                ? {
                    score: producerVerdict.score, via: producerVerdict.via, model: producerVerdict.model ?? null,
                    degraded: producerVerdict.degraded, issues: producerVerdict.issues,
                    suggestions: producerVerdict.suggestions, reason: producerVerdict.reason,
                    ...(approved ? { advisories: producerVerdict.suggestions } : {}),
                  }
                : {}),
            }, gateRecord),
            basis: [
              `${auto.receipt.policyId}@${auto.receipt.policyVersion}: `
              + `deterministic/fact/budget/qualification/permission/fence -> ${auto.outcome}`,
            ],
          },
          rule_impact: auto.checks.map((check) => ({
            rule_id: check.id,
            version: auto.receipt.policyVersion,
            result: check.status === "passed" ? "pass" : check.status === "failed" ? "blocked" : "review",
          })),
        });
        await autoClient.query("COMMIT");
      } catch (err) {
        await autoClient.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        autoClient.release();
      }
      const gateProof: Record<string, unknown> = { ...(producerVerdict ?? {}),
        gate, approved, status: approved
          ? producerVerdict?.status === "not_applicable" ? "not_applicable" : "passed"
          : auto.outcome === "blocked" ? "blocked" : "failed",
        via: producerVerdict?.via ?? "deterministic", degraded: producerVerdict?.degraded ?? false,
        model: producerVerdict?.model ?? null,
        evidence: [...(producerVerdict?.evidence ?? []), ...promptQualityEvidenceFiles.filter((item) =>
          !(producerVerdict?.evidence ?? []).some((existing) => existing.path === item.path))],
        autoApproval: auto.receipt,
        ...(controls && gate === "G4_PRD" && approved ? {controlPlanSha256: sha256Json(controls)} : {}),
        ...(receipt ? {controlReceiptSha256: sha256Json(receipt)} : {}),
        ...(scenePin && (gate === "G6_PROMPT" || gate === "G7_FINAL") ? { sceneArchiveSha256: scenePin.sha256 } : {}),
        ...(g7Resume && gate === "G7_FINAL" ? { finalReviewResume: {
          serial: g7Resume.resumeSerial, limit: g7Resume.resumeLimit,
          sourceOutputSha256: g7Resume.failure.outputSha256, sourceDecisionId: g7Resume.failure.decisionId,
        } } : {}),
        ...(narrativeGateResume && gate === narrativeGateResume.resumeGate
          ? { supersedesDecisionId: narrativeGateResume.failure.decisionId } : {}),
        ...(g5Resume && gate === "G5_PORTRAIT"
          ? { supersedesDecisionId: g5Resume.failure.decisionId } : {}),
        ...(gate === "G6_PROMPT" && promptQualityForGate ? {
          ...(promptCheckpoint ? { promptCheckpoint } : {}),
          ...((insight && insight.resumeGate === gate) || g6Resume ? { supersedesDecisionId: checkpoint!.failure.decisionId } : {}),
          decisionId: promptQualityForGate.decision.id,
          promptContract: promptContractSummary(promptQualityForGate.shotContracts.map((item) => item.contract)),
          promptQuality: {
            schemaVersion: promptQualityForGate.schemaVersion,
            mode: promptQualityForGate.mode,
            status: promptQualityForGate.status,
            checkedAt: promptQualityForGate.checkedAt,
            decisionId: promptQualityForGate.decision.id,
            g6Eligible: promptQualityForGate.g6Eligible,
            renderEligible: promptQualityForGate.renderEligible,
            evidence: promptQualityEvidence,
          },
        } : {}),
        ...(gate === "G7_FINAL" && renderEligibilityEvidence ? {
          renderEligibility: {
            schemaVersion: "workloom.video-render-eligibility/v2",
            eligible: renderEligibilityEvidence.eligible,
            path: renderEligibilityEvidence.path,
            sha256: renderEligibilityEvidence.sha256,
            reasons: renderEligibilityEvidence.reasons,
          },
          promptContract: gateProofs.get("G6_PROMPT")?.promptContract ?? null,
        } : {}),
        ...(approved && producerVerdict?.suggestions.length ? { advisories: producerVerdict.suggestions } : {}),
        ...(producerVerdict?.status === "not_applicable" ? { basis: producerVerdict.reason } : {}) };
      gateProofs.set(gate, gateProof);
      if (gate === "G6_PROMPT" && approved && promptCheckpoint && promptQualityForGate
        && structuredPromptPackage && archiveCopies) {
        // G6 may have repaired fields in place. Pin the reviewed cards to this
        // passed gate (not merely to the pre-review g6-checkpoint); a later G7
        // rejection can then re-review only G7 against exactly what G6 approved.
        gateProof.promptReviewedCheckpoint = saveG6ReviewedCheckpoint({
          tenantId: scope.tenantId, workspaceId: scope.workspaceId,
          projectId: input.projectId, runId: entry.runId, attempt: stageRef.attempt,
          workDir: runWorkDir, manifest: archiveCopies.manifest,
          shots: structuredPromptPackage,
          g6DecisionId: promptQualityForGate.decision.id,
          promptContractSha256: sha256Json(gateProof.promptContract),
          autoApprovalEvidenceDigest: auto.receipt.evidenceDigest,
          g6ReportSha256: auto.receipt.artifactSha256,
        });
      }
      return {
        approved,
        reason: `${auto.outcome}(${req.gate} · ${auto.receipt.policyId}@${auto.receipt.policyVersion})：`
          + auto.blockingChecks.map((check) => check.detail).join("；"),
        suggestions: approved ? [] : (producerVerdict?.suggestions ?? []),
        ...(approved && producerVerdict?.suggestions.length ? { advisories: producerVerdict.suggestions } : {}),
        fatal: approved ? undefined : auto.outcome === "repair" ? "system_auto_repair" : "system_auto_blocked",
      };
    }
    gateProofs.set(gate, {
      gate,
      approved: false,
      status: "blocked",
      via: "system-auto-approval",
      degraded: false,
      model: null,
      evidence: [],
      basis: `${gate} is not covered by the active video auto-approval policy`,
    });
    return { approved: false, reason: `system-auto-policy-missing(${gate})`, suggestions: [], fatal: "system_auto_blocked" };
  };

  let marketingDossierRoot: string | undefined;
  let marketingDossierRef: string | undefined;
  const studioConfig: StudioConfig = {
    llm,
    skillUsageRunId: entry.runId,
    workDir: runWorkDir,
    onApproval,
    onEvent,
    totalDeadlineMs: TOTAL_DEADLINE_MS,
    // 片型硬闸必须在 G8 之前审完整分镜，禁止 env 让 vendor 在审计前直接渲染。
    deferRender: controls || inbox || scenePin || realArchive || selectedScenePolicy.policy ? true : (process.env.HR_DEFER_RENDER ?? "1") !== "0",
    portraits: portraitOptions,
    /** 营销路由 → 情报五站真跑（叙事路由不装配，vendor 也不会进情报层） */
    dataMining: input.isMarketing ? undefined : dataMiningConfigFor(runInput.metadata, llm, scope.workspaceId),
    log: (line) => console.log(line),
  };

  // 异步执行：不阻塞 tRPC 响应；终态只写注册表投影（生命周期事件由 onEvent 落库）
  void runLogScopes.run(runLogKey, async () => {
    console.log(`[studio-worker] run 日志开始落盘：${path.join(WORK_DIR, "logs", `${input.projectId}.log`)}`);
    /**
     * 项目级执行者租约（规格书 §11：同一项目同一时刻只允许一个执行者，杜绝双写与重复烧额度）。
     * 会话级 advisory lock 持有到 run 结束；进程被 kill -9 → 连接断开 → 锁自动释放。
     */
    let activeLease: ProjectLease | null = heldLease ?? null;
    let detachStructuredLog: (() => void) | null = null;
    let projectMeta: Awaited<ReturnType<typeof readProjectMeta>> = null;
    try {
      activeLease ??= await acquireProjectLease(scope, input.projectId);
      if (!activeLease) {
        throw new Error(`项目 ${input.projectId} 已有执行者持有档案租约（不重复启动，避免双份烧额度）`);
      }
      projectMeta = await readProjectMeta(scope, input.projectId);
      if (!projectMeta) throw new Error(`PROJECT_NOT_FOUND: 项目 ${input.projectId} 不存在或不属于当前工作区`);
      if (projectMeta.kind !== pipelineKind) throw new Error("PIPELINE_KIND_MISMATCH：预生产管线与服务项目类型不一致");
      if (insight && realArchive) {
        verifyMarketingPortraitResume(insight, realArchive, portraitProject);
      } else if (realArchive) {
        mkdirSync(runWorkDir, { recursive: true, mode: 0o700 });
        bindRealPortraitProject(realArchive, portraitProject);
      }
      await archive.ensure({ kind: projectMeta.kind, title: projectMeta.title, createdAt: projectMeta.createdAt });
      // 既有项目补跑可能改用新的明确片型；manifest 保存当前决策，旧值留在追加事件中。
      let previousScenePolicy: unknown;
      await archive.updateManifest((manifest) => {
        if (!manifest) throw new Error(`项目 ${input.projectId} 制片档案 manifest 缺失`);
        const previous = manifest.routeMeta?.scenePolicy ?? null;
        if (JSON.stringify(previous) === JSON.stringify(selectedScenePolicy.decision)) return null;
        previousScenePolicy = previous;
        return { ...manifest, routeMeta: { ...(manifest.routeMeta ?? {}), scenePolicy: selectedScenePolicy.decision } };
      });
      if (previousScenePolicy !== undefined) {
        await archive.appendJsonl("events.jsonl", {
          kind: "scene-policy.route-changed", runId: entry.runId,
          previous: previousScenePolicy, current: selectedScenePolicy.decision,
        });
      }
      detachStructuredLog = attachStructuredLog(archive, {
        shouldCapture: () => runLogScopes.getStore() === runLogKey,
        currentStage: () => stageRef.name,
        currentAttempt: () => stageRef.attempt,
      });
      await archive.appendJsonl("events.jsonl", {
        kind: checkpoint ? "run.continued" : "run.started", runId: entry.runId, pipelineKind,
        ...(checkpoint ? { gate: insight?.resumeGate ?? g7Resume?.resumeGate ?? narrativeGateResume?.resumeGate ?? g5Resume?.resumeGate ?? "G6_PROMPT",
          attempt: checkpoint.attempt, sourceOutputSha256: checkpoint.failure.outputSha256 } : {}),
        threadId: projectMeta.threadId, intent: input.intent.slice(0, 200),
        scenePolicy: selectedScenePolicy.decision,
      });
      await gatewayAppend(getGatewayPool(), { ...scope, actor: { ...WORKER_ACTOR } }, {
        who: { ...WORKER_ACTOR },
        context: {
          tenant_id: scope.tenantId, workspace_id: scope.workspaceId,
          time: new Date().toISOString(), channel: "inapp",
        },
        object: { type: "video_project", id: input.projectId },
        decision: {
          action: "video.scene_policy.selected",
          after: { runId: entry.runId, ...selectedScenePolicy.decision },
          basis: ["原始需求与已安装片型知识条目在生成前确定性匹配；未命中仍留空选择证据"],
        },
        rule_impact: [],
      });
      /**
       * AI 监制打回 → **默认打回即停，不再自动重跑**（T-2026-1001-0007）。
       *
       * 为什么改：自动重跑会把"AI 认为不合适"直接变成"再花钱重出一遍"，
       * 真机上正是"打回 → 自动重跑（含重新出图）→ 再打回"的烧钱循环。
       * 现在 AI 监制只负责**把问题提前暴露**；打回即停并如实上报，是否重做由人决定。
       * 显式设 `VM_PRODUCER_RETRY=1`（或更大）才恢复旧的有上限自动重跑口径。
       *
       * 制片档案口径（T-2026-0926-0001）：每次重跑 = 新 attempt（`claimRun` 原子递增），
       * 「第几次尝试、耗时、错误分类」全部落盘，历史不丢。
       */
      const maxAttempts = checkpoint ? 1 : effectivePolicy.producerRetry.maxAttempts;
      const runOnce = async (): Promise<Awaited<ReturnType<VideoStudio["runPreproduction"]>>> => {
        const runnerStore = archive;
        // 档案 output 是给索引/交接包使用的摘要，不能取代 vendor 业务结果。
        // confirmations 决定打回重试，stages.dataMining 决定商品档案投影；两者必须完整保留。
        let rawResult: Awaited<ReturnType<VideoStudio["runPreproduction"]>> | undefined;
        await runner.run(
          "preproduction",
          {
            intent: runInput.intent, isMarketing: input.isMarketing ?? false, pipelineKind, scenePolicy: selectedScenePolicy.decision,
            resumeSnapshot: createPreproductionResumeSnapshot({
              scope: { ...scope, projectId: input.projectId, runId: entry.runId },
              projectCreatedAt: projectMeta?.createdAt ?? null,
              request: resumeRequest,
            }),
          },
          async (ctx) => {
            gateProofs.clear();
            startedReviews.clear();
            stageEvents.length = 0;
            modelCallOutcomes.length = 0;
            projectionFailure = undefined;
            promptQualityRef.current = null;
            entry.promptQuality = null;
            reviewedG4ArtifactSha256 = undefined;
            marketingGateEvidence?.reset(ctx.attempt);
            completedVendorResult = null;
            if (insight) {
              const ordered = ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"];
              const expected = ordered.slice(0, ordered.indexOf(insight.resumeGate));
              if (ctx.attempt !== insight.attempt || !ordered.includes(insight.resumeGate)) throw new Error("G3_RESUME_PREDECESSORS");
              let index = 0;
              for (const proof of insight.passedGates) {
                if (proof.approved !== true || gateProofs.has(String(proof.gate))) throw new Error("G3_RESUME_PREDECESSORS");
                if (proof.gate === "G5_PORTRAIT") {
                  if (!["G6_PROMPT", "G7_FINAL"].includes(insight.resumeGate) || proof.status !== "not_applicable"
                    || proof.basis !== "no-characters-or-products") throw new Error("G3_RESUME_PREDECESSORS");
                } else if (proof.gate !== expected[index++]) throw new Error("G3_RESUME_PREDECESSORS");
                if (proof.gate === "G4_PRD") {
                  const digest = jsonRecord(proof.autoApproval)?.artifactSha256;
                  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) throw new Error("G3_RESUME_PREDECESSORS");
                  reviewedG4ArtifactSha256 = digest;
                }
                gateProofs.set(String(proof.gate), proof);
                shadowObserver?.observeGate(String(proof.gate) as GateKey);
              }
              if (index !== expected.length) throw new Error("G3_RESUME_PREDECESSORS");
            } else if (g7Resume) {
              const order = ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT"];
              if (ctx.attempt !== g7Resume.attempt || g7Resume.gates.length !== 5
                || !order.every((key, i) => g7Resume.gates[i]?.gate === key)
                || g7Resume.gates[4]?.gate !== "G7_FINAL") throw new Error("G7_RESUME_PREDECESSORS");
              for (const key of order) {
                const proof = g7Resume.gates.find(item => item.gate === key);
                if (!proof || proof.approved !== true) throw new Error("G7_RESUME_PREDECESSORS");
                gateProofs.set(key, proof);
              }
              if (gateProofs.size !== 4 || canonicalRenderJson(gateProofs.get("G6_PROMPT")) !== canonicalRenderJson(g7Resume.g6)) {
                throw new Error("G7_RESUME_PREDECESSORS");
              }
              // G6 is never re-run. Restore the approved quality view it left
              // behind so the existing handoff checks can read the same contract.
              promptQualityRef.current = g7Resume.promptQuality;
            } else if (narrativeGateResume) {
              const gateOrder: string[] = ["G2_THEME", "G3_INSIGHT", "G4_PRD"];
              const gateIndex = gateOrder.indexOf(narrativeGateResume.resumeGate);
              if (gateIndex < 0 || ctx.attempt !== narrativeGateResume.attempt
                || narrativeGateResume.gates.length !== gateIndex + 1
                || !gateOrder.slice(0, gateIndex).every((key, i) => narrativeGateResume.gates[i]?.gate === key
                  && narrativeGateResume.gates[i]?.approved === true)
                || narrativeGateResume.gates[gateIndex]?.gate !== narrativeGateResume.resumeGate
                || narrativeGateResume.gates[gateIndex]?.approved !== false
                || narrativeGateResume.passedGates.length !== gateIndex
                || narrativeGateResume.passedGates.some((proof, i) =>
                  proof?.gate !== gateOrder[i] || proof?.approved !== true)) {
                throw new Error(narrativeGateShort(narrativeGateResume.resumeGate) + "_RESUME_PREDECESSORS");
              }
              for (const proof of narrativeGateResume.passedGates) gateProofs.set(String(proof.gate), proof);
              if (gateProofs.size !== gateIndex) throw new Error("G2_RESUME_PREDECESSORS");
            } else if (g5Resume) {
              if (ctx.attempt !== g5Resume.attempt || !g5Resume.passedGates.length
                || g5Resume.gates.length !== g5Resume.passedGates.length + 1
                || g5Resume.gates[g5Resume.gates.length - 1]?.gate !== "G5_PORTRAIT") {
                throw new Error("G5_RESUME_PREDECESSORS");
              }
              for (const proof of g5Resume.passedGates) {
                if (proof?.approved !== true || gateProofs.has(String(proof.gate))) throw new Error("G5_RESUME_PREDECESSORS");
                gateProofs.set(String(proof.gate), proof);
              }
              if (gateProofs.size !== g5Resume.passedGates.length) throw new Error("G5_RESUME_PREDECESSORS");
              if (g5Resume.promptQuality) promptQualityRef.current = g5Resume.promptQuality;
              if (g5Resume.pipelineKind === "marketing") reviewedG4ArtifactSha256 =
                jsonRecord(g5Resume.gates.find(proof => proof.gate === "G4_PRD")?.autoApproval)?.artifactSha256 as string | undefined;
            } else if (checkpoint) {
              for (const proof of checkpoint.gates) {
                if (["G2_THEME", "G3_INSIGHT", "G4_PRD"].includes(String(proof.gate))) gateProofs.set(String(proof.gate), proof);
              }
              if (gateProofs.size !== 3 || ctx.attempt !== checkpoint.attempt) throw new Error("G6_RESUME_PREDECESSORS");
            }
            const narrativeDraft = checkpoint ? null : await selectNarrativeDraft({
              app: getAppPool(), scope: { tenantId: scope.tenantId, workspaceId: scope.workspaceId },
              projectId: input.projectId, workDir: WORK_DIR,
              projectCreatedAt: projectMeta?.createdAt ?? null, currentAttempt: ctx.attempt,
              resumeRequest, resolvedMetadata,
            }, pipelineKind === "narrative" && !selectedScenePolicy.policy && !portraitOptions.enabled
              && selectedBuiltinCharacters.mode === "none" && promptContractMode === "enforce"
              && promptContractModel?.id === "happywan" && maxAttempts === 1 && studioConfig.deferRender === true
              && PRODUCER_MODE === "review" && process.env.HR_PRODUCER_FALLBACK_APPROVE !== "1");
            /**
             * 断点快照（真机发现的方案缺陷修复，T-2026-0926-0001 留痕）：
             * vendor 在 Phase checkpoint 指纹不匹配时会**删除**自己的 checkpoint
             * （production-engine.js#_loadLatestCheckpoint），"曾经有断点但恢复没命中"这段证据
             * 会被重跑就地销毁。开跑前先只读快照进档案，供恢复对账与工程发现。
             */
            const preCheckpoints = checkpoint ? { files: 0, bytes: 0 } : await runnerStore
              .snapshotExternalDir(
                path.resolve(runWorkDir, "checkpoints", input.projectId),
                `checkpoints/attempt-${ctx.attempt}-before`,
                { filter: (name) => name.endsWith(".json") },
              )
              .catch((err) => {
                console.error(`[archive] 断点快照失败（继续执行）: ${(err as Error).message}`);
                return { files: 0, bytes: 0, skipped: [] as string[] };
              });
            let marketing: PreparedMarketingFacts | undefined;
            let research: Awaited<ReturnType<typeof regionalSourceContext>> | undefined;
            let g1Approved = true;
            if (insight) {
              marketing = insight.marketing;
              if (!marketingGateEvidence || !input.isMarketing) throw new Error("G3_RESUME_MISSING_MARKETING");
              marketingGateEvidence.acceptG1({ scope: marketing.bundle.scope, content: marketing.g1Content, proof: gateProofs.get("G1_DOSSIER") });
              research = await regionalSourceContext(marketing);
              background = research.note;
              marketingDossierRoot = marketing.storeRoot;
              marketingDossierRef = path.posix.join("archive", scope.workspaceId, input.projectId, marketing.prefix + "-dossier");
            } else if (g5Resume?.pipelineKind === "marketing") {
              // G5-only replay never re-prepares facts or re-asks G1. The
              // hash-bound failed output carries the exact reviewed preparation.
              marketing = g5Resume.marketing as unknown as PreparedMarketingFacts;
              if (!marketing || !marketingGateEvidence || !input.isMarketing) throw new Error("G5_RESUME_MISSING_MARKETING");
              marketingGateEvidence.acceptG1({ scope: marketing.bundle.scope, content: marketing.g1Content, proof: gateProofs.get("G1_DOSSIER") });
              research = await regionalSourceContext(marketing);
              background = research.note;
              marketingDossierRoot = marketing.storeRoot;
              marketingDossierRef = path.posix.join("archive", scope.workspaceId, input.projectId, marketing.prefix + "-dossier");
            } else if (input.isMarketing) {
              marketing = await prepareMarketingFacts({ scope: { ...scope, projectId: input.projectId, runId: entry.runId, attempt: ctx.attempt },
                root: archive.root, metadata: input.metadata ?? {}, intent: input.intent, llm });
              const verdict = await onApproval({ runId: entry.runId, gate: "G1_DOSSIER", vendorType: "host-source-dossier",
                title: "本次营销来源正文与逐主张事实审核", contentMd: marketing.g1Content });
              const proof = gateProofs.get("G1_DOSSIER");
              const systemAutoPassed = proof?.status === "passed"
                && (proof.autoApproval as { outcome?: unknown; policyVersion?: unknown } | undefined)?.outcome === "passed"
                && typeof (proof.autoApproval as { policyVersion?: unknown } | undefined)?.policyVersion === "string";
              g1Approved = verdict.approved === true && proof?.status === "passed" && proof?.degraded === false
                && (systemAutoPassed || (proof?.via === "llm" && typeof proof.model === "string" && proof.model.length > 0))
                && Array.isArray(proof.evidence) && proof.evidence.some(item => item?.scope === "complete-text" && item?.sha256 === renderSha256(marketing!.g1Content));
              if (g1Approved) marketingGateEvidence?.acceptG1({ scope: marketing.bundle.scope, content: marketing.g1Content, proof });
              marketingDossierRoot = marketing.storeRoot;
              marketingDossierRef = path.posix.join("archive", scope.workspaceId, input.projectId, `${marketing.prefix}-dossier`);
            }
            if (marketing && g1Approved && !checkpoint && selectedScenePolicy.policy) {
              for (const warning of checkMarketingSceneCompatibility(marketingGateEvidence!.forPrd(), selectedScenePolicy.policy, selectedBuiltinCharacters)) {
                await ctx.log("warn", warning);
                decisionLog.push(warning);
              }
            }
            const verifiedRawJson = marketing ? canonicalRenderJson(toJennyMarketingRaw(marketing.raw, marketing.bundle)) : undefined;
            const marketingArchiveDirectory = !checkpoint && marketing && g1Approved && studioConfig.deferRender === true
              && resumableMarketing
              ? path.join(runWorkDir, "gates", input.projectId, `attempt-${ctx.attempt}`) : undefined;
            let g4ApprovalSha256 = typeof insight?.previousOutput.g4ApprovalSha256 === "string"
              ? insight.previousOutput.g4ApprovalSha256
              : typeof g5Resume?.previousOutput.g4ApprovalSha256 === "string"
                ? g5Resume.previousOutput.g4ApprovalSha256 as string : undefined;
            let verifiedBeforeProduction = 0;
            let marketingDispatches: ReturnType<WorkloomLLMEngine["marketingDispatchState"]> | undefined;
            const onMarketingG4Archived = async () => {
              if (!activeLease || !marketing || !g1Approved || runner.currentContext() !== ctx
                || g4ApprovalSha256 || startedReviews.has("G6_PROMPT") || startedReviews.has("G7_FINAL")
                || !startedReviews.has("G4_PRD")) throw new Error("MARKETING_G4_OUT_OF_ORDER");
              g4ApprovalSha256 = await saveMarketingG4Approval({ scope, projectId: input.projectId,
                runId: entry.runId, attempt: ctx.attempt, lease: activeLease }, gateProofs, insight);
              verifiedBeforeProduction = llm.marketingDispatchState().verified;
            };
            const studio = (!checkpoint || insight || narrativeGateResume) && g1Approved ? new VideoStudio({ ...studioConfig,
              ...(narrativeGateResume?.restore && narrativeGateResume.resumeGate !== "G2_THEME"
                ? { narrativeGateResume: { resumeGate: narrativeGateResume.resumeGate, ...narrativeGateResume.restore } } : {}),
              ...(marketingArchiveDirectory || insight ? { onMarketingG4Archived } : {}),
              ...(insight ? { marketingResume: { previousOutput: insight.previousOutput,
                resumeGate: insight.resumeGate,
                ...(insight.fusionHistory ? { fusionHistory: insight.fusionHistory } : {}),
                ...(research?.profiles.length ? { researchProfiles: research.profiles } : {}),
                note: composeG3Repair(insight, background ?? ""), directory: insight.continuationDir } } : {}),
              ...(marketingArchiveDirectory ? { marketingArchiveDirectory } : {}),
              ...(narrativeDraft ? { narrativeDraft } : {}), ...(marketing ? { dataMining: {
              mode: "api", storeRoot: marketing.storeRoot, refresh: true,
              verifiedRaw: { projectId: input.projectId, rawJson: verifiedRawJson!, sha256: renderSha256(verifiedRawJson!), productQuery: marketing.bundle.productQuery,
                prdAuthority: marketingGateEvidence!.forPrd() },
            } } : {}) }) : undefined;
            /**
             * 传入 runInput（而不是 input）：它带上了本轮的片型选型结论与注入指引，
             * vendor 的提示词/分镜必须按本次选中的知识条目生成；G1 营销事实仍取自原始 input。
             */
            let localGate: ReturnType<typeof interruptedMarketingGate>;
            const r: Awaited<ReturnType<VideoStudio["runPreproduction"]>> = g5Resume
              ? { success: true, resumed: true, degraded: false,
                  shots: structuredClone(g5Resume.shots),
                  ...(g5Resume.prompts ? { prompts: structuredClone(g5Resume.prompts) } : {}),
                  stages: structuredClone(g5Resume.stages),
                  ...(g5Resume.confirmations ? { confirmations: structuredClone(g5Resume.confirmations) } : {}),
                  ...(g5Resume.character ? { character: structuredClone(g5Resume.character) } : {}) }
              : g7Resume
              ? await reviewRecoveredFinalPackage(g7Resume, onApproval)
              : checkpoint && !("kind" in checkpoint)
              ? await reviewRecoveredPackage(checkpoint as G6ResumeContext, onApproval)
              : studio ? await studio.runPreproduction(runInput).catch((error: unknown) => {
                if (!insight && !marketingArchiveDirectory) throw error;
                localGate = interruptedMarketingGate(error, gateProofs, startedReviews, projectionFailure);
                const code = error instanceof Error ? (error as Error & { code?: string }).code : undefined;
                // A paid call can have finished normally while its returned shot
                // still fails local checks. Never infer completion from a message.
                if (error instanceof Error && g4ApprovalSha256 && !startedReviews.has("G6_PROMPT")
                  && !startedReviews.has("G7_FINAL") && gateProofs.size === 4 && gateProofs.get("G4_PRD")?.approved === true
                  && (error.name === "CinematicSkillError" && code === "PHASE3_FUSION_UNVERIFIED"
                    && error.message === "PHASE3_FUSION_UNVERIFIED: Phase3 未通过，拒绝规则恢复/提示词重建后的出片"
                    || error.name === "PrdAuthorityError" && code === "PRD_PRODUCTION_MODEL_UNVERIFIED"
                      && /^PRD_PRODUCTION_MODEL_UNVERIFIED: PromptFusionAgent 单镜完整结构修正失败（FUSION_(?:SHOT_MISMATCH|FIELDS_EMPTY)）$/u.test(error.message))) {
                  localGate = "G6_PROMPT";
                }
                if (!localGate || !(error instanceof Error)) throw error;
                if (localGate === "G6_PROMPT") {
                  if ((!g4ApprovalSha256 && insight?.resumeGate !== "G6_PROMPT")
                    || !WorkloomLLMEngine.supportsStructuredReviewProof(llm) || modelCallOutcomes.length !== 0
                    || startedReviews.has("G7_FINAL") || gateProofs.has("G6_PROMPT")) throw error;
                  marketingDispatches = llm.marketingDispatchState();
                  if (marketingDispatches.pending || marketingDispatches.unverified
                    || (code !== "PHASE3_EXECUTION_FAILED" && marketingDispatches.verified <= verifiedBeforeProduction)) throw error;
                }
                // On a first failure the native theme is in the hash-bound archive.
                const prior = jsonRecord(insight?.previousOutput.vendorConfirmations);
                return {
                  success: false, stages: {},
                  confirmations: prior?.creativeTheme ? { creativeTheme: structuredClone(prior.creativeTheme) } : {},
                  errors: [{ message: [error.message, projectionFailure].filter(Boolean).join(" ").slice(0, 500) }],
                };
              }) : {
              success: false, stages: {}, confirmations: { hostG1: { approved: false, reason: "producer-rejected(G1_DOSSIER)：本次来源与事实未通过真实监制" } },
            };
            completedVendorResult = r;
            if (r.success && narrativeDraft) {
              await narrativeDraft.assertCurrent();
              const generated = Array.isArray(r.shots) ? r.shots as Record<string, unknown>[] : [];
              if (generated.length !== narrativeDraft.shots.length || !generated.length
                || narrativeDraft.shots.some((prior, i) => prior.shotId !== generated[i]?.shotId
                  || prior.duration !== generated[i]?.duration || prior.prompt === generated[i]?.prompt)
                || ["G2_THEME", "G3_INSIGHT", "G4_PRD"].some(key => {
                  const proof = gateProofs.get(key);
                  return proof?.approved !== true || proof.status !== "passed" || proof.via !== "llm" || proof.degraded !== false;
                })) throw new Error("NARRATIVE_REVISION_HANDOFF_UNVERIFIED");
            }
            if (r.success) {
              // vendor 真出图批量模式跳过的是生成前询问；服务必须在实际图片存在后完成 G5。
              const portraitVerdict = await onApproval({ runId: entry.runId, gate: "G5_PORTRAIT", vendorType: "portrait-generation",
                title: "实际定妆照完整性与视觉审核", contentMd: JSON.stringify({ portraitStudio: r.stages?.portraitStudio,
                  scriptReport: (r.stages?.scriptEngine as { report?: unknown } | undefined)?.report }) });
              r.confirmations = { ...((r.confirmations ?? {}) as Record<string, unknown>), hostPortraits: portraitVerdict };
              if (!portraitVerdict.approved) r.success = false;
            }
            if (r.success) {
              const missing = [...(input.isMarketing ? ["G1_DOSSIER"] : []), "G2_THEME", "G3_INSIGHT", "G4_PRD", "G5_PORTRAIT", "G6_PROMPT", "G7_FINAL"].filter(gate => {
                const proof = gateProofs.get(gate);
                const auto = proof?.autoApproval as { outcome?: unknown; policyVersion?: unknown } | undefined;
                return !(proof?.approved === true && (proof.status === "passed" && ((proof.via === "llm" && proof.degraded === false)
                  || (auto?.outcome === "passed" && typeof auto.policyVersion === "string")
                  || (gate === "G5_PORTRAIT" && proof.via === "owner-acceptance" && proof.degraded === false))
                  || (gate === "G5_PORTRAIT" && proof.status === "passed" && proof.via === "archive-reuse-acceptance" && proof.degraded === false && proof.archiveReuse)
                  || gate === "G5_PORTRAIT" && proof.status === "not_applicable" && proof.basis === "no-characters-or-products"));
              });
              if (missing.length) {
                r.success = false;
                r.confirmations = { ...((r.confirmations ?? {}) as Record<string, unknown>), hostQualification: { approved: false,
                  reason: `producer-rejected：缺少服务监制裁决 ${missing.join(",")}`, fatal: "producer_rejected" } };
              }
            }
            // A G5-only continuation must never regenerate portraits or
            // re-review G2–G7. Capture the already produced handoff payload
            // in the hash-bound failed output; the G5 gate itself is rerun.
            const g5ResumeState = !r.success && gateProofs.get("G5_PORTRAIT")?.approved === false
              ? (() => {
                  const proof = gateProofs.get("G5_PORTRAIT")!;
                  const quality = currentPromptQuality();
                  const artifactSha256 = jsonRecord(proof.autoApproval)?.artifactSha256;
                  const state: Record<string, unknown> = {
                    schemaVersion: G5_RESUME_STATE_SCHEMA, projectId: input.projectId, runId: entry.runId,
                    attempt: ctx.attempt, gate: "G5_PORTRAIT", gateProofSha256: sha256Json(proof),
                    ...(typeof artifactSha256 === "string" ? { gateArtifactSha256: artifactSha256 } : {}),
                    shots: structuredClone(r.shots ?? []),
                    ...(Array.isArray(r.prompts) ? { prompts: structuredClone(r.prompts) } : {}),
                    stages: structuredClone(r.stages ?? {}),
                    ...(r.confirmations && typeof r.confirmations === "object"
                      ? { confirmations: structuredClone(r.confirmations) } : {}),
                    ...(r.character && typeof r.character === "object" ? { character: structuredClone(r.character) } : {}),
                    ...(quality ? { promptQuality: structuredClone(quality) } : {}),
                    ...(input.isMarketing && marketing ? { marketing: structuredClone(marketing) } : {}),
                  };
                  return Buffer.byteLength(JSON.stringify(state)) <= 8_000_000 ? state : undefined;
                })()
              : undefined;
            rawResult = r;
            await ctx.heartbeat({ stages: Object.keys(r.stages ?? {}) });
            const vendorResumed = (r as unknown as { resumed?: unknown }).resumed === true;
            const vendorDegraded = (r as unknown as { degraded?: unknown }).degraded === true;
            if (preCheckpoints.files > 0) {
              await ctx.log(
                "info",
                `断点快照 ${preCheckpoints.files} 个文件 / ${preCheckpoints.bytes}B；本轮 vendor resumed=${vendorResumed}`,
                { files: preCheckpoints.files, resumed: vendorResumed, attempt: ctx.attempt },
              );
              decisionLog.push(
                `第 ${ctx.attempt} 次尝试：开跑前存在 ${preCheckpoints.files} 个 Phase checkpoint，本轮 resumed=${vendorResumed}`,
              );
            }
            /**
             * 环节自评（诚实台账）：vendor 跑完但 `success:false`（含 AI 监制打回）时，
             * 台账必须记 failed + 错误分类，否则监控器把真实失败聚类成 BUG 或完全看不见。
             */
            const rejected = isProducerRejection(r) || [...gateProofs.values()].some(g => g.approved === false
              && ["repair", "blocked"].includes(String(jsonRecord(g.autoApproval)?.outcome)));
            /**
             * 失败原因取 vendor 的 `result.errors[]`（真实证据：哪个环节、什么错）。
             * 只写 `success:false` 会让监控把所有业务失败都聚类成 BUG（P0 误升级）。
             */
            const rawErrors = (r as unknown as { errors?: unknown }).errors;
            const vendorErrors = Array.isArray(rawErrors)
              ? (rawErrors as Array<Record<string, unknown>>).slice(0, 10)
              : [];
            // Include the original rejected confirmation when no result.errors[] was emitted.
            const failureMessage = terminalFailureMessageOf(r);
            const outcome = r.success
              ? undefined
              : {
                  status: "failed" as const,
                  errorClass: localGate ? "LOCAL_PREPARATION_FAILED" : rejected ? "GATE_REJECTED" : classifyError(new Error(failureMessage)),
                  errorMsg: failureMessage,
                };
            /**
             * 营销片：收编情报档案指针（dossier 在档案夹之外，跨会话承接不断链）；
             * 字段口径对齐既有 resultSummary 摘要（studio-worker.ts resultSummary）。
             */
            const dm = (r.stages?.dataMining ?? null) as
              | { status?: string; product_id?: string; data?: { dossier?: { provenance?: unknown[] } } }
              | null;
            /**
             * 提示词包落档案（真机审计发现 D3）：预生产最有价值的产物是 6 镜 × 25/30 字段的完整提示词，
             * 但 vendor 只把它们留在内存与 console（`checkpointDir` 指向的 Phase checkpoint 在成功后
             * 会被 vendor 主动清理）。档案号称"自包含、可跨会话承接"，就必须把提示词本体落盘，
             * 否则新会话拿到档案也接不上下一步（提交渲染/交付）。
             */
            // A rejected vendor result has no formal handoff. Preserve its real gate/error outcome.
            const activePromptQuality = currentPromptQuality();
            const handoff = r.success === true ? completePreproductionShots(r,
              promptContractMode === "enforce" ? { quality: activePromptQuality, gates: gateProofs } : undefined) : [];
            const shots = controls && handoff.length ? controlledHandoff(controls, handoff) : handoff;
            const projection = controls && shots.length && activePromptQuality
              ? controlReceipt(controls, activePromptQuality.shotContracts.map(item => item.contract)) : undefined;
            if (controls && shots.length && (!projection || gateProofs.get("G7_FINAL")?.controlReceiptSha256 !== sha256Json(projection))) {
              throw new Error("CONTROL_HANDOFF_DRIFT");
            }
            const promptPack = shots.length
              ? {
                  stageId: "preproduction",
                  attempt: ctx.attempt,
                  pipelineKind,
                  scenePolicy: selectedScenePolicy.decision,
                  generatedAt: new Date().toISOString(),
                  shotCount: shots.length,
                  ...(scenePin ? { sceneArchiveSha256: scenePin.sha256 } : {}),
                  ...(projection ? { shotControlPlan: controls, controlReceipt: projection } : {}),
                  totalPromptChars: shots.reduce((sum, shot) => sum + String(shot.prompt ?? "").length, 0),
                  ...(activePromptQuality ? {
                    promptContract: {
                      schemaVersion: activePromptQuality.schemaVersion,
                      fieldSchema: activePromptQuality.shotContracts[0]?.contract.fieldSchema ?? null,
                      fieldCount: activePromptQuality.shotContracts[0]?.contract.fieldCount ?? null,
                      contracts: promptContractSummary(activePromptQuality.shotContracts.map((item) => item.contract)),
                    },
                    promptQuality: {
                      schemaVersion: activePromptQuality.schemaVersion,
                      mode: activePromptQuality.mode,
                      status: activePromptQuality.status,
                      g6Eligible: activePromptQuality.g6Eligible,
                      renderEligible: activePromptQuality.renderEligible,
                      decisionId: activePromptQuality.decision.id,
                    },
                  } : {}),
                  dossier: dm
                    ? { root: marketingDossierRef ?? `dossiers/${scope.workspaceId}`, productId: dm.product_id ?? null }
                    : null,
                  shots: shots.map((shot) => ({
                    shotId: shot.shot_id ?? shot.shotId ?? null,
                    sceneId: shot.scene_id ?? shot.sceneId ?? null,
                    sceneType: shot.scene_type ?? shot.sceneType ?? null,
                    durationSec: shot.duration ?? null,
                    degraded: shot.degraded === true,
                    promptCharCount: String(shot.prompt ?? "").length,
                    /** 提示词包内的字段序号与名称（`01.【语言约束】…` 口径），供审计核对"25/30 字段是否齐" */
                    promptFieldNames: Array.from(
                      String(shot.prompt ?? "").matchAll(/\d{1,2}\.【([^】]{1,10})】/g),
                    ).map((m) => m[1]),
                    fieldKeys: shot.fields && typeof shot.fields === "object" ? Object.keys(shot.fields as object) : [],
                    prompt: String(shot.prompt ?? ""),
                    fields: shot.fields ?? null,
                    ...(realArchive ? { portraits: structuredClone(shot.portraits),
                      _workloomNarrativePortrait: structuredClone(shot._workloomNarrativePortrait) } : {}),
                  })),
                }
              : null;
            // Policy and CLI share the same native cards with the verified final prompt bytes.
            // draft:true never grants render approval; existing G1-G7 and CLI guards still apply.
            const source = { kind: "system-preproduction", issuer: "workloom.studio-worker", resultPath: "result.shots",
              tenantId: scope.tenantId, workspaceId: scope.workspaceId, projectId: input.projectId, runId: entry.runId, attempt: ctx.attempt };
            const primary = selectedBuiltinCharacters.characters[0];
            const nativeCharacter = r.character && typeof r.character === "object" && !Array.isArray(r.character)
              ? r.character as Record<string, unknown> : null;
            if (shots.length && nativeCharacter && (!primary || nativeCharacter.id !== primary.id
              || (nativeCharacter.name !== undefined && nativeCharacter.name !== primary.name))) {
              throw new Error("PREPRODUCTION_HANDOFF_INVALID: 原生项目人物与本次宿主选角不一致");
            }
            const brief = runInput.metadata?.brief as Record<string, unknown> | undefined;
            const production = brief?.productionRequirements as Record<string, unknown> | undefined;
            const shotlistArtifact = shots.length
              ? await ctx.writeArtifact(`stages/preproduction/attempt-${ctx.attempt}.shotlist.json`, {
                  schemaVersion: "workloom.preproduction-cli-handoff/v1",
                  projectId: input.projectId,
                  title: projectMeta?.title ?? input.rawIntent ?? input.intent,
                  durationSeconds: shots.reduce((sum, shot) => sum + Number(shot.duration), 0),
                  ...(typeof (brief?.aspectRatio ?? brief?.aspect_ratio) === "string" ? { aspect: brief?.aspectRatio ?? brief?.aspect_ratio } : {}),
                  ...(typeof production?.resolution === "string" ? { resolution: production.resolution } : {}),
                  source,
                  metadata: { ...structuredClone(runInput.metadata ?? {}),
                    ...(runInput.metadata?.source !== undefined ? { inputSource: structuredClone(runInput.metadata.source) } : {}), source },
                  characters: structuredClone(selectedBuiltinCharacters.characters),
                  ...(primary ? { character: { ...structuredClone(primary), ...structuredClone(nativeCharacter ?? {}),
                    source: { kind: "host-selected-character", selection: structuredClone(selectedBuiltinCharacters.decision),
                      ...(nativeCharacter?.source !== undefined ? { nativeSource: structuredClone(nativeCharacter.source) } : {}) } } } : {}),
                  // Keep upstream G3/G4 cast and scene provenance as authored, without reconstructing it.
                  preproduction: { stages: structuredClone(r.stages ?? {}), confirmations: structuredClone(r.confirmations ?? {}) },
                  ...(selectedScenePolicy.policy ? { scenePolicy: {
                    id: selectedScenePolicy.policy.id,
                    version: selectedScenePolicy.policy.version,
                    sourceSha256: selectedScenePolicy.policy.sourceSha256 ?? null,
                    exceptions: (selectedScenePolicy.metadata.scenePolicy as { exceptions?: ScenePolicyException[] } | undefined)?.exceptions ?? [],
                  } } : {}),
                  scenePolicySelection: selectedScenePolicy.decision,
                  draft: true,
                  shots,
                })
              : null;
            const promptsArtifact = promptPack
              ? await ctx.writeArtifact(`stages/preproduction/attempt-${ctx.attempt}.prompts.json`, promptPack)
              : null;
            const scenePolicyReport = r.success === true && selectedScenePolicy.policy
              ? auditScenePolicy({
                  title: input.rawIntent ?? input.intent,
                  scenePolicy: {
                    id: selectedScenePolicy.policy.id,
                    exceptions: ((selectedScenePolicy.metadata.scenePolicy as { exceptions?: ScenePolicyException[] } | undefined)?.exceptions ?? []),
                  },
                  shots: shots.map((shot): ScenePolicyShot => ({
                    ...shot,
                    shotId: typeof (shot.shotId ?? shot.shot_id) === "string" ? String(shot.shotId ?? shot.shot_id) : "",
                    duration: Number(shot.duration ?? 0),
                  })),
                }, selectedScenePolicy.policy)
              : null;
            if (scenePolicyReport) scenePolicyReport.policy.selection = selectedScenePolicy.decision.reason;
            const scenePolicyReportRef = `stages/preproduction/attempt-${ctx.attempt}.scene-policy-report.json`;
            const scenePolicyReportArtifact = scenePolicyReport
              ? await ctx.writeArtifact(scenePolicyReportRef, scenePolicyReport)
              : null;
            if (scenePolicyReport && (!scenePolicyReportArtifact || scenePolicyReportArtifact.truncated)) {
              throw new Error("片型硬闸：分镜审计报告未完整归档，拒绝继续渲染接续");
            }
            if (scenePolicyReport) {
              await gatewayAppend(getGatewayPool(), { ...scope, actor: { ...WORKER_ACTOR } }, {
                who: { ...WORKER_ACTOR },
                context: {
                  tenant_id: scope.tenantId, workspace_id: scope.workspaceId,
                  time: new Date().toISOString(), channel: "inapp",
                },
                object: { type: "video_project", id: input.projectId },
                decision: {
                  action: "video.scene_policy.audited",
                  after: {
                    runId: entry.runId, attempt: ctx.attempt,
                    policyId: selectedScenePolicy.policy!.id,
                    passed: scenePolicyReport.passed,
                    defects: scenePolicyReport.defects.slice(0, 30),
                    reportRef: scenePolicyReportRef,
                    reportSha256: scenePolicyReportArtifact!.sha256,
                  },
                  basis: ["完整镜头表按时长配比和逐镜证据执行片型硬闸；报告先落档案再裁决"],
                },
                rule_impact: [],
              });
              if (!scenePolicyReport.passed && r.success) {
                const first = scenePolicyReport.defects.slice(0, 5)
                  .map((item) => `${item.shotId ?? "全片"}[${item.rule}] ${item.detail}`).join("；");
                throw new Error(`片型硬闸打回（${scenePolicyReport.defects.length} 项）：${first}；详见 ${scenePolicyReportRef}`);
              }
            }
            if (r.success === true && (!shotlistArtifact || shotlistArtifact.truncated || !promptsArtifact || promptsArtifact.truncated)) {
              throw new Error("PREPRODUCTION_HANDOFF_INCOMPLETE: 完整分镜草稿或提示词包未完整归档，拒绝继续渲染接续");
            }
            if (promptsArtifact) {
              decisionLog.push(
                `提示词包已归档：${promptPack!.shotCount} 镜 / ${promptPack!.totalPromptChars} 字符`
                + `（stages/preproduction/attempt-${ctx.attempt}.prompts.json，sha256=${promptsArtifact.sha256.slice(0, 12)}）`,
              );
            }
            const marketingShots = marketing && r.success && promptPack
              ? promptPack.shots.map(shot => ({ shotId: String(shot.shotId ?? ""), prompt: shot.prompt, fields: shot.fields }))
              : undefined;
            const marketingFacts = marketing && marketingShots ? background === undefined
              ? await finalizeMarketingFacts(marketing, marketingShots)
              : await finalizeMarketingFacts(marketing, marketingShots, process.env, undefined, undefined, background)
              : undefined;
            if (marketing && r.success && !marketingFacts) throw new Error("MARKETING_PROMPTS_UNVERIFIED：营销预生产没有完整最终镜头事实审核");
            /** A failed attempt that already passed G3 keeps the exact
             * requirementDiscovery.data used by its approved G3 report. The
             * output hash binds the snapshot; the G3 report hash binds it to
             * the accepted gate. No discovery is fabricated when absent. */
            let narrativeGateState: Record<string, unknown> | undefined;
            const g3StateProof = gateProofs.get("G3_INSIGHT");
            const discoveryState = jsonRecord(jsonRecord(r.stages)?.requirementDiscovery)?.data;
            if (pipelineKind === "narrative" && !r.success && g3StateProof?.approved === true
              && discoveryState !== undefined) {
              const themeSnapshot = jsonRecord((r.confirmations as Record<string, unknown> | undefined)?.creativeTheme)?.theme;
              const requirementsSnapshot = jsonRecord(
                jsonRecord((r.confirmations as Record<string, unknown> | undefined)?.requirementList)?.requirementList);
              const state = {
                schemaVersion: NARRATIVE_GATE_STATE_SCHEMA, projectId: input.projectId,
                runId: entry.runId, attempt: ctx.attempt, gate: "G3_INSIGHT",
                gateArtifactSha256: jsonRecord(g3StateProof.autoApproval)?.artifactSha256,
                discoverySha256: sha256Json(discoveryState),
                ...(themeSnapshot !== undefined ? { themeSha256: sha256Json(themeSnapshot) } : {}),
                ...(requirementsSnapshot !== undefined ? { requirementsSha256: sha256Json(requirementsSnapshot) } : {}),
                discovery: structuredClone(discoveryState),
              };
              if (Buffer.byteLength(JSON.stringify(state)) <= NARRATIVE_GATE_STATE_MAX_BYTES) narrativeGateState = state;
            }
            return {
              output: {
                success: r.success,
                stageEvents: structuredClone(stageEvents),
                ...(projection ? { controlReceiptSha256: sha256Json(projection) } : {}),
                ...(g5Resume ? { g5Continuation: { gate: "G5_PORTRAIT", runId: g5Resume.runId,
                  stageRunId: g5Resume.stageRunId, attempt: g5Resume.attempt,
                  sourceOutputSha256: g5Resume.failure.outputSha256,
                  sourceDecisionId: g5Resume.failure.decisionId, serial: 1, limit: g5Resume.resumeLimit } }
                  : g7Resume ? { finalContinuation: { gate: "G7_FINAL", runId: g7Resume.runId,
                  stageRunId: g7Resume.stageRunId, attempt: g7Resume.attempt,
                  sourceOutputSha256: g7Resume.failure.outputSha256,
                  sourceDecisionId: g7Resume.failure.decisionId,
                  serial: g7Resume.resumeSerial, limit: g7Resume.resumeLimit } }
                  : narrativeGateResume ? { narrativeGateContinuation: { gate: narrativeGateResume.resumeGate,
                    runId: narrativeGateResume.runId, stageRunId: narrativeGateResume.stageRunId,
                    attempt: narrativeGateResume.attempt,
                    sourceOutputSha256: narrativeGateResume.failure.outputSha256,
                    sourceDecisionId: narrativeGateResume.failure.decisionId } }
                  : checkpoint ? { [insight ? "insightContinuation" : "promptContinuation"]: { runId: checkpoint.runId, stageRunId: checkpoint.stageRunId,
                    attempt: checkpoint.attempt, sourceOutputSha256: checkpoint.failure.outputSha256,
                    sourceDecisionId: checkpoint.failure.decisionId } } : {}),
                ...(narrativeDraft ? { narrativeRevision: {
                  sourceAttempt: narrativeDraft.sourceAttempt, sourceRunId: narrativeDraft.runId,
                  sourceStageRunId: narrativeDraft.sourceStageRunId, sourceOutputSha256: narrativeDraft.sourceOutputSha256,
                } } : {}),
                ...(marketingFacts ? { marketingFactsRef: marketingFacts.ref, marketingFactsSha256: marketingFacts.sha256 } : {}),
                ...(narrativeGateState ? { narrativeGateState } : {}),
                ...(g5ResumeState ? { g5ResumeState,
                  g5ResumeStateSha256: sha256Json(g5ResumeState) } : {}),
                productionEvidence: { schemaVersion: "workloom.preproduction-authority/v1", issuer: "workloom.studio-worker",
                  tenantId: scope.tenantId, workspaceId: scope.workspaceId, projectId: input.projectId,
                  runId: entry.runId, attempt: ctx.attempt, pipelineKind, gates: [...gateProofs.values()] },
                stages: Object.keys(r.stages ?? {}),
                checkpointDir: `checkpoints/${input.projectId}`,
                ...(promptsArtifact
                  ? {
                      promptsRef: `stages/preproduction/attempt-${ctx.attempt}.prompts.json`,
                      promptsSha256: promptsArtifact.sha256,
                      promptShotCount: promptPack!.shotCount,
                    }
                  : {}),
                ...(shotlistArtifact ? {
                  cliShotlistRef: `stages/preproduction/attempt-${ctx.attempt}.shotlist.json`,
                  cliShotlistSha256: shotlistArtifact.sha256,
                } : {}),
                ...(shotlistArtifact && selectedScenePolicy.policy
                  ? {
                      shotlistRef: `stages/preproduction/attempt-${ctx.attempt}.shotlist.json`,
                      shotlistSha256: shotlistArtifact.sha256,
                    }
                  : {}),
                ...(scenePolicyReportArtifact
                  ? {
                      scenePolicyReportRef,
                      scenePolicyReportSha256: scenePolicyReportArtifact.sha256,
                      scenePolicyPassed: scenePolicyReport!.passed,
                    }
                  : {}),
                ...(preCheckpoints.files > 0
                  ? {
                      preCheckpointSnapshot: {
                        dir: `checkpoints/attempt-${ctx.attempt}-before`,
                        files: preCheckpoints.files,
                        bytes: preCheckpoints.bytes,
                        resumed: vendorResumed,
                      },
                    }
                  : {}),
                resumed: Boolean(insight) || Boolean(narrativeGateResume) || Boolean(g5Resume) || vendorResumed,
                degraded: vendorDegraded,
                ...(modelCallOutcomes.length ? { modelCallOutcomes: structuredClone(modelCallOutcomes) } : {}),
                ...(marketingArchiveDirectory ? { insightArtifacts: await nativeArtifacts(marketingArchiveDirectory) } : {}),
                ...(g4ApprovalSha256 ? { g4ApprovalSha256 } : {}),
                ...(marketingDispatches ? { marketingDispatches } : {}),
                ...(localGate ? { insightInterruption: { gate: localGate, dispatchOutcome: "not-dispatched" } } : {}),
                ...(failureMessage && !r.success ? { failureMessage } : {}),
                ...(vendorErrors.length ? { failures: vendorErrors } : {}),
                ...(!r.success ? { vendorConfirmations: structuredClone(r.confirmations ?? {}) } : {}),
                ...(dm
                  ? {
                      dossier: {
                        root: marketingDossierRef ?? `dossiers/${scope.workspaceId}`,
                        productId: dm.product_id ?? null,
                        evidenceCount: Array.isArray(dm.data?.dossier?.provenance)
                          ? dm.data!.dossier!.provenance!.length
                          : 0,
                      },
                    }
                  : {}),
              },
              ...(outcome ? { outcome } : {}),
            };
          },
        );
        if (!rawResult) throw new Error("预生产档案执行器未返回业务结果");
        return rawResult;
      };
      let result = await runOnce();
      let attempts = 1;
      while (attempts < maxAttempts && ![...gateProofs.values()].some(g => g.approved === false) && isProducerRejection(result)) {
        attempts += 1;
        console.log(`[studio-worker] AI 监制打回 → 自动重跑第 ${attempts}/${maxAttempts} 次（同一项目、同一门口径）`);
        result = await runOnce();
      }
      entry.status = result.success ? "finished" : "failed";
      entry.error = result.success ? null : terminalFailureMessageOf(result, entry.error);
      /** 情报层产出摘要（逐环节审计要看得见"档案到底有没有装订出来"） */
      const dataMiningStage = (result.stages?.dataMining ?? null) as
        | { status?: string; product_id?: string; data?: { ok?: boolean; reused?: boolean; dossier?: { gaps?: unknown[]; provenance?: unknown[] } } }
        | null;
      entry.resultSummary = {
        success: result.success,
        stages: Object.keys(result.stages ?? {}),
        producerAttempts: attempts,
        effectivePolicy: structuredClone(effectivePolicy),
        promptQuality: entry.promptQuality ?? null,
        ...(dataMiningStage
          ? {
              dataMining: {
                status: dataMiningStage.status ?? null,
                productId: dataMiningStage.product_id ?? null,
                ok: dataMiningStage.data?.ok ?? null,
                reused: dataMiningStage.data?.reused ?? null,
                evidenceCount: Array.isArray(dataMiningStage.data?.dossier?.provenance)
                  ? dataMiningStage.data!.dossier!.provenance!.length
                  : null,
                gaps: Array.isArray(dataMiningStage.data?.dossier?.gaps)
                  ? dataMiningStage.data!.dossier!.gaps!.length
                  : null,
              },
            }
          : {}),
      };

      /**
       * 媒资库自动入库（T-2026-0926-0007 规格书 §3.4）：
       * 定妆照/商品图批量入库（kind=portrait / product_image）+ 营销管线商品档案投影。
       * 旁路写：整体 try/catch，任何失败只记日志，**不改 run 终态**（素材入库不该推翻"片子跑完了"）。
       */
      // A task-only reference grant does not transfer the person's likeness into the reusable media library.
      if (!realArchive && (process.env.MEDIA_INGEST_ENABLED ?? "1") !== "0") {
        try {
          const portraits = await ingestPortraitsFromIndex(getAppPool(), getGatewayPool(), scope, {
            projectId: input.projectId,
            pipelineKind: input.isMarketing ? "marketing" : "narrative",
            indexPath: portraitIndexPath,
            by: "video-studio",
          });
          if (portraits.scanned > 0) {
            console.log(
              `[media-ingest] 定妆照/商品图入库：扫描 ${portraits.scanned}，新增 ${portraits.ingested}，`
              + `去重 ${portraits.deduped}，跳过 ${portraits.skipped}，失败 ${portraits.errors.length}`,
            );
          }
          for (const error of portraits.errors.slice(0, 5)) console.warn(`[media-ingest] 单张入库失败：${error}`);
        } catch (err) {
          console.error(`[media-ingest] 定妆照入库失败（不影响 run 终态）：${(err as Error).message}`);
        }
        const minedProductId = dataMiningStage?.product_id ?? null;
        if (input.isMarketing && minedProductId) {
          try {
            const profile = await upsertProductProfileFromDossier(getAppPool(), getGatewayPool(), scope, {
              dossierRoot: marketingDossierRoot ?? path.join(WORK_DIR, "dossiers", scope.workspaceId),
              productId: minedProductId,
              by: "video-studio",
            });
            console.log(
              `[media-ingest] 商品档案投影：${profile.profile.productName}`
              + `（sha256 ${profile.profile.dossierSha256.slice(0, 12)}…，内容变化=${profile.changed}，主图新入库=${profile.heroIngested}）`,
            );
          } catch (err) {
            console.error(`[media-ingest] 商品档案投影失败（不影响 run 终态）：${(err as Error).message}`);
          }
        }
      }
      /** 终态交接包（改动 D）：跨会话承接只凭 projectId + 档案夹即可续跑，不依赖原始上下文 */
      if (archive) {
        try {
          const producerRejected = isProducerRejection(result) || [...gateProofs.values()].some(g => g.approved === false
            && ["repair", "blocked"].includes(String(jsonRecord(g.autoApproval)?.outcome)));
          const terminalFailureMessage = terminalFailureMessageOf(result, entry.error);
          await updateContextBundle(archive, {
            pipelineKind,
            threadId: projectMeta?.threadId ?? null,
            lastStage: "preproduction",
            ...(result.success
              ? {}
              : {
                  failedStage: "preproduction",
                  /**
                   * 软失败口径（真机审计发现 D2）：vendor 返回 `success:false` 时不一定抛异常，
                   * `entry.error` 常为空字符串——用 `??` 会落进 `new Error("")` 被判成 BUG（误升级 P0）。
                   * 这里按"异常 → result.error → vendor failures[] → 通用兜底"顺序取真实原因。
                   */
                  errorClass: producerRejected
                    ? "GATE_REJECTED"
                    : classifyError(new Error(terminalFailureMessage)),
                  errorMsg: terminalFailureMessage.slice(0, 500),
                }),
            decisions: [
              `预生产${result.success ? "完成" : "**未成功**"}（归档 attempt=${stageRef.attempt || "-"}；本次运行内重试 ${attempts} 次；内部环节 ${Object.keys(result.stages ?? {}).length} 个）`,
              ...decisionLog,
              ...(dataMiningStage
                ? [
                    `情报档案：${marketingDossierRef ?? `dossiers/${scope.workspaceId}`}（商品 ${dataMiningStage.product_id ?? "未标注"}，证据 ${
                      Array.isArray(dataMiningStage.data?.dossier?.provenance)
                        ? dataMiningStage.data!.dossier!.provenance!.length
                        : 0
                    } 条）`,
                  ]
                : []),
            ],
            ...(result.success
              ? { nextSteps: ["预生产完成 → 渲染提交（video.render.submit）或按交付包进入后期/交付段"] }
              : {}),
          });
        } catch (err) {
          console.error(`[archive] 交接包写入失败（不影响运行）: ${(err as Error).message}`);
        }
      }
    } catch (err) {
      entry.status = "failed";
      entry.error = err instanceof Error ? err.message : String(err);
      // 元数据尚未验证时，不为不存在/越权的项目创建失败档案。
      if (projectMeta) {
        try {
          await updateContextBundle(archive, {
            pipelineKind,
            threadId: projectMeta?.threadId ?? null,
            failedStage: "preproduction",
            errorClass: classifyError(err),
            errorMsg: entry.error,
            decisions: decisionLog,
          });
        } catch (bundleErr) {
          console.error(`[archive] 失败交接包写入失败: ${(bundleErr as Error).message}`);
        }
      }
    } finally {
      // 一个清理失败不能跳过其余清理；租约解锁异常由宿主销毁连接，终态仍诚实报告失败。
      for (const cleanup of [
        () => detachStructuredLog?.(),
        () => activeLease?.release(),
        restoreRunLogs,
        uninstallPortraitBinding,
      ]) {
        try {
          await cleanup();
        } catch (cleanupError) {
          const message = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          entry.status = "failed";
          entry.error = [entry.error, `运行清理失败：${message}`].filter(Boolean).join("；");
          console.error(`[studio-worker] ${entry.error}`);
        }
      }
      if (shadowObserver && shadowExpectedPlan) {
        try {
          const shadowRunId = await shadowObserver.finalize({
            success: entry.status === "finished",
            pipelineKind,
            intent: input.intent,
            observedGates: [...gateProofs.values()],
            expectedPlan: shadowExpectedPlan,
          });
          if (shadowRunId) console.log(`[pipeline-shadow] observed legacy run ${entry.runId} as ${shadowRunId}`);
        } catch (shadowError) {
          console.warn(
            `[pipeline-shadow] observation failed without affecting legacy run: `
            + `${shadowError instanceof Error ? shadowError.message : String(shadowError)}`,
          );
        }
      }
      entry.finishedAt = new Date().toISOString();
    }
  });

  return entry.runId;
}

/**
 * 建视频项目 + 启动标准预生产管线（唯一入口，2026-09-21）：
 *   - video.studio.start（视频页面手起）与 threads.dispatch（右栏「派」识别出视频目标）共用同一条链路，
 *     避免"内容类目标走通用 Quest 规划器、把内部流转步骤照单执行"的分叉；
 *   - 建档行与建档事件同一事务（D16 同口径）；threadId 传入时把任务线程与视频项目关联，
 *     任务详情/时间线因此能看到「已转入标准视频管线」。
 */
export interface StartVideoProjectInput {
  intent: string;
  rawIntent?: string;
  /** 分流器写入商品信息之前的客户 metadata，供片型选择只取客户来源证据。 */
  customerMetadata?: Record<string, unknown> | null;
  metadata?: Record<string, unknown>;
  /** 调用方显式指定的目标平台（ID 或中文别名）；缺省由需求文本识别，仍缺省则走抖音口径。 */
  platform?: string;
  isMarketing?: boolean;
  by: { id: string; type: "human" | "system" };
  threadId?: string;
}

export async function startVideoProjectRun(
  scope: { tenantId: string; workspaceId: string },
  input: StartVideoProjectInput,
): Promise<{ projectId: string; runId: string }> {
  const selectionMetadata = Object.hasOwn(input, "customerMetadata") ? input.customerMetadata ?? undefined : input.metadata;
  const selectedScenePolicy = resolveScenePolicyForIntent(input.rawIntent ?? input.intent, selectionMetadata);
  const selectedPlatform = resolvePlatformForIntent(input.rawIntent ?? input.intent, selectionMetadata, input.platform);
  const selectedBuiltinCharacters = resolveBuiltinCharacters(input.rawIntent ?? input.intent, selectionMetadata);
  const platformMetadata: Record<string, unknown> = {
    ...(input.metadata ?? {}),
    platform: selectedPlatform.decision.id,
    platformSelection: selectedPlatform.decision,
  };
  const client = await getAppPool().connect();
  let projectId = "";
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.workspace_id', $1, true)", [scope.workspaceId]);
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [scope.tenantId]);
    // GR-02（2026-09-29 第二次修复）：视频项目号与线程号同口径——纯 nextval 取号 + SAVEPOINT 换号重试
    const kind = input.isMarketing ? "marketing" : "narrative";
    projectId = (await insertWithReadableId(client, VIDEO_PROJECT_ID_SOURCE, async (id) => {
      await client.query(
        `INSERT INTO video_projects (id, workspace_id, title, kind, created_by)
         VALUES ($1,$2,$3,$4,$5)`,
        [id, scope.workspaceId, input.intent.slice(0, 200), kind, input.by.id],
      );
      return id;
    })).id;
    await gatewayAppendOnClient(client, {
      ...scope,
      actor: { ...input.by },
      ...(input.threadId ? { sessionId: input.threadId } : {}),
    }, {
      who: { ...input.by },
      context: {
        tenant_id: scope.tenantId, workspace_id: scope.workspaceId,
        time: new Date().toISOString(), channel: "inapp",
      },
      object: { type: "video_project", id: projectId },
      decision: {
        action: "video.project.create",
        after: {
          projectId, kind, intent: input.intent.slice(0, 500),
          scenePolicy: selectedScenePolicy.decision,
          platform: selectedPlatform.decision,
          ...(input.threadId ? { threadId: input.threadId } : {}),
        },
        basis: ["视频标准管线立项（§5：一部片子/一个营销 Campaign）"],
      },
      rule_impact: [],
    });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  const runId = startRun(scope, {
    projectId,
    intent: input.intent,
    metadata: platformMetadata,
    isMarketing: input.isMarketing,
    rawIntent: input.rawIntent,
    selectedScenePolicy,
    selectedPlatform,
    selectedBuiltinCharacters,
  });
  return { projectId, runId };
}
