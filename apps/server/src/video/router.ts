/**
 * video/router.ts —— 视频经理 tRPC 子路由（融合设计 §3/§6/§7 服务端接线）
 *
 * 六组过程：
 *  - studio：预生产流水线启动/状态（异步工作器，G1–G7 门走版本化系统自动裁决）
 *  - cms：渲染脚本 CMS（asset-cms render-scripts 服务：版本链 + G8 系统裁决）
 *  - render：正式资格绑定的供应商请求提交（G8 围栏、预算、幂等回执）
 *  - publish：全平台 RPA 发布任务入队（G9 围栏预检，publish-rpa runner 执行时复核）
 *  - metrics：近 7 天 account_metrics 聚合投影
 *  - comments：待处理评论队列（G10 分流级别随行返回）
 *
 * 纪律：全部带 workspace 作用域（scopeOf + 事务级 RLS 双 GUC）；
 *      一切写入与事件留痕同一事务同一 COMMIT（D16，gatewayAppendOnClient）；
 *      越权查询返回空而非 403（L7.1）。
 */
import { z } from "zod";
import { shotControlPlanSchema } from "@hyperreality/video-studio/shot-controls";
import { readControlPlan, saveControlPlan, validControlPlan } from "./control-plan.js";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { TRPCError } from "@trpc/server";
import { logStageOutcome } from "@hyperreality/video-studio";
import { getAppPool, getGatewayPool } from "@workloom/db";
import { gatewayAppendOnClient, MockEmbedder, upsertMemoryInTx } from "@workloom/base/workdata";
import {
  create as createRenderScript,
  listByProject as listRenderScripts,
  newVersion as newRenderScriptVersion,
  systemAutoApprove,
  RenderScriptError,
  type RenderScriptRow,
} from "@workloom/base/asset-cms";
import { judge, type RuntimeRule } from "@workloom/base/fence-engine";
import { checkRenderBudget, planTierToPlanId } from "@workloom/base/model-router";
import { PlatformSchema } from "@workloom/base/publish-rpa";
import { newId } from "@workloom/shared";
import { protectedProcedure, router, scopeOf, writeProcedure } from "../trpc/context.js";
import { accountingRouter } from "./accounting.js";
import { pollRenderJobs } from "./render-poller.js";
import { getModel, listModels } from "./gen/catalog.js";
import { effectiveVideoPolicy, loadPipelineFeatureFlags, sha256Json, type AutoApprovalCheck } from "@workloom/pipeline-control";
import { checkCostCaps, costCaps, estimateCost, renderSpendCny, usdCnyRate } from "./gen/cost.js";
import { serviceTierRejectionReason } from "./gen/params.js";
import { submitGenJob } from "./gen/submit.js";
import { SubmissionError } from "./gen/submission-ledger.js";
import { canonicalRenderJson } from "./gen/compiled-request.js";
import { loadQualifiedRenderInput, recoverG8Qualification } from "./production-authority.js";
import { productionRouter } from "./production-router.js";
import { filmRouter } from "./film-router.js";
import { renderSubmitAutoAllowed } from "./gate-policy.js";
import { G8ApprovalError, requireOrConsumeG8Approval } from "./g8-approval.js";
import { autoApprovalRefusal, evaluateAndRecordVideoAutoApproval } from "./system-auto-approval.js";
import { createPublishTask, executePublishTask, fenceOverrideEnabled } from "./gen/publish.js";
import { mediaUrl } from "./gen/ingest.js";
/** PollReport 类型再导出（web 端 AppRouter 类型可移植性，TS2883） */
export type { PollReport } from "./render-poller.js";
import { dealRouter } from "./deal.js";
import { continuePromptCheckpoint, getRun, startApprovedSourceRepairRun, startResumedRun, startVideoProjectRun, summarizeWorkspaceRuns, StudioWorkerError } from "./studio-worker.js";
import { reconcileG3Result } from "./g3-resume-runner.js";
import { resolveScenePolicyForIntent, ScenePolicyRouteError } from "./scene-policy-routing.js";
import { resolvePlatformForIntent } from "./platform-routing.js";
import { BuiltinCharacterSelectionError } from "./builtin-character-selection.js";
import { archiveWorkDir, makeStageArchive, readProjectMeta } from "./archive-host.js";
import { prepareProjectStart, readArchiveSummary, readPersistedPreproductionRun, resumeProject, scanStaleRunsOnStartup } from "./archive-resume.js";
import {
  ApprovedSourcePlanError, NARRATIVE_G5_REPAIR_MODE, promptRepairCapabilityForKind, readPromptRepairPlan,
  repairApprovedSourcePrompts,
} from "./approved-source-plan.js";
import { readNarrativePromptRepairPlan, repairNarrativePromptPrompts } from "./narrative-prompt-repair.js";
import { readG5PromptRepairPlan, repairG5PromptPrompts } from "./g5-prompt-repair.js";
import { applyRouteToMetadata, buildPipelineIntent, normalizeExplicitBriefDuration, PrdAuthorityError, routeVideoPipeline } from "@hyperreality/video-studio";
import { routedLlmCall } from "../service/llm.js";
import { deliveryIngestHook, mediaRouter } from "./media/index.js";
import { whiteboardRouter } from "./whiteboard/router.js";
import { explainerRouter } from "./explainer/router.js";
import { getExplainerRun } from "./explainer/runs.js";
import { createExplainerDraft } from "./explainer/db.js";
import { VideoPipelineRepository } from "./pipeline/pipeline-repository.js";
import { VideoPipelineQueryService } from "./pipeline/query-service.js";
import { scanVideoPipelinesOnStartup, VideoPipelineReconciler } from "./pipeline/reconciler.js";
import {
  DeliveryError, buildVariantPreferenceContent, deliveryJobStatus, deliveryPreferenceConfidence,
  deliveryPreferenceMemoryId, listDeliveryJobs, listDeliveryPackages, readDeliveryArtifact,
  readDeliveryPackage, recordRevisionRequest, selectDeliveryVariant, startDeliveryRevision, triageDeliveryFeedback,
} from "./delivery.js";

interface Scope { tenantId: string; workspaceId: string }

const checkpointId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u);
const checkpointBinding = {
  expectedRunId: checkpointId,
  expectedAttempt: z.number().int().positive().max(2147483647),
};
const restartFields = {
  restartPreproduction: z.boolean().optional(),
  expectedRunId: checkpointBinding.expectedRunId.optional(),
  expectedAttempt: checkpointBinding.expectedAttempt.optional(),
};
function validateRestart(input: {
  projectId?: string; restartPreproduction?: boolean; expectedRunId?: string; expectedAttempt?: number;
}) {
  if ((!input.projectId && (input.expectedRunId || input.expectedAttempt))
    || (input.restartPreproduction && (!input.projectId || !input.expectedRunId || !input.expectedAttempt))) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "PREPRODUCTION_CHECKPOINT_REQUIRED：重新制作必须指定原项目、运行编号与轮次。" });
  }
}

/**
 * 分流用 LLM 调用面（T-2026-0925-0002）：只在规则判不准时被调用，
 * 场景走 `pipeline-route`（L1 轻量档 + 规则兜底；模型不可用即纯规则 → 不确定则澄清）。
 */
function routeLlmCall(scope: Scope): ((prompt: string) => Promise<string>) | undefined {
  return routedLlmCall({ gateway: getGatewayPool(), scope, scene: "pipeline-route" });
}

/** pg.Pool 结构类型（server 不直接依赖 @types/pg，从 db 包入口推导） */
export type AppPool = ReturnType<typeof getAppPool>;

/** 装载生效围栏规则（与 packages/runtime/src/loop.ts loadActiveRules 同口径：工作区 + '*' 基线） */
export async function loadActiveRules(
  app: AppPool,
  scope: Scope,
): Promise<{ rules: RuntimeRule[]; defaultLevel: "auto" | "review" | "block" }> {
  const client = await app.connect();
  try {
    // 事务级 RLS 上下文必须在显式事务内设置：autocommit 下 set_config(...,true) 语句结束即失效
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.workspace_id', $1, true)", [scope.workspaceId]);
    const r = await client.query<{
      rule_id: string; version: string; name: string; level: "auto" | "review" | "block";
      is_baseline: boolean; match_spec: { object_types: string[]; actions: string[]; when: string };
    }>(
      `SELECT rule_id, version, name, level, is_baseline, match_spec
       FROM fence_rules WHERE (workspace_id=$1 OR workspace_id='*') AND status='active'`,
      [scope.workspaceId],
    );
    await client.query("COMMIT");
    return {
      rules: r.rows.map((row) => ({
        rule_id: row.rule_id, version: row.version, name: row.name, level: row.level,
        is_baseline: row.is_baseline, objectTypes: row.match_spec.object_types,
        actions: row.match_spec.actions, when: row.match_spec.when,
      })),
      defaultLevel: "review", // §3 门矩阵默认级别（写类动作无命中按 review，宁可错挂）
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** pg QueryResultRow 同形约束（server 不直接依赖 @types/pg；any 值位与 pg 原生一致） */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type QueryRow = { [column: string]: any };

/** scoped 只读（L7.1：RLS + workspace 谓词双保险，越权返回空） */
export async function scopedQuery<T extends QueryRow>(
  app: AppPool,
  scope: Scope,
  sql: string,
  params: unknown[],
): Promise<T[]> {
  const client = await app.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.workspace_id', $1, true)", [scope.workspaceId]);
    const r = await client.query<T>(sql, params);
    await client.query("COMMIT");
    return r.rows;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

function renderScriptRethrow(err: unknown): never {
  if (err instanceof RenderScriptError) {
    throw new TRPCError({
      code: err.code === "NOT_FOUND" ? "NOT_FOUND" : "BAD_REQUEST",
      message: err.message,
    });
  }
  throw err;
}

function preproductionRethrow(err: unknown): never {
  if (err instanceof ApprovedSourcePlanError) {
    throw new TRPCError({ code: ["SCOPE_INVALID", "SOURCE_ATTEMPT_INVALID", "SOURCE_HASH_INVALID"].includes(err.code)
      ? "BAD_REQUEST" : "PRECONDITION_FAILED", message: err.message, cause: err });
  }
  if (err instanceof ScenePolicyRouteError || err instanceof BuiltinCharacterSelectionError) {
    throw new TRPCError({
      code: err.kind === "catalog" ? "PRECONDITION_FAILED" : "BAD_REQUEST",
      message: err.message,
    });
  }
  if (err instanceof StudioWorkerError) throw new TRPCError({ code: "PRECONDITION_FAILED", message: err.message });
  throw err;
}

/** Validate only the explicit duration here; legacy platform/production fields keep their existing paths. */
function studioDurationOf(metadata?: Record<string, unknown>): number {
  const brief = metadata?.brief;
  if (!brief || typeof brief !== "object" || Array.isArray(brief)) return 30;
  try {
    return normalizeExplicitBriefDuration((brief as Record<string, unknown>).duration) ?? 30;
  } catch (error) {
    if (error instanceof PrdAuthorityError) {
      throw new TRPCError({ code: "BAD_REQUEST", message: error.message, cause: error });
    }
    throw error;
  }
}

/* ================= delivery：交付包 / 选变体 / 提返修（T-2026-0924-0071） ================= */

/** 交付域错误 → tRPC 错误码（路径越界按 FORBIDDEN，缺件按 NOT_FOUND，其余按业务拒绝） */
function deliveryRethrow(err: unknown): never {
  if (err instanceof DeliveryError) {
    const code = err.code === "not_found" ? "NOT_FOUND"
      : ["path_not_allowed", "scope_mismatch", "scope_required"].includes(err.code) ? "FORBIDDEN"
        : ["revision_conflict", "revision_busy"].includes(err.code) ? "CONFLICT"
          : err.code === "revision_io_failed" ? "INTERNAL_SERVER_ERROR"
        : err.code === "idempotency_conflict" || err.code === "shot_regeneration_required" || err.code === "artifact_too_large" || err.code === "delivery_unverified"
          ? "PRECONDITION_FAILED"
          : "BAD_REQUEST";
    throw new TRPCError({ code, message: err.message });
  }
  throw err;
}

/**
 * 交付域事件留痕（D16：与文件写入同一工作区作用域，事件进五元账本）。
 * 文件（selection.json / revision 单 / 作业日志）在工位侧落盘，事件在服务端补——两者都留痕才算完成。
 */
async function appendDeliveryEvent(
  ctx: { identity: { memberNo: string } },
  scope: Scope,
  event: {
    objectType: string; objectId: string; action: string;
    after: Record<string, unknown>; basis: string[];
    /**
     * 可选：同一事务内把这次动作沉淀成组织偏好记忆（evolve M3 偏好的写入侧）。
     * 与事件同一 COMMIT（D16）：要么"动作 + 偏好"都留下，要么都不留。
     */
    preference?: { memoryId: string; content: string; confidence: number } | null;
  },
): Promise<void> {
  const client = await getGatewayPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.workspace_id', $1, true)", [scope.workspaceId]);
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [scope.tenantId]);
    const appended = await gatewayAppendOnClient(client, { ...scope, actor: { id: ctx.identity.memberNo, type: "human" } }, {
      who: { type: "human", id: ctx.identity.memberNo },
      context: {
        tenant_id: scope.tenantId, workspace_id: scope.workspaceId,
        time: new Date().toISOString(), channel: "inapp",
      },
      object: { type: event.objectType, id: event.objectId },
      decision: { action: event.action, after: event.after, basis: event.basis },
      rule_impact: [],
    });
    if (event.preference) {
      /**
       * 先取旧来源（`FOR UPDATE` 锁行）再写：`upsertMemoryInTx` 的 ON CONFLICT 是**覆盖**语义，
       * 直接写会把历史归因冲掉（真机实测：第二次选择后 source_events 只剩最新一条）。
       * 合并去重后最多留 20 条，偏好要能回答"这条口味是从哪几次选择长出来的"。
       */
      const prior = await client.query<{ source_events: string[] | null }>(
        `SELECT source_events FROM org_memory WHERE memory_id = $1 FOR UPDATE`,
        [event.preference.memoryId],
      );
      const mergedEvents = [...new Set([...(prior.rows[0]?.source_events ?? []), appended.eventId])]
        .sort()
        .slice(-20);
      // 偏好内容经 workdata 的 maskText 脱敏后落库（与董事长反馈同一条路径）
      await upsertMemoryInTx(client, scope, {
        memoryId: event.preference.memoryId,
        scope: "workspace",
        kind: "preference",
        content: event.preference.content,
        sourceEvents: mergedEvents,
        confidence: event.preference.confidence,
      }, new MockEmbedder());
      /**
       * 置信度单调上调：`upsertMemoryInTx` 的 ON CONFLICT 只更新内容/来源，不动 confidence，
       * 这里显式按"选择次数"抬到目标值（只升不降，避免一次误点把长期口味打下去）。
       */
      await client.query(
        `UPDATE org_memory SET confidence = GREATEST(confidence, $2) WHERE memory_id = $1`,
        [event.preference.memoryId, event.preference.confidence],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * 交付包与返修：读（列表/详情/作业）+ 写（选变体/分诊落单/启动本地重合成）。
 *
 * 纪律：交付根由 `WORKLOOM_DELIVERY_DIR` 指定（默认 `<repo>/var/delivery`），只读交付根内的包；
 * 重合成不在请求内执行（spawn 作业 + 轮询）；命中画面内容的返修一律拒绝并指向 G8 人审。
 */
const deliveryRouter = router({
  /** 交付包列表（按创建时间倒序；无交付根时返回空列表） */
  list: protectedProcedure
    .input(z.object({ limit: z.number().int().min(1).max(100).default(20) }))
    .query(({ ctx, input }) => listDeliveryPackages({ scope: scopeOf(ctx.identity), limit: input.limit })),

  /** 单个交付包详情（母版/旁挂字幕/变体/差异实测/检查/返修历史/选择记录；媒体给签名 URL） */
  get: protectedProcedure
    .input(z.object({ dir: z.string().min(1).max(200) }))
    .query(({ ctx, input }) => {
      try {
        return readDeliveryPackage(input.dir, scopeOf(ctx.identity));
      } catch (err) {
        deliveryRethrow(err);
      }
    }),

  /**
   * 交付物取件（封面 / 成片 / 旁挂字幕文件）。
   *
   * 为什么不走独立 HTTP 路由：`apps/server/src/index.ts` 是舰队同步 PR 的常改文件（协议 §4 同文件后到者拒），
   * 交付界面不该为此常年排队；走行业域 tRPC 同时天然拿到 workspace 作用域与统一错误规约。
   * 体积上限内联返回 base64（默认 8MB），超出则报错并提示用本地播放器打开。
   */
  artifact: protectedProcedure
    .input(z.object({
      dir: z.string().min(1).max(200),
      ref: z.string().min(1).max(400),
      maxBytes: z.number().int().min(1024).max(64 * 1024 * 1024).optional(),
    }))
    .query(({ ctx, input }) => {
      try {
        return readDeliveryArtifact({ scope: scopeOf(ctx.identity), dir: input.dir, ref: input.ref, maxBytes: input.maxBytes });
      } catch (err) {
        deliveryRethrow(err);
      }
    }),

  /** 选变体：落选择记录 + 五元事件（用户最终选了哪个，这是变体默认集合的长期依据） */
  selectVariant: writeProcedure
    .input(z.object({
      dir: z.string().min(1).max(200),
      variantId: z.string().min(1).max(80),
      note: z.string().max(500).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const scope = scopeOf(ctx.identity);
      let selection;
      try {
        selection = selectDeliveryVariant({
          scope,
          dir: input.dir, variantId: input.variantId,
          note: input.note ?? null, by: ctx.identity.memberNo,
        });
      } catch (err) {
        deliveryRethrow(err);
      }
      await appendDeliveryEvent(ctx, scope, {
        objectType: "delivery_package", objectId: input.dir,
        action: "delivery.variant.selected",
        after: { variantId: selection.variantId, note: selection.note, at: selection.at,
          projectId: selection.projectId, revision: selection.revision, manifestSha256: selection.manifestSha256,
          sealSha256: selection.sealSha256, variantSha256: selection.variantSha256 },
        basis: ["用户在交付包里选择了风格变体（一个包多版本，选择即交付结论）"],
        /**
         * 选择结果回流组织偏好池：同一事务写入 preference 记忆，
         * 之后每次 ask/agent/quest 执行前都会被注入（见 packages/runtime/src/loop.ts），
         * 于是"用户爱暖调慢剪"这类口味会自然影响下一轮出片的变体默认值。
         */
        preference: {
          memoryId: deliveryPreferenceMemoryId(scope.workspaceId, selection.variantId),
          content: buildVariantPreferenceContent({
            projectId: selection.projectId,
            variantId: selection.variantId,
            variantName: selection.variant?.name ?? null,
            positioning: selection.variant?.positioning ?? null,
            style: selection.variant?.style ?? null,
            note: selection.note,
          }),
          confidence: deliveryPreferenceConfidence(selection.selectionCount),
        },
      });
      return {
        ...selection,
        preference: {
          memoryId: deliveryPreferenceMemoryId(scope.workspaceId, selection.variantId),
          confidence: deliveryPreferenceConfidence(selection.selectionCount),
          scope: "workspace" as const,
          note: "已写入组织偏好池（下一次 ask/agent/quest 执行前注入；反复选择同一风格会逐步抬高置信度）",
        },
      };
    }),

  /** 反馈分诊：规则表判归因/受影响层/是否需重生成镜头；同时落返修单（可选关闭落单） */
  triage: writeProcedure
    .input(z.object({
      dir: z.string().min(1).max(200),
      feedback: z.string().min(1).max(4000),
      record: z.boolean().default(true),
    }))
    .mutation(async ({ ctx, input }) => {
      const scope = scopeOf(ctx.identity);
      let outcome;
      try {
        outcome = await triageDeliveryFeedback(input.dir, input.feedback, scope);
      } catch (err) {
        deliveryRethrow(err);
      }
      let requestPath: string | null = null;
      if (input.record) {
        try {
          const recorded = recordRevisionRequest({
            scope,
            dir: input.dir, feedback: input.feedback,
            triage: outcome.triage, patchHint: outcome.patchHint, by: ctx.identity.memberNo,
          });
          requestPath = recorded.requestPath;
        } catch (err) {
          deliveryRethrow(err);
        }
        await appendDeliveryEvent(ctx, scope, {
          objectType: "delivery_package", objectId: input.dir,
          action: "delivery.revision.triaged",
          after: {
            feedback: input.feedback.slice(0, 500),
            kinds: outcome.triage.kinds ?? null,
            attributions: outcome.triage.attributions ?? null,
            layers: outcome.triage.layers ?? null,
            requiresShotRegeneration: outcome.triage.requiresShotRegeneration ?? null,
            requestPath: requestPath ? requestPath.split("/").slice(-3).join("/") : null,
          },
          basis: ["用户反馈经确定性规则表分诊：先判『后期能解决』还是『必须重生成画面』，再决定走本地重合成还是人审"],
        });
      }
      return { ...outcome, requestPath };
    }),

  /** 启动本地层增量重合成（spawn 工位 CLI；立刻返回 jobId，前端轮询 video.delivery.job） */
  startRevision: writeProcedure
    .input(z.object({
      dir: z.string().min(1).max(200),
      patch: z.record(z.string(), z.unknown()),
      expectedVersion: z.number().int().positive(),
      expectedProjectSha256: z.string().regex(/^[a-f0-9]{64}$/),
    }))
    .mutation(async ({ ctx, input }) => {
      const scope = scopeOf(ctx.identity);
      let job;
      try {
        job = await startDeliveryRevision({
          scope,
          dir: input.dir,
          patch: input.patch,
          expectedVersion: input.expectedVersion,
          expectedProjectSha256: input.expectedProjectSha256,
          by: ctx.identity.memberNo,
          /** 返修完成 → 新版本成片/封面自动进媒资库（T-2026-0926-0007；失败只记日志） */
          onCompleted: deliveryIngestHook(scope),
        });
      } catch (err) {
        deliveryRethrow(err);
      }
      await appendDeliveryEvent(ctx, scope, {
        objectType: "delivery_package", objectId: input.dir,
        action: "delivery.revision.started",
        after: {
          jobId: job.jobId, patch: input.patch,
          expectedVersion: job.expectedVersion, expectedProjectSha256: job.expectedProjectSha256,
          layers: (job.impact?.layers as unknown) ?? null,
          localOnly: (job.impact?.localOnly as unknown) ?? null,
        },
        basis: ["返修走本地层增量重合成：镜头不重新生成，复用层带哈希证据（G-DLV4/G-DLV7）"],
      });
      return job;
    }),

  /** 重合成作业状态（内存注册表；日志同时落盘 `<包>/revision-jobs/<jobId>.log`） */
  job: protectedProcedure
    .input(z.object({ jobId: z.string().min(1).max(120) }))
    .query(({ ctx, input }) => deliveryJobStatus(input.jobId, scopeOf(ctx.identity))),

  /** 某交付包（或缺省全部）的作业列表 */
  jobs: protectedProcedure
    .input(z.object({ dir: z.string().min(1).max(200).optional() }))
    .query(({ ctx, input }) => listDeliveryJobs(scopeOf(ctx.identity), input.dir)),
});

/* ================= studio：预生产流水线 ================= */

const studioRouter = router({
  /** Read-only effective policy projection for authenticated backend clients. */
  policy: protectedProcedure.query(() => effectiveVideoPolicy(process.env)),

  /** Marketing has the source-bound field worker; narrative uses the G6 checkpoint continuation. */
  promptRepairCapability: protectedProcedure
    .input(z.object({ projectId: z.string().min(1).max(200) }).strict())
    .query(async ({ ctx, input }) => {
      const project = await readProjectMeta(scopeOf(ctx.identity), input.projectId);
      return promptRepairCapabilityForKind(project?.kind ?? null);
    }),

  /** Read-only source/field plan. This query never dispatches an AI request. */
  promptRepairPlan: protectedProcedure
    .input(z.object({ projectId: z.string().min(1).max(200) }).strict())
    .query(async ({ ctx, input }) => {
      const scope = scopeOf(ctx.identity);
      const project = await readProjectMeta(scope, input.projectId);
      if (project?.kind === "marketing") {
        const g5 = await readG5PromptRepairPlan(scope, input.projectId, ctx.identity.memberNo, "marketing");
        if (g5) return g5;
      }
      return project?.kind === "narrative"
        ? readNarrativePromptRepairPlan(scope, input.projectId, ctx.identity.memberNo)
        : readPromptRepairPlan(scope, input.projectId);
    }),

  /** Explicit text repair; the digest identifies one durable operation across retries. */
  repairPrompts: writeProcedure
    .input(z.object({
      projectId: z.string().min(1).max(200),
      expectedLatestAttempt: z.number().int().positive(),
      planDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    }).strict())
    .mutation(async ({ ctx, input }) => {
      try {
        const scope = scopeOf(ctx.identity);
        const project = await readProjectMeta(scope, input.projectId);
        if (project?.kind === "marketing") {
          const g5 = await readG5PromptRepairPlan(scope, input.projectId, ctx.identity.memberNo, "marketing");
          if (g5?.kind === "ready" && g5.mode === NARRATIVE_G5_REPAIR_MODE) {
            return await repairG5PromptPrompts(scope, input, ctx.identity.memberNo, "marketing");
          }
          return await repairApprovedSourcePrompts(scope, input, startApprovedSourceRepairRun);
        }
        return project?.kind === "narrative"
          ? await repairNarrativePromptPrompts(scope, input, ctx.identity.memberNo)
          : await repairApprovedSourcePrompts(scope, input, startApprovedSourceRepairRun);
      }
      catch (error) { preproductionRethrow(error); }
    }),

  /**
   * 启动预生产（异步；projectId 缺省按 VID-nnn 口径生成；LLM 未配置明确拒绝）。
   *
   * T-2026-0925-0002：新增**自动化分流**。`route="auto"`（默认）时按意图判定走营销片
   * 还是叙事片；判不准返回 `{ kind: "clarify" }`（把选择交回用户，不立项、不花钱）。
   * `route="marketing"|"narrative"` 表示调用方已确认（例如用户在澄清后重提）。
   */
  start: writeProcedure
    .input(z.object({
      projectId: z.string().min(1).optional(),
      ...restartFields,
      controlVersion: z.number().int().positive().max(2147483647).optional(),
      intent: z.string().min(1).max(2000),
      metadata: z.record(z.string(), z.unknown()).optional(),
      /** 兼容旧字段：显式指定营销/叙事；与 route 同时给出时以 route 为准 */
      isMarketing: z.boolean().optional(),
      /** 管线选择：auto=按意图自动分流（默认） */
      route: z.enum(["auto", "marketing", "narrative"]).default("auto"),
    }))
    .mutation(async ({ ctx, input }) => {
      // Reject malformed explicit values before route arbitration, project SQL or any worker can run.
      const durationSec = studioDurationOf(input.metadata);
      validateRestart(input);
      const scope = scopeOf(ctx.identity);
      const inline = input.metadata?.shotControlPlan;
      if (input.metadata?.controlVersion !== undefined || (input.projectId && inline !== undefined)
        || (!input.projectId && input.controlVersion !== undefined)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "已有项目请用顶层 controlVersion。新项目请用 metadata.shotControlPlan。" });
      }
      if (input.controlVersion !== undefined && input.projectId) {
        const saved = await readControlPlan(scope, input.projectId);
        if (!saved.plan || saved.version !== input.controlVersion) {
          throw new TRPCError({ code: "CONFLICT", message: "STALE_REVISION 精控草稿版本与当前版本不符" });
        }
        input.metadata = { ...input.metadata, shotControlPlan: saved.plan, controlVersion: saved.version };
      } else if (inline !== undefined) {
        input.metadata = { ...input.metadata, shotControlPlan: validControlPlan(inline) };
      }
      if (input.metadata?.shotControlPlan) {
        const plan = validControlPlan(input.metadata.shotControlPlan);
        if (plan.shots.reduce((sum, shot) => sum + shot.duration, 0) !== durationSec) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "TIMING_UNSAT 精控镜长之和必须与项目时长一致" });
        }
      }
      const explicitRoute = input.route !== "auto"
        ? input.route
        : input.isMarketing === undefined
          ? undefined
          : input.isMarketing
            ? "marketing"
            : "narrative";

      if (input.projectId) {
        const prepared = await prepareProjectStart(scope, input.projectId, input);
        if (prepared.kind === "missing") throw new TRPCError({ code: "NOT_FOUND", message: "当前工作区没有此项目。" });
        if (prepared.kind === "blocked") throw new TRPCError({ code: "PRECONDITION_FAILED", message: prepared.message });
        const projectKind = prepared.source.pipelineKind === "marketing" ? "marketing" : "narrative";
        const decision = await routeVideoPipeline({
          text: input.intent,
          metadata: input.metadata,
          explicit: explicitRoute ?? projectKind,
        }, { llmCall: routeLlmCall(scope) });
        if (decision.route === "clarify") {
          return {
            kind: "clarify" as const,
            question: decision.clarify?.question ?? "补跑前请确认商品信息：商品名（必填）/品牌/品类。",
            missing: decision.clarify?.missing ?? ["product"],
            signals: decision.signals,
            via: decision.via,
          };
        }
        let runId: string;
        try {
          const selectedScenePolicy = resolveScenePolicyForIntent(input.intent, input.metadata);
          const selectedPlatform = resolvePlatformForIntent(input.intent, input.metadata);
          const launch = await startResumedRun(scope, {
            projectId: input.projectId,
            rawIntent: input.intent,
            intent: buildPipelineIntent(input.intent, {
              durationSec,
              aspectRatio: decision.route === "marketing" ? selectedPlatform.decision.aspectRatio : undefined,
              platform: selectedPlatform.decision.id,
            }),
            metadata: applyRouteToMetadata(input.metadata, decision),
            isMarketing: decision.route === "marketing",
            selectedScenePolicy,
            selectedPlatform,
          }, prepared.source);
          if (launch.kind !== "started") throw new TRPCError({ code: "CONFLICT", message: launch.kind === "busy"
            ? "项目已有执行者，本次没有启动新一轮。"
            : "PREPRODUCTION_CHECKPOINT_REQUIRED：原轮次或审批已变化，请核对原任务工作单。本次没有启动新一轮。" });
          runId = launch.runId;
        } catch (err) {
          preproductionRethrow(err);
        }
        const prior = prepared.source.prior;
        return { kind: "routed" as const, runId, projectId: input.projectId, pipeline: decision.route,
          ...(prior ? { mode: "restart" as const, sourceRunId: prior.runId, sourceAttempt: prior.attempt } : {}) };
      }

      const decision = await routeVideoPipeline({
        text: input.intent,
        metadata: input.metadata,
        explicit: explicitRoute,
      }, { llmCall: routeLlmCall(scope) });
      if (decision.route === "clarify") {
        return {
          kind: "clarify" as const,
          question: decision.clarify?.question ?? "这条片子走营销片还是叙事片？",
          missing: decision.clarify?.missing ?? ["route"],
          signals: decision.signals,
          via: decision.via,
        };
      }
      /**
       * 口播解说片分流（T-2026-0926-0008）：
       * 这条线不跑 vendor 预生产（情报/剧本/定妆/逐镜生成），而是"口播稿 + 配音 → 字级同步图文成片"，
       * 因此不在这里 async 起 run，而是建 kind='explainer' 项目 + v1 草稿分镜，
       * 把控制权交回调用方（后续走 video.explainer.shotbook → submit → finalize，每步都有门）。
       */
      if (decision.route === "explainer") {
        if (inline !== undefined) throw new TRPCError({ code: "BAD_REQUEST", message: "精控卡只支持营销或叙事片" });
        const draft = await createExplainerDraft(scope, {
          intent: input.intent,
          by: ctx.identity.memberNo,
        });
        return {
          kind: "routed" as const,
          runId: null,
          projectId: draft.projectId,
          shotbookId: draft.shotbookId,
          pipeline: "explainer" as const,
          next: [
            "video.explainer.saveScript（放正式口播稿；数字必须写汉字）",
            "video.explainer.shotbook（生成分镜）",
            "video.explainer.submit（准备段 + G8 渲染提交）",
            "video.explainer.finalize（机器闸 + 两遍 loudnorm + 入媒资库）",
          ],
          via: decision.via,
          signals: decision.signals,
        };
      }
      try {
        // 与「右栏派活识别出视频目标」共用同一条标准管线入口（studio-worker#startVideoProjectRun）
        const standardPlatform = resolvePlatformForIntent(input.intent, input.metadata);
        const started = await startVideoProjectRun(scope, {
          rawIntent: input.intent,
          customerMetadata: input.metadata ?? null,
          intent: buildPipelineIntent(input.intent, {
            durationSec,
            aspectRatio: decision.route === "marketing" ? standardPlatform.decision.aspectRatio : undefined,
            platform: standardPlatform.decision.id,
          }),
          metadata: applyRouteToMetadata(input.metadata, decision),
          platform: standardPlatform.decision.id,
          isMarketing: decision.route === "marketing",
          by: { id: ctx.identity.memberNo, type: "human" },
        });
        return {
          kind: "routed" as const,
          runId: started.runId,
          projectId: started.projectId,
          pipeline: decision.route,
          product: decision.product?.name ?? null,
          via: decision.via,
          effectivePolicy: effectiveVideoPolicy(process.env),
        };
      } catch (err) {
        preproductionRethrow(err);
      }
    }),

  /** 运行状态投影（run 注册表 + 当前待审批门；L7.1 跨工作区返回 null） */
  status: protectedProcedure
    .input(z.object({ runId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const effectivePolicy = effectiveVideoPolicy(process.env);
      const entry = getRun(input.runId, scopeOf(ctx.identity).workspaceId);
      if (!entry) {
        /**
         * 口播解说片的运行投影在 explainer 自己的注册表里（T-2026-0926-0008）：
         * 前端只认 runId，不需要知道背后是哪条管线，所以这里统一兜底一层。
         */
        const explainer = getExplainerRun(input.runId, scopeOf(ctx.identity).workspaceId);
        if (!explainer) {
          const scope = scopeOf(ctx.identity);
          const persisted = await new VideoPipelineRepository(scope).findByIntentContractId(`legacy:${input.runId}`);
          const response = persisted ? await new VideoPipelineQueryService(
            new VideoPipelineRepository(scope),
          ).status(persisted.runId) : await readPersistedPreproductionRun(scope, input.runId);
          return response ? { ...response, effectivePolicy, promptQuality: null } : null;
        }
        return {
          runId: explainer.runId,
          projectId: explainer.projectId,
          status: explainer.status,
          currentGate: explainer.stage,
          pendingApprovalId: null,
          startedAt: explainer.startedAt,
          finishedAt: explainer.finishedAt,
          error: explainer.error,
          resultSummary: explainer.resultSummary,
          effectivePolicy,
          promptQuality: null,
        };
      }
      return {
        runId: entry.runId,
        projectId: entry.projectId,
        status: entry.status,
        currentGate: entry.currentGate,
        pendingApprovalId: entry.pendingApprovalId,
        startedAt: entry.startedAt,
        finishedAt: entry.finishedAt,
        error: entry.error,
        resultSummary: entry.resultSummary,
        effectivePolicy: entry.effectivePolicy ?? effectivePolicy,
        promptQuality: entry.promptQuality ?? null,
      };
    }),

  /**
   * 工作区活跃度聚合（织伴「班组状态眼」的唯一服务端事实源）。
   *
   * 只读投影，两条真实信号：
   *  - run 注册表（进程内）：running / awaiting_approval / 近 15 分钟失败；
   *  - approvals 表：本工作区 pending 审批数（高风险门：花钱、对外发布）。
   * 不写库、不产生事件；轮询由客户端负责（织伴 20s 一拍）。
   */
  active: protectedProcedure.query(async ({ ctx }) => {
    const scope = scopeOf(ctx.identity);
    const summary = summarizeWorkspaceRuns(scope.workspaceId);
    const rows = await scopedQuery<{ n: string }>(
      getAppPool(),
      scope,
      `SELECT count(*)::text AS n FROM approvals WHERE workspace_id=$1 AND status='pending'`,
      [scope.workspaceId],
    );
    /**
     * X-01（第四轮实测，P0）：状态眼此前只认**进程内视频 run 注册表**——quest/agent/ask 的
     * 线程域完全不在投影里，于是"对话框派了活、右下角球一直待机"，且服务端重启后连视频 run 也归零。
     * 这里把线程域（与 approvals 同级的只读 SQL）并入活跃信号；注册表只保留视频管线的深水信息。
     */
    const threadRows = await scopedQuery<{ running: string; pending: string; failed: string }>(
      getAppPool(),
      scope,
      `SELECT count(*) FILTER (WHERE status='running')::text AS running,
              count(*) FILTER (WHERE status='pending_review')::text AS pending,
              count(*) FILTER (WHERE status='failed' AND updated_at > now() - interval '15 minutes')::text AS failed
         FROM threads WHERE workspace_id=$1`,
      [scope.workspaceId],
    );
    const threadRunning = Number(threadRows[0]?.running ?? 0);
    const threadPendingReview = Number(threadRows[0]?.pending ?? 0);
    const threadFailedRecent = Number(threadRows[0]?.failed ?? 0);
    return {
      activeRuns: summary.running + summary.awaitingApproval + threadRunning,
      running: summary.running + threadRunning,
      awaitingApproval: summary.awaitingApproval,
      pendingApprovals: Number(rows[0]?.n ?? 0),
      failedRecent: summary.failedRecent + threadFailedRecent,
      activeRunIds: summary.activeRunIds,
      /** 线程域明细（quest/agent/ask）：织伴状态眼与"班组在忙什么"同源 */
      threads: {
        running: threadRunning,
        pendingReview: threadPendingReview,
        failedRecent: threadFailedRecent,
      },
    };
  }),

  /** 同轮接续只认原工作单绑定，操作人来自已授权成员。 */
  continuePrompts: writeProcedure
    .input(z.object({
      projectId: checkpointId, ...checkpointBinding,
      expectedOutputSha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    }).strict())
    .mutation(async ({ ctx, input }) => {
      try {
        const resumed = await continuePromptCheckpoint(scopeOf(ctx.identity), { ...input, operatorId: ctx.identity.memberNo });
        return input.expectedOutputSha256 ? { ...resumed, sourceOutputSha256: input.expectedOutputSha256 } : resumed;
      } catch (error) { preproductionRethrow(error); }
    }),

  /** 仅补交已由服务端登记的原结果，不创建运行或调用模型。 */
  reconcilePrompts: writeProcedure
    .input(z.object({
      projectId: checkpointId, ...checkpointBinding,
      expectedOutputSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    }).strict())
    .mutation(async ({ ctx, input }) => {
      const scope = scopeOf(ctx.identity);
      const result = await reconcileG3Result(scope, { ...input, operatorId: ctx.identity.memberNo });
      // The worker may still be in this process's registry with the local
      // commit error. Refresh that projection only from the committed row.
      const entry = getRun(result.runId, scope.workspaceId);
      if (entry?.status === "failed" && entry.projectId === result.projectId && !entry.pendingApprovalId) {
        const saved = await readPersistedPreproductionRun(scope, result.runId);
        if (saved?.projectId === result.projectId && saved.resultSummary.attempt === result.attempt
          && saved.status === (result.success ? "finished" : "failed") && entry === getRun(result.runId, scope.workspaceId)) {
          Object.assign(entry, { status: saved.status, finishedAt: saved.finishedAt, error: saved.error,
            resultSummary: saved.resultSummary, currentGate: null });
        }
      }
      return result;
    }),

  /** 默认只检查预生产断点。审批与轮询沿用原路径，启动新一轮需要显式绑定原运行与轮次。 */
  resume: writeProcedure
    .input(z.object({
      projectId: z.string().min(1),
      ...restartFields,
      fromStage: z.string().min(1).max(64).optional(),
      intent: z.string().max(2000).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const scope = scopeOf(ctx.identity);
      validateRestart(input);
      try {
        return await resumeProject(scope, {
          ...input,
          startRun: (runInput, source) => startResumedRun(scope, runInput, source),
          actor: { id: ctx.identity.memberNo, type: "human" },
        });
      } catch (err) {
        preproductionRethrow(err);
      }
    }),

  /** 档案只读视图（任务详情页「制片档案」标签数据源）：manifest + 台账 + 最近 20 条事件 + 关联发现 */
  archive: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => readArchiveSummary(scopeOf(ctx.identity), input.projectId)),
});

/* ================= cms：渲染脚本 CMS（§6） ================= */

const cmsRouter = router({
  controlPlan: protectedProcedure
    .input(z.object({ projectId: checkpointId, version: z.number().int().positive().max(2147483647).optional() }).strict())
    .query(({ ctx, input }) => readControlPlan(scopeOf(ctx.identity), input.projectId, input.version)),

  saveControlPlan: writeProcedure
    .input(z.object({ projectId: checkpointId, expectedVersion: z.number().int().nonnegative().max(2147483646), plan: shotControlPlanSchema }).strict())
    .mutation(({ ctx, input }) => saveControlPlan(scopeOf(ctx.identity), ctx.identity.memberNo, input)),

  /**
   * 创建初版脚本（v1，draft）：预生产镜头卡 → 渲染脚本的第一步。
   *
   * 为什么必须有：`saveScriptVersion` 只做"新版本"（`新版本需已有 v1`），此前没有任何
   * tRPC 入口能建 v1 —— 真机 2026-09-21 实测出片链路止步于
   * `渲染脚本 <key> 不存在，须先 create`，只能直连数据库插行。此入口补上"镜头卡进管线"的正门。
   * 已存在的 key 明确拒绝（避免覆盖他人版本链），改版本请用 video.cms.saveScriptVersion。
   */
  createScript: writeProcedure
    .input(z.object({
      scriptKey: z.string().min(1).max(120),
      projectId: z.string().min(1).max(120),
      shotId: z.string().min(1).max(80),
      md: z.string().min(1),
      fields: z.record(z.string(), z.unknown()).optional(),
      charCheck: z.record(z.string(), z.unknown()).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const scope = scopeOf(ctx.identity);
      const existing = await scopedQuery<{ id: string; version: number }>(
        getAppPool(), scope,
        `SELECT id, version FROM render_scripts WHERE workspace_id=$1 AND script_key=$2 ORDER BY version DESC LIMIT 1`,
        [scope.workspaceId, input.scriptKey],
      );
      if (existing[0]) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `渲染脚本 ${input.scriptKey} 已存在（v${existing[0].version}）：新版本请用 video.cms.saveScriptVersion`,
        });
      }
      try {
        return await createRenderScript(getAppPool(), getGatewayPool(), scope, {
          scriptKey: input.scriptKey,
          projectId: input.projectId,
          shotId: input.shotId,
          md: input.md,
          fields: input.fields,
          charCheck: input.charCheck,
          by: ctx.identity.memberNo,
        });
      } catch (err) {
        renderScriptRethrow(err);
      }
    }),

  /** 按项目列出全部脚本版本（片库·脚本页数据源） */
  listScripts: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      return listRenderScripts(getAppPool(), scopeOf(ctx.identity), input.projectId);
    }),

  /** 单版本详情（MD 正文 + 字段 JSON + 字符数校验快照；L7.1 越权返回 null） */
  getScript: protectedProcedure
    .input(z.object({ scriptId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const scope = scopeOf(ctx.identity);
      const rows = await scopedQuery<RenderScriptRow>(
        getAppPool(), scope,
        `SELECT * FROM render_scripts WHERE workspace_id=$1 AND id=$2`,
        [scope.workspaceId, input.scriptId],
      );
      return rows[0] ?? null;
    }),

  /** 保存即新版本（§6 本地编辑纪律：parent_version 链 + diff 摘要；事件随版本行同一 COMMIT） */
  saveScriptVersion: writeProcedure
    .input(z.object({
      scriptKey: z.string().min(1),
      md: z.string().min(1),
      fields: z.record(z.string(), z.unknown()).optional(),
      charCheck: z.record(z.string(), z.unknown()).optional(),
      expectedVersion: z.number().int().positive().optional(),
      diffSummary: z.string().default("工作台手工编辑"),
    }))
    .mutation(async ({ ctx, input }) => {
      try {
        return await newRenderScriptVersion(getAppPool(), getGatewayPool(), scopeOf(ctx.identity), input.scriptKey, {
          md: input.md,
          fields: input.fields,
          charCheck: input.charCheck,
          expectedVersion: input.expectedVersion,
          diffSummary: input.diffSummary,
          by: ctx.identity.memberNo,
        });
      } catch (err) {
        renderScriptRethrow(err);
      }
    }),

  /** G8 system-policy decision (draft → approved, never creates an approvals row) */
  approveScript: writeProcedure
    .input(z.object({ scriptKey: z.string().min(1), version: z.number().int().min(1) }))
    .mutation(async ({ ctx, input }) => {
      try {
        const scope = scopeOf(ctx.identity);
        const script = (await scopedQuery<RenderScriptRow & { md: string; fields: Record<string, unknown> }>(
          getAppPool(), scope,
          `SELECT * FROM render_scripts WHERE workspace_id=$1 AND script_key=$2 AND version=$3`,
          [scope.workspaceId, input.scriptKey, input.version],
        ))[0];
        if (!script) throw new RenderScriptError("NOT_FOUND", `渲染脚本 ${input.scriptKey} v${input.version} 不存在`);
        if (script.char_check?.requiresRecompile === true) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "手改稿需重编并重新审核，不能沿用原批准。" });
        }
        const { rules, defaultLevel } = await loadActiveRules(getAppPool(), scope);
        const verdict = judge({
          object: { type: "render_script", id: script.id },
          action: "render.submit",
          params: { scriptKey: input.scriptKey, version: input.version },
          context: {
            render_auto: renderSubmitAutoAllowed(),
            project_compute_used: 0,
            project_compute_cap: Number.MAX_SAFE_INTEGER,
          },
        }, rules, defaultLevel);
        const factHash = sha256Json({
          scriptKey: input.scriptKey,
          version: input.version,
          projectId: script.project_id,
          shotId: script.shot_id,
          md: script.md,
          fields: script.fields,
        });
        const auto = await evaluateAndRecordVideoAutoApproval(
          getGatewayPool(),
          scope,
          { type: "render_script", id: script.id },
          {
            gateKey: "G8",
            action: "render.script.approve",
            artifactSha256: factHash,
            factHash,
            expectedFactHash: factHash,
            deterministicChecks: [{
              id: "render-script-current-version",
              category: "deterministic",
              status: script.status === "draft" ? "passed" : "failed",
              detail: `current script status is ${script.status}`,
              evidenceRef: script.id,
              ...(script.status === "draft" ? {} : { repairClass: "no_repair" as const }),
            }],
            budget: {
              status: "not_applicable",
              detail: "script-version approval does not dispatch a provider request; render.submit rechecks the live budget",
              evidenceRef: `script:${script.id}:budget`,
            },
            qualification: {
              status: "passed",
              detail: "the exact script version, project and shot are bound into the request hash",
              evidenceRef: script.id,
            },
            permission: {
              status: "passed",
              detail: "current member and workspace are authorized for the video CMS",
              evidenceRef: `${scope.tenantId}/${scope.workspaceId}/${ctx.identity.memberNo}`,
            },
            fence: {
              status: verdict.level === "block" ? "failed" : "passed",
              level: verdict.level,
              detail: verdict.triggeredBy.join("；") || `fence level ${verdict.level}`,
              evidenceRef: `fence:render.script.approve:${verdict.impacts.map((impact) => `${impact.rule_id}@${impact.version}`).join(",") || "default"}`,
              triggeredBy: verdict.triggeredBy,
            },
            evidenceRefs: [{
              id: `render-script:${script.id}`,
              kind: "rule",
              sha256: factHash,
              ref: `render-script/${script.id}`,
            }],
          },
        );
        const refusal = autoApprovalRefusal(auto);
        if (refusal) {
          throw new TRPCError({
            code: auto.outcome === "blocked" ? "FORBIDDEN" : "PRECONDITION_FAILED",
            message: `G8 系统自动裁决 ${refusal}`,
          });
        }
        return await systemAutoApprove(
          getAppPool(), getGatewayPool(), scope,
          input.scriptKey, input.version, {
            decisionEventId: auto.eventId,
            policyId: auto.receipt.policyId,
            policyVersion: auto.receipt.policyVersion,
            evidenceDigest: auto.receipt.evidenceDigest,
            checks: auto.checks as unknown as Array<Record<string, unknown>>,
          },
        );
      } catch (err) {
        renderScriptRethrow(err);
      }
    }),
});

/* ================= render：Seedance 提交（G8 围栏） ================= */

/**
 * 从渲染脚本解出**计划时长**（T-2026-0925-0001）。
 *
 * 背景：`render_scripts.fields` 此前恒为 `{}`，时长只写在人读的 md 行（`render-scripts.ts:63-68`），
 * 提交侧因此只能拿到调用方手填值，缺省时回落 `estimatedSeconds=30` —— 于是"计划 8–12s 的镜头
 * 按 30s 烧额度"（2.5–3.75×）且与镜头卡完全脱钩。
 * 取值优先级：`fields.durationSec` → md 的「时长: Ns」→ null（由调用方决定是否拒绝）。
 */
export function plannedDurationOf(script: { fields?: unknown; md?: string }): {
  seconds: number | null;
  source: "script-fields" | "script-md" | null;
} {
  const fields = (script.fields ?? {}) as Record<string, unknown>;
  const direct = Number(fields.durationSec ?? fields.duration_sec ?? fields["时长"]);
  if (Number.isFinite(direct) && direct > 0) return { seconds: Math.round(direct), source: "script-fields" };
  const md = String(script.md ?? "");
  const matched = /(?:时长|duration)\s*[:：]\s*([0-9]+(?:\.[0-9]+)?)\s*s?/i.exec(md);
  if (matched) {
    const value = Number(matched[1]);
    if (Number.isFinite(value) && value > 0) return { seconds: Math.round(value), source: "script-md" };
  }
  return { seconds: null, source: null };
}

const renderRouter = router({
  /**
   * 渲染提交（§6 三档模式 manual/batch/auto；G8 烧额度门）：
   * 围栏 block → 403。enforce 下逐镜核销任务或人工授权，提交前仍须通过系统策略。
   * 正式资格提供完整 canonical 输入；旧字段只允许与已审值一致，不能后置覆盖或夹紧。
   */
  submit: writeProcedure
    .input(z.object({
      qualificationToken: z.string().min(1).max(24000).optional(),
      scriptId: z.string().min(1).optional(),
      mode: z.enum(["manual", "batch", "auto"]).optional(),
      /** 模型目录 id（缺省取 WORKLOOM_VIDEO_DEFAULT_MODEL 或目录首个可用视频模型） */
      modelId: z.string().min(1).optional(),
      /** 成片时长（秒）；缺省回退 estimatedSeconds，并夹紧到模型 limits（回报 clamped） */
      durationSec: z.number().int().min(1).max(120).optional(),
      aspectRatio: z.string().max(16).optional(),
      resolution: z.string().max(16).optional(),
      generateAudio: z.boolean().optional(),
      /**
       * 图生视频首帧（URL）。
       * 真人肖像不接受直传图片（平台审核拦截 `InputImageSensitiveContentDetected.PrivacyInformation`），
       * 必须走方舟「已授权真人素材」：`asset://asset-2026...`（见《录入真人形象素材》）。
       */
      firstFrameUrl: z.union([z.string().url(), z.string().regex(/^asset:\/\/[A-Za-z0-9._-]{6,}$/, "asset://<asset ID>")]).optional(),
      /** 参考图（定妆照等，最多 4 张；支持 https URL 或方舟 asset:// 授权素材） */
      referenceImageUrls: z.array(
        z.union([z.string().url(), z.string().regex(/^asset:\/\/[A-Za-z0-9._-]{6,}$/, "asset://<asset ID>")])
      ).max(4).optional(),
      /** 视频参考（官方 SDK 的 video_url content；最多 2 条） */
      referenceVideoUrls: z.array(z.string().url()).max(2).optional(),
      /** 音频参考（音频驱动口播；最多 1 条） */
      referenceAudioUrls: z.array(z.string().url()).max(1).optional(),
      /** 复现种子（写入 render_jobs 便于对比与复盘） */
      seed: z.number().int().optional(),
      /** 平台水印开关（默认关闭） */
      watermark: z.boolean().optional(),
      /** 固定机位（口播/棚拍） */
      cameraFixed: z.boolean().optional(),
      /** 返回尾帧（供下一镜 first_frame 接力） */
      returnLastFrame: z.boolean().optional(),
      /** 服务档位：default（终稿）| flex（草稿，成本更低） */
      serviceTier: z.enum(["default", "flex"]).optional(),
      /** 幂等键（缺省由提交服务按完整请求指纹生成） */
      idempotencyKey: z.string().max(200).optional(),
      /** 预计渲染秒数（额度台账计量基准；兼容旧调用，默认 30s） */
      estimatedSeconds: z.number().int().min(1).max(600).optional(),
      /** 超套餐额度时显式确认按量实扣（v3.0 渲染台账 G8 前置预算闸） */
      allowOverage: z.boolean().default(false),
      /** 续接逐镜人工授权时提供。任务授权仅来自服务端，不能通过本接口指定。 */
      g8ApprovalId: z.string().min(1).max(200).optional(),
    }).strict())
    .mutation(async ({ ctx, input }) => {
      const scope = scopeOf(ctx.identity);
      const app = getAppPool();
      if (!input.qualificationToken && !input.g8ApprovalId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "QUALIFICATION_REQUIRED：请先通过 video.production.qualifyShot 审核当前服务预生产镜头" });
      let qualificationToken: string;
      let qualified: Awaited<ReturnType<typeof loadQualifiedRenderInput>>;
      try {
        qualificationToken = input.qualificationToken ?? await recoverG8Qualification({ app, scope, approvalId: input.g8ApprovalId! });
        qualified = await loadQualifiedRenderInput(app, scope, qualificationToken);
      }
      catch (error) {
        if (error instanceof SubmissionError) throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.message, cause: error });
        throw error;
      }
      const { script, modelId, mode, params: canonicalParams } = qualified;
      if ((input.scriptId !== undefined && input.scriptId !== script.id)
        || (input.modelId !== undefined && input.modelId !== modelId) || (input.mode !== undefined && input.mode !== mode)) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "QUALIFICATION_REQUEST_MISMATCH：脚本、模型或模式与已审请求不一致" });
      }
      for (const key of ["durationSec", "aspectRatio", "resolution", "generateAudio", "firstFrameUrl", "referenceImageUrls", "referenceVideoUrls", "referenceAudioUrls", "seed", "watermark", "cameraFixed", "returnLastFrame", "serviceTier"] as const) {
        if (input[key] !== undefined && canonicalRenderJson(input[key]) !== canonicalRenderJson(canonicalParams[key] ?? null)) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: `QUALIFICATION_REQUEST_MISMATCH：${key} 与已审请求不一致，请按新参数重新审核` });
        }
      }
      const durationSec = canonicalParams.durationSec!;
      if (input.estimatedSeconds !== undefined && input.estimatedSeconds !== durationSec) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "QUALIFICATION_REQUEST_MISMATCH：预计时长必须与已审计划一致" });
      const chosen = getModel(modelId);
      if (!chosen) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "正式资格使用的模型已不可用" });
      const modeParams = { mode, scriptKey: script.script_key, version: script.version };
      const clamped = false;
      const durationProvenance = { source: "script-fields" as const, planSeconds: durationSec,
        requestedSeconds: durationSec, mismatchSeconds: 0, strict: true };

      const tierRejection = serviceTierRejectionReason(canonicalParams.serviceTier);
      if (tierRejection && !qualified.reconciliationOnly) throw new TRPCError({ code: "BAD_REQUEST", message: tierRejection });

      const monthStart = new Date();
      monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
      const usageRows = await scopedQuery<{ total: string | null }>(
        app, scope,
        `SELECT COALESCE(SUM((payload->'decision'->'after'->>'estimated_seconds')::numeric),0)::text AS total
         FROM biz_events
         WHERE workspace_id=$1 AND payload->'decision'->>'action'='render.submit'
           AND (payload->'context'->>'time')::timestamptz >= $2`,
        [scope.workspaceId, monthStart.toISOString()],
      );
      const usedSeconds = Number(usageRows[0]?.total ?? 0);
      const budget = checkRenderBudget({
        plan: planTierToPlanId(ctx.identity.plan),
        usedSeconds,
        requestSeconds: durationSec,
        allowOverage: input.allowOverage,
      });
      if (!qualified.reconciliationOnly && !budget.allowed) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: budget.reason ?? "渲染额度不足" });
      }

      // ── 成本上限闸（T-2026-0921-0002）：秒数配额之外再压一道"真金白银"闸（USD/CNY） ──
      const est = estimateCost(chosen, { seconds: durationSec });
      if (!qualified.reconciliationOnly && loadPipelineFeatureFlags(process.env).promptContract === "enforce"
        && (typeof est.cny !== "number" || !Number.isFinite(est.cny) || est.cny < 0)) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "G8 成本无法核实，禁止进入付费授权或供应商提交" });
      }
      const estimatedCny = est.cny ?? 0;
      const spend = await renderSpendCny(app, scope);
      const capCheck = checkCostCaps({
        spentDayCny: spend.day, spentMonthCny: spend.month, estCny: estimatedCny, caps: costCaps(),
      });
      if (!qualified.reconciliationOnly && !capCheck.allowed) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: capCheck.reason ?? "渲染成本超出上限" });
      }

      // G8/G11: every review is converted by the versioned policy only after
      // qualification, fact, budget, permission and fence evidence is current.
      const { rules, defaultLevel } = await loadActiveRules(app, scope);
      const computeCap = Number(process.env.WORKLOOM_PROJECT_COMPUTE_CAP ?? 0);
      const computeCapValue = Number.isFinite(computeCap) && computeCap > 0 ? computeCap : Number.MAX_SAFE_INTEGER;
      const verdict = judge({
        object: { type: "render_script", id: script.id },
        action: "render.submit",
        params: modeParams,
        context: {
          render_auto: renderSubmitAutoAllowed(),
          project_compute_used: usedSeconds,
          project_compute_cap: computeCapValue,
        },
      }, rules, defaultLevel);
      const requestHash = qualified.requestHash;
      const flags = loadPipelineFeatureFlags(process.env);
      const needsG8 = !qualified.reconciliationOnly && flags.promptContract === "enforce";
      const computeLimitReached = verdict.impacts.some((impact) => impact.rule_id === "G11");
      // Preserve one-use grants on an already blocked request. The policy still records the refusal.
      const blocked = flags.systemAutoApproval !== "enforce" || verdict.level === "block" || computeLimitReached;
      if (needsG8 && input.idempotencyKey?.trim() && input.idempotencyKey.trim() !== `render:${requestHash}`) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "QUALIFICATION_IDEMPOTENCY_MISMATCH: 正式资格只能使用绑定的幂等键" });
      }
      let g8ApprovalCheck: AutoApprovalCheck | null = null;
      if (needsG8 && !blocked) {
        try {
          const approval = await requireOrConsumeG8Approval({
            app,
            scope,
            actor: ctx.identity.memberNo,
            actorRole: ctx.identity.role,
            script,
            modelId,
            params: canonicalParams,
            compiled: qualified.compiled,
            qualificationId: qualified.qualificationId,
            requestHash: qualified.requestHash,
            estimatedCny,
            allowOverage: input.allowOverage,
            approvalId: input.g8ApprovalId,
          });
          if (approval.status === "awaiting_approval") {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: `G8_HUMAN_APPROVAL_REQUIRED:${approval.approvalId}`,
            });
          }
          const taskAuthorized = approval.via === "task-authorization";
          g8ApprovalCheck = {
            id: taskAuthorized ? "g8-task-paid-authorization" : "g8-human-paid-authorization",
            category: "deterministic",
            status: "passed",
            detail: taskAuthorized
              ? `系统已核对任务授权 ${approval.approvalId} 与当前证书并一次性消费`
              : `人工付费授权 ${approval.approvalId} 已绑定当前证书并一次性消费`,
            evidenceRef: `approval:${approval.approvalId}:${approval.bindingSha256}`,
          };
        } catch (error) {
          if (error instanceof TRPCError) throw error;
          if (error instanceof G8ApprovalError) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: error.message,
              cause: error,
            });
          }
          throw error;
        }
      }

      const policyArtifactHash = sha256Json({
        qualificationId: qualified.qualificationId,
        requestHash,
        payloadHash: qualified.compiled.payloadHash ?? null,
        compiled: qualified.compiled,
      });
      const auto = await evaluateAndRecordVideoAutoApproval(
        getGatewayPool(),
        scope,
        { type: "render_script", id: script.id },
        {
          gateKey: "G8",
          action: "render.submit",
          artifactSha256: policyArtifactHash,
          factHash: policyArtifactHash,
          expectedFactHash: policyArtifactHash,
          deterministicChecks: [
            {
              id: "qualified-source-current",
              category: "deterministic",
              status: "passed",
              detail: "qualification token binds the current preproduction source and prompt bytes",
              evidenceRef: qualified.qualificationId,
            },
            {
              id: "canonical-request-current",
              category: "deterministic",
              status: "passed",
              detail: "request fields and provider payload match the qualified canonical request",
              evidenceRef: requestHash,
            },
            ...(g8ApprovalCheck ? [g8ApprovalCheck] : []),
            {
              id: "render-budget",
              category: "deterministic",
              status: budget.allowed && capCheck.allowed ? "passed" : "failed",
              detail: budget.allowed && capCheck.allowed
                ? "monthly seconds and cash caps both allow this request"
                : budget.reason ?? capCheck.reason ?? "render budget rejected",
              evidenceRef: `budget:${usedSeconds}:${durationSec}:${est.cny}`,
              ...(budget.allowed && capCheck.allowed ? {} : { repairClass: "no_repair" as const }),
            },
          ],
          budget: {
            status: budget.allowed && capCheck.allowed && !computeLimitReached
              ? "passed" : "failed",
            detail: computeLimitReached
              ? "G11 project compute cap was reached"
              : `used=${usedSeconds}s request=${durationSec}s estimate=CNY ${est.cny}`,
            evidenceRef: `budget:${qualified.qualificationId}`,
          },
          qualification: {
            status: "passed",
            detail: `production qualification ${qualified.qualificationId} is current`,
            evidenceRef: qualified.qualificationId,
          },
          permission: {
            status: "passed",
            detail: "current member and workspace may submit the qualified render",
            evidenceRef: `${scope.tenantId}/${scope.workspaceId}/${ctx.identity.memberNo}`,
          },
          fence: {
            status: "passed",
            level: verdict.level,
            detail: verdict.triggeredBy.join("；") || `fence level ${verdict.level}`,
            evidenceRef: `fence:render.submit:${verdict.impacts.map((impact) => `${impact.rule_id}@${impact.version}`).join(",") || "default"}`,
            triggeredBy: verdict.triggeredBy,
          },
          evidenceRefs: [{
            id: `qualification:${qualified.qualificationId}`,
            kind: "rule",
            sha256: policyArtifactHash,
            ref: `qualification/${qualified.qualificationId}`,
          }],
        },
      );
      const refusal = autoApprovalRefusal(auto);
      if (!qualified.reconciliationOnly && refusal) {
        throw new TRPCError({
          code: auto.outcome === "blocked" ? "FORBIDDEN" : "PRECONDITION_FAILED",
          message: `G8 系统自动裁决 ${refusal}`,
        });
      }

      if (needsG8 && !g8ApprovalCheck) {
        throw new TRPCError({ code: "FORBIDDEN", message: "G8_APPROVAL_REQUIRED: 缺少已核销的逐镜付费授权" });
      }

      // ── 提交（唯一写入口 submitGenJob）：幂等键去重 + 供应商降级链 + 参数 + 报价 + D16 同事务 ──
      let submitted: Awaited<ReturnType<typeof submitGenJob>>;
      try { submitted = await submitGenJob({
        app,
        gateway: getGatewayPool(),
        scope,
        actor: ctx.identity.memberNo,
        script: {
          id: script.id, project_id: script.project_id, shot_id: script.shot_id,
          script_key: script.script_key, version: script.version, status: script.status,
          md: script.md, fields: script.fields as Record<string, unknown> | null,
        },
        modelId,
        mode,
        params: canonicalParams,
        qualificationToken,
        /** 默认键由提交服务基于完整请求派生；显式键须与已绑定内容一致。 */
        idempotencyKey: input.idempotencyKey?.trim() || undefined,
      fenceLevel: auto.outcome === "passed" ? "auto" : verdict.level,
      fenceImpacts: verdict.impacts,
      budgetOverageSeconds: budget.overageSeconds,
      durationProvenance
    }); } catch (error) {
      if (error instanceof SubmissionError) throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.message, cause: error });
      throw error;
    }

      /**
       * 环节台账（T-2026-0926-0002，规格书 §6.3 改动 A）：
       * 提交成功记 done；`deduped=true`（幂等键命中旧 job）**不新开 attempt**，只留一条 skipped 事件——
       * 把"没做事"记成一次执行会污染监控的失败率与成本统计。
       */
      const archiveHandle = makeStageArchive(scope, script.project_id);
      if (archiveHandle) {
        try {
          await logStageOutcome(archiveHandle.store, archiveHandle.ledger, {
            stageId: "renderSubmit",
            status: submitted.deduped ? "skipped" : "done",
            skipReason: submitted.deduped ? "idempotency-key 命中既有 job（不重复烧额度）" : null,
            input: {
              scriptId: script.id, scriptKey: script.script_key, scriptVersion: script.version,
              mode, modelId, durationSec, fenceLevel: auto.outcome === "passed" ? "auto" : verdict.level,
              idempotencyKey: submitted.idempotencyKey,
              requestHash: submitted.requestHash,
            },
            output: {
              jobId: submitted.jobId, taskId: submitted.taskId, provider: submitted.provider,
              providerModel: submitted.providerModel, estCny: submitted.estCny, mock: submitted.mock,
              deduped: submitted.deduped, degraded: submitted.degraded,
            },
            cost: { cashCny: submitted.estCny ?? null },
            runId: null,
          });
        } catch (err) {
          console.error(`[video.render.submit] 档案记账失败（不影响提交）: ${(err as Error).message}`);
        }
      }

      return {
        jobId: submitted.jobId,
        taskId: submitted.taskId,
        mock: submitted.mock,
        provider: submitted.provider,
        providerModel: submitted.providerModel,
        estUsd: submitted.estUsd,
        estCny: submitted.estCny,
        deduped: submitted.deduped,
      durationSec,
      clamped,
      durationProvenance,
        level: verdict.level,
        budget: { usedSeconds, overageSeconds: budget.overageSeconds },
      };
    }),

  /** 渲染轮询回填（v3.0 异步任务制第二步）：submitted/rendering → done/failed + render.complete/failed 事件 */
  poll: writeProcedure
    .input(z.object({ limit: z.number().int().min(1).max(100).default(20) }).optional())
    .mutation(async ({ ctx, input }) => {
      return pollRenderJobs(getAppPool(), getGatewayPool(), scopeOf(ctx.identity), { limit: input?.limit });
    }),
});

/* ================= publish：全平台 RPA 发布（§7，G9） ================= */

/**
 * G9 围栏上下文（T-2026-0921-0002 修复）：
 * 基线规则 G9a 读 `context.platform_first_use`、G9b 读 `context.account_daily_published`；
 * 旧实现未提供这两个值 → 求值异常 → fail-closed（block），发布任务永远建不出来。
 * 这里按"该账号当日已成功发布数"和"该账号在该平台是否已成功发布过"补齐上下文。
 */
async function publishFenceContext(
  app: AppPool, scope: Scope, accountId: string, platform: string,
): Promise<{ account_daily_published: number; platform_first_use: boolean }> {
  const rows = await scopedQuery<{ day: string; ever: string }>(
    app, scope,
    `SELECT
       (SELECT count(*) FROM publish_tasks
         WHERE workspace_id=$1 AND account_id=$2 AND status='succeeded'
           AND executed_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai'))::text AS day,
       (SELECT count(*) FROM publish_tasks
         WHERE workspace_id=$1 AND account_id=$2 AND platform=$3 AND status='succeeded')::text AS ever`,
    [scope.workspaceId, accountId, platform],
  );
  return {
    account_daily_published: Number(rows[0]?.day ?? 0),
    platform_first_use: Number(rows[0]?.ever ?? 0) === 0,
  };
}

const publishRouter = router({
  /**
   * 发布任务入队（G9 系统策略：资格/权利/围栏全部通过才入队；
   * block 直接失败关闭，不创建 approvals 或 pending_review）
   */
  createTask: writeProcedure
    .input(z.object({
      platform: PlatformSchema,
      accountId: z.string().min(1),
      assetId: z.string().min(1).optional(),
      videoPath: z.string().min(1),
      coverPath: z.string().min(1).optional(),
      caption: z.string().max(2000).default(""),
      tags: z.array(z.string()).default([]),
      scheduleAt: z.iso.datetime({ offset: true }).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const scope = scopeOf(ctx.identity);
      const app = getAppPool();
      const { rules, defaultLevel } = await loadActiveRules(app, scope);
      const fenceContext = await publishFenceContext(app, scope, input.accountId, input.platform);
      const verdict = judge({
        object: { type: "publish_task", id: "PT-new" },
        action: "publish.execute",
        params: { platform: input.platform, accountId: input.accountId, scheduleAt: input.scheduleAt ?? null },
        context: fenceContext,
      }, rules, defaultLevel);
      const taskId = newId("PT");
      const taskHash = sha256Json({
        taskId, platform: input.platform, accountId: input.accountId, assetId: input.assetId ?? null,
        videoPath: input.videoPath, coverPath: input.coverPath ?? null, caption: input.caption,
        tags: input.tags, scheduleAt: input.scheduleAt ?? null,
      });
      const asset = input.assetId ? (await scopedQuery<{
        id: string; sha256: string; status: string; license_risk: string;
      }>(
        app, scope,
        `SELECT id, sha256, status, license_risk FROM video_assets WHERE workspace_id=$1 AND id=$2`,
        [scope.workspaceId, input.assetId],
      ))[0] : undefined;
      const auto = await evaluateAndRecordVideoAutoApproval(
        getGatewayPool(),
        scope,
        { type: "publish_task", id: taskId },
        {
          gateKey: "G9",
          action: "publish.execute",
          artifactSha256: asset?.sha256 ?? taskHash,
          factHash: asset?.sha256 ?? taskHash,
          expectedFactHash: asset?.sha256 ?? taskHash,
          deterministicChecks: [
            {
              id: "publish-delivery-asset",
              category: "deterministic",
              status: asset ? "passed" : "failed",
              detail: asset ? `current delivery asset ${asset.id}` : "a current delivery asset is required",
              evidenceRef: asset?.id ?? taskHash,
              ...(asset ? {} : { repairClass: "no_repair" as const }),
            },
            {
              id: "publish-rights",
              category: "deterministic",
              status: asset && !["high", "unknown"].includes(asset.license_risk) ? "passed" : "failed",
              detail: asset ? `asset license risk is ${asset.license_risk}` : "asset rights are unresolved",
              evidenceRef: asset?.id ?? taskHash,
              ...(asset && !["high", "unknown"].includes(asset.license_risk) ? {} : { repairClass: "no_repair" as const }),
            },
          ],
          budget: {
            status: "passed",
            detail: "publication adds no provider render spend",
            evidenceRef: `publish:${taskId}:budget`,
          },
          qualification: {
            status: asset ? "passed" : "failed",
            detail: asset ? `asset ${asset.id} is ${asset.status}` : "delivery qualification is missing",
            evidenceRef: asset?.id ?? taskId,
          },
          permission: {
            status: "passed",
            detail: "current member and workspace may enqueue this publication",
            evidenceRef: `${scope.tenantId}/${scope.workspaceId}/${ctx.identity.memberNo}`,
          },
          fence: {
            status: verdict.level === "block" ? "failed" : "passed",
            level: verdict.level,
            detail: verdict.triggeredBy.join("；") || `fence level ${verdict.level}`,
            evidenceRef: `fence:publish.execute:${verdict.impacts.map((impact) => `${impact.rule_id}@${impact.version}`).join(",") || "default"}`,
            triggeredBy: verdict.triggeredBy,
          },
          evidenceRefs: [{
            id: `publish-task:${taskId}`,
            kind: "rule",
            sha256: taskHash,
            ref: `publish-task/${taskId}`,
          }],
        },
      );
      const refusal = autoApprovalRefusal(auto);
      if (refusal) {
        throw new TRPCError({
          code: auto.outcome === "blocked" ? "FORBIDDEN" : "PRECONDITION_FAILED",
          message: `G9 系统自动裁决 ${refusal}`,
        });
      }
      // 唯一写入点（gen/publish.createPublishTask）：行与事件同一事务
      const created = await createPublishTask(app, getGatewayPool(), scope, {
        taskId,
        platform: input.platform,
        accountId: input.accountId,
        assetId: input.assetId ?? null,
        videoPath: input.videoPath,
        coverPath: input.coverPath ?? null,
        caption: input.caption,
        tags: input.tags,
        scheduleAt: input.scheduleAt ?? null,
        origin: "manual",
        by: ctx.identity.memberNo,
      });
      return { taskId: created.taskId, level: "auto" as const };
    }),

  /**
   * 发布执行（T-2026-0921-0002）：G9 复核 → 日上限 → 适配器（本进程为 dry-run 驱动）。
   * 真实平台上传需桌面端 Playwright 驱动 + 用户本人登录态；本接口只把"执行机制"跑通并留痕，
   * 回执固定 synced:false + driver:"dry-run"（不冒充真实发布，不变量 9）。
   * 测试开关 PUBLISH_TEST_FENCE_OVERRIDE=1（仅非 production + dry-run 生效）用于把机制跑通，
   * 生效力时后续追加 publish.test_override 事件留痕。
   */
  run: writeProcedure
    .input(z.object({ taskId: z.string().min(1), dailyLimit: z.number().int().min(1).max(20).optional() }))
    .mutation(async ({ ctx, input }) => {
      const scope = scopeOf(ctx.identity);
      const app = getAppPool();
      const { rules, defaultLevel } = await loadActiveRules(app, scope);
      const taskRows = await scopedQuery<{
        account_id: string;
        platform: string;
        asset_id: string | null;
        video_path: string;
        caption: string;
        tags: unknown;
      }>(
        app, scope,
        `SELECT account_id, platform, asset_id, video_path, caption, tags
           FROM publish_tasks WHERE workspace_id=$1 AND id=$2`,
        [scope.workspaceId, input.taskId],
      );
      const task = taskRows[0];
      const fenceContext = task
        ? await publishFenceContext(app, scope, task.account_id, task.platform)
        : { account_daily_published: 0, platform_first_use: true };
      let overrideUsed = false;
      const baseJudgeInput = {
        object: { type: "publish_task", id: input.taskId },
        action: "publish.execute",
        params: task ? { platform: task.platform, accountId: task.account_id } : {},
        context: fenceContext,
      };
      const baseVerdict = judge(baseJudgeInput, rules, defaultLevel);
      const taskHash = sha256Json(task ?? { taskId: input.taskId });
      const asset = task?.asset_id ? (await scopedQuery<{
        id: string; sha256: string; status: string; license_risk: string; meta: Record<string, unknown>;
      }>(
        app, scope,
        `SELECT id, sha256, status, license_risk, meta
           FROM video_assets WHERE workspace_id=$1 AND id=$2`,
        [scope.workspaceId, task.asset_id],
      ))[0] : undefined;
      const auto = await evaluateAndRecordVideoAutoApproval(
        getGatewayPool(),
        scope,
        { type: "publish_task", id: input.taskId },
        {
          gateKey: "G9",
          action: "publish.execute",
          artifactSha256: asset?.sha256 ?? taskHash,
          factHash: asset?.sha256 ?? taskHash,
          expectedFactHash: asset?.sha256 ?? taskHash,
          deterministicChecks: [
            {
              id: "publish-task-current",
              category: "deterministic",
              status: task ? "passed" : "failed",
              detail: task ? "publish task exists in the current workspace" : "publish task is missing",
              evidenceRef: input.taskId,
              ...(task ? {} : { repairClass: "no_repair" as const }),
            },
            {
              id: "publish-delivery-asset",
              category: "deterministic",
              status: asset ? "passed" : "failed",
              detail: asset
                ? `delivery asset ${asset.id} binds ${asset.sha256}`
                : "publish requires a current delivery asset qualification",
              evidenceRef: asset?.id ?? input.taskId,
              ...(asset ? {} : { repairClass: "no_repair" as const }),
            },
            {
              id: "publish-rights",
              category: "deterministic",
              status: asset && !["high", "unknown"].includes(asset.license_risk) ? "passed" : "failed",
              detail: asset
                ? `asset license risk is ${asset.license_risk}`
                : "asset rights are unresolved",
              evidenceRef: asset?.id ?? input.taskId,
              ...(asset && !["high", "unknown"].includes(asset.license_risk) ? {} : { repairClass: "no_repair" as const }),
            },
          ],
          budget: {
            status: "passed",
            detail: "publication adds no provider render spend beyond the already-qualified delivery",
            evidenceRef: `publish:${input.taskId}:budget`,
          },
          qualification: {
            status: asset ? "passed" : "failed",
            detail: asset
              ? `asset ${asset.id} is ${asset.status} with current SHA-256`
              : "current delivery asset qualification is missing",
            evidenceRef: asset?.id ?? input.taskId,
          },
          permission: {
            status: "passed",
            detail: "current member and workspace are authorized for the video publication route",
            evidenceRef: `${scope.tenantId}/${scope.workspaceId}/${ctx.identity.memberNo}`,
          },
          fence: {
            status: baseVerdict.level === "block" ? "failed" : "passed",
            level: baseVerdict.level,
            detail: baseVerdict.triggeredBy.join("；") || `fence level ${baseVerdict.level}`,
            evidenceRef: `fence:publish.execute:${baseVerdict.impacts.map((impact) => `${impact.rule_id}@${impact.version}`).join(",") || "default"}`,
            triggeredBy: baseVerdict.triggeredBy,
          },
          evidenceRefs: [{
            id: `publish-task:${input.taskId}`,
            kind: "rule",
            sha256: taskHash,
            ref: `publish-task/${input.taskId}`,
          }],
        },
      );
      const dispatchVerdict = auto.outcome === "passed"
        ? { ...baseVerdict, level: "auto" as const }
        : { ...baseVerdict, level: "block" as const, triggeredBy: [
            ...baseVerdict.triggeredBy,
            ...auto.blockingChecks.map((check) => check.id),
          ] };
      const fencePrecheck = (_judgeInput: Parameters<typeof judge>[0]) => dispatchVerdict;
      const outcome = await executePublishTask(app, getGatewayPool(), scope, input.taskId, {
        fencePrecheck, dailyLimit: input.dailyLimit, blockedStatus: "failed",
      });
      if (overrideUsed && outcome.kind === "executed") {
        const client = await getGatewayPool().connect();
        try {
          await client.query("BEGIN");
          await client.query("SELECT set_config('app.workspace_id', $1, true)", [scope.workspaceId]);
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [scope.tenantId]);
          await gatewayAppendOnClient(client, { ...scope, actor: { id: ctx.identity.memberNo, type: "human" } }, {
            who: { type: "human", id: ctx.identity.memberNo },
            context: { tenant_id: scope.tenantId, workspace_id: scope.workspaceId, time: new Date().toISOString(), channel: "inapp" },
            object: { type: "publish_task", id: input.taskId },
            decision: {
              action: "publish.test_override",
              after: { taskId: input.taskId, driver: outcome.driver, override: true, calls: outcome.calls?.slice(0, 12) ?? [] },
              basis: ["测试专用围栏放行（PUBLISH_TEST_FENCE_OVERRIDE=1，非 production）：仅用于验证发布执行机制，dry-run 回执已标 synced:false"],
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
      }
      return { ...outcome, overrideUsed };
    }),
});

/* ================= metrics：近 7 天指标聚合 ================= */

const metricsRouter = router({
  /** 近 7 天 account_metrics 聚合（按平台+账号分组；越权返回空 L7.1） */
  overview: protectedProcedure.query(async ({ ctx }) => {
    const scope = scopeOf(ctx.identity);
    const rows = await scopedQuery<{
      platform: string; account_id: string;
      plays: string; likes: string; comments: string; shares: string; conversions: string;
      samples: string; last_captured_at: string;
    }>(
      getAppPool(), scope,
      `SELECT platform, account_id,
              SUM(plays)::text AS plays, SUM(likes)::text AS likes, SUM(comments)::text AS comments,
              SUM(shares)::text AS shares, SUM(conversions)::text AS conversions,
              COUNT(*)::text AS samples, MAX(captured_at) AS last_captured_at
       FROM account_metrics
       WHERE workspace_id=$1 AND captured_at >= now() - interval '7 days'
       GROUP BY platform, account_id
       ORDER BY platform, account_id`,
      [scope.workspaceId],
    );
    return { windowDays: 7, rows };
  }),
});

/* ================= comments：待处理评论队列（G10） ================= */

const commentsRouter = router({
  /** 待处理评论队列（new/pending_review）+ G10 分流级别随行（route_level） */
  pending: protectedProcedure
    .input(z.object({ limit: z.number().int().min(1).max(200).default(100) }))
    .query(async ({ ctx, input }) => {
      const scope = scopeOf(ctx.identity);
      return scopedQuery<{
        id: string; platform: string; account_id: string; video_id: string | null;
        author: string | null; text: string; intent: string | null;
        route_level: string | null; status: string; collected_at: string;
      }>(
        getAppPool(), scope,
        `SELECT id, platform, account_id, video_id, author, text, intent, route_level, status, collected_at
         FROM comments
         WHERE workspace_id=$1 AND status IN ('new','pending_review')
         ORDER BY collected_at DESC
         LIMIT $2`,
        [scope.workspaceId, input.limit],
      );
    }),
});

/* ================= gen：模型目录 / 报价 / 任务 / 成片（T-2026-0921-0002） ================= */

const genRouter = router({
  /**
   * 模型目录：默认只列"运行时可提交"的模型（wired + 密钥就绪）；
   * includeUnavailable=true 可看全量（含 catalog-only，UI 明确标注"未接入"）。
   */
  catalog: protectedProcedure
    .input(z.object({
      kind: z.enum(["video", "image", "audio"]).optional(),
      mode: z.enum(["t2v", "i2v", "r2v", "v2v", "t2i", "i2i", "lipsync", "audio"]).optional(),
      includeUnavailable: z.boolean().default(false),
      limit: z.number().int().min(1).max(200).default(60),
    }).optional())
    .query(({ input }) => ({
      models: listModels({
        kind: input?.kind,
        mode: input?.mode,
        onlyAvailable: !(input?.includeUnavailable ?? false),
      }).slice(0, input?.limit ?? 60),
      usdCnyRate: usdCnyRate(),
      caps: costCaps(),
    })),

  /** 报价 + 上限闸预览（提交前看钱；不写库） */
  estimate: protectedProcedure
    .input(z.object({
      modelId: z.string().min(1),
      seconds: z.number().int().min(1).max(120).optional(),
      images: z.number().int().min(1).max(20).optional(),
    }))
    .query(async ({ ctx, input }) => {
      const model = getModel(input.modelId);
      if (!model) throw new TRPCError({ code: "BAD_REQUEST", message: `模型目录中不存在「${input.modelId}」` });
      const estimate = estimateCost(model, { seconds: input.seconds, images: input.images });
      const scope = scopeOf(ctx.identity);
      const spend = await renderSpendCny(getAppPool(), scope);
      const caps = costCaps();
      const gate = checkCostCaps({
        spentDayCny: spend.day, spentMonthCny: spend.month, estCny: estimate.cny, caps,
      });
      return {
        model: {
          id: model.id, name: model.name, provider: model.provider, tier: model.tier,
          modes: model.modes, limits: model.limits ?? null,
          available: model.availability === "wired", notes: model.notes ?? null,
        },
        estimate,
        spend: { dayCny: spend.day, monthCny: spend.month, caps },
        allowed: gate.allowed,
        reason: gate.reason ?? null,
      };
    }),

  /** 任务队列（工作室页数据源）：模型/成本/状态/成片播放地址 */
  jobs: protectedProcedure
    .input(z.object({
      projectId: z.string().min(1).optional(),
      limit: z.number().int().min(1).max(100).default(30),
    }))
    .query(async ({ ctx, input }) => {
      const scope = scopeOf(ctx.identity);
      const rows = await scopedQuery<{
        id: string; project_id: string; script_id: string; script_version: number;
        task_id: string | null; status: string; provider: string | null; provider_model: string | null;
        est_usd: string | null; est_cny: string | null; actual_usd: string | null; actual_cny: string | null;
        est_seconds: number | null; actual_seconds: number | null; mock: boolean; asset_id: string | null;
        result_url: string | null; idempotency_key: string | null; created_at: string; updated_at: string;
        script_key: string | null; local_path: string | null; asset_kind: string | null;
      }>(
        getAppPool(), scope,
        `SELECT j.id, j.project_id, j.script_id, j.script_version, j.task_id, j.status,
                j.provider, j.provider_model, j.est_usd, j.est_cny, j.actual_usd, j.actual_cny,
                j.est_seconds, j.actual_seconds, j.mock, j.asset_id, j.result_url, j.idempotency_key,
                j.created_at, j.updated_at,
                s.script_key, a.meta->>'localPath' AS local_path, a.kind AS asset_kind
           FROM render_jobs j
           LEFT JOIN render_scripts s ON s.id = j.script_id AND s.workspace_id = j.workspace_id
           LEFT JOIN video_assets a ON a.id = j.asset_id AND a.workspace_id = j.workspace_id
          WHERE j.workspace_id = $1 AND ($2::text IS NULL OR j.project_id = $2)
          ORDER BY j.created_at DESC
          LIMIT $3`,
        [scope.workspaceId, input.projectId ?? null, input.limit],
      );
      return rows.map((r) => ({
        ...r,
        est_usd: r.est_usd === null ? null : Number(r.est_usd),
        est_cny: r.est_cny === null ? null : Number(r.est_cny),
        actual_usd: r.actual_usd === null ? null : Number(r.actual_usd),
        actual_cny: r.actual_cny === null ? null : Number(r.actual_cny),
        /** 已入库成片 → 签名播放入口；未入库 → 供应商原始 URL（7 天内有效，UI 标注） */
        playUrl: r.local_path ? mediaUrl(r.local_path) : (r.result_url ?? null),
        playUrlKind: r.local_path ? "library" as const : (r.result_url ? "provider" as const : null),
      }));
    }),

  /** 成片播放/下载签名 URL（仅已入库成片；TTL 可调） */
  mediaUrl: protectedProcedure
    .input(z.object({ jobId: z.string().min(1), ttlSec: z.number().int().min(60).max(86_400).default(3600) }))
    .query(async ({ ctx, input }) => {
      const scope = scopeOf(ctx.identity);
      const rows = await scopedQuery<{ local_path: string | null; asset_id: string | null }>(
        getAppPool(), scope,
        `SELECT a.meta->>'localPath' AS local_path, j.asset_id
           FROM render_jobs j
           LEFT JOIN video_assets a ON a.id = j.asset_id AND a.workspace_id = j.workspace_id
          WHERE j.workspace_id = $1 AND j.id = $2`,
        [scope.workspaceId, input.jobId],
      );
      const localPath = rows[0]?.local_path ?? null;
      if (!localPath) {
        throw new TRPCError({ code: "NOT_FOUND", message: `任务 ${input.jobId} 的成片尚未入库（先跑 video.render.poll 完成回填与入库）` });
      }
      return { url: mediaUrl(localPath, input.ttlSec), expiresInSec: input.ttlSec };
    }),
});

function promptEvidenceAttempt(scope: { tenantId: string; workspaceId: string }, projectId: string): Promise<number> {
  if (!projectId || projectId === "." || projectId === ".." || /[/\\\0]/.test(projectId)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "项目标识不能用于越界档案路径" });
  }
  return getAppPool().connect().then(async (client) => {
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [scope.tenantId]);
      await client.query("SELECT set_config('app.workspace_id', $1, true)", [scope.workspaceId]);
      const result = await client.query<{ attempt: number }>(
        `SELECT attempt FROM production_stage_runs
          WHERE workspace_id=$1 AND project_id=$2 AND stage_id='preproduction'
          ORDER BY attempt DESC LIMIT 1`,
        [scope.workspaceId, projectId],
      );
      await client.query("COMMIT");
      return Number(result.rows[0]?.attempt ?? 0);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });
}

async function readPromptQualityArtifact(
  scope: { tenantId: string; workspaceId: string },
  projectId: string,
  fileName: string,
): Promise<Record<string, unknown> | null> {
  if (!projectId || projectId === "." || projectId === ".." || /[/\\\0]/.test(projectId)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "项目标识不能用于越界档案路径" });
  }
  const attempt = await promptEvidenceAttempt(scope, projectId);
  if (!attempt) return null;
  const root = path.join(archiveWorkDir(), "workspaces", scope.workspaceId, "gates", projectId,
    `attempt-${attempt}`, "prompt-quality");
  const file = path.join(root, fileName);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

async function listPromptContractArtifacts(
  scope: { tenantId: string; workspaceId: string },
  projectId: string,
): Promise<Array<{ path: string; contract: Record<string, unknown> }>> {
  if (!projectId || projectId === "." || projectId === ".." || /[/\\\0]/.test(projectId)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "项目标识不能用于越界档案路径" });
  }
  const attempt = await promptEvidenceAttempt(scope, projectId);
  if (!attempt) return [];
  const root = path.join(archiveWorkDir(), "workspaces", scope.workspaceId, "gates", projectId, `attempt-${attempt}`, "prompt-quality");
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((name) => name.startsWith("prompt-contract-") && name.endsWith(".json"))
    .sort()
    .map((name) => ({ path: path.join(root, name), contract: JSON.parse(readFileSync(path.join(root, name), "utf8")) as Record<string, unknown> }));
}

const pipelineRouter = router({
  status: protectedProcedure
    .input(z.object({ runId: z.string().min(1).max(200) }))
    .query(({ ctx, input }) => new VideoPipelineQueryService(
      new VideoPipelineRepository(scopeOf(ctx.identity)),
    ).status(input.runId)),

  events: protectedProcedure
    .input(z.object({ runId: z.string().min(1).max(200), limit: z.number().int().min(1).max(500).default(100) }))
    .query(async ({ ctx, input }) => scopedQuery<QueryRow>(
      getAppPool(),
      scopeOf(ctx.identity),
      `SELECT id,event_kind,payload,published_at,attempts,last_error,created_at
         FROM video_pipeline_outbox
        WHERE workspace_id=$1 AND run_id=$2
        ORDER BY created_at DESC LIMIT $3`,
      [scopeOf(ctx.identity).workspaceId, input.runId, input.limit],
    )),

  lineage: protectedProcedure
    .input(z.object({ artifactId: z.string().min(1).max(200) }))
    .query(async ({ ctx, input }) => {
      const scope = scopeOf(ctx.identity);
      const root = await scopedQuery<QueryRow>(
        getAppPool(), scope,
        `SELECT * FROM video_artifacts WHERE workspace_id=$1 AND id=$2`,
        [scope.workspaceId, input.artifactId],
      );
      if (!root[0]) return null;
      const edges = await scopedQuery<QueryRow>(
        getAppPool(), scope,
        `WITH RECURSIVE lineage AS (
           SELECT e.* FROM video_artifact_edges e
            WHERE e.workspace_id=$1 AND e.child_artifact_id=$2
           UNION
           SELECT e.* FROM video_artifact_edges e
             JOIN lineage l ON e.child_artifact_id=l.parent_artifact_id
            WHERE e.workspace_id=$1
         )
         SELECT * FROM lineage`,
        [scope.workspaceId, input.artifactId],
      );
      return { artifact: root[0], edges };
    }),

  /** Read the versioned field contract for the latest preproduction attempt. */
  promptContract: protectedProcedure
    .input(z.object({ projectId: z.string().min(1).max(200), shotId: z.string().min(1).max(200).optional() }).strict())
    .query(async ({ ctx, input }) => {
      const contracts = await listPromptContractArtifacts(scopeOf(ctx.identity), input.projectId);
      const selected = input.shotId
        ? contracts.find((item) => item.contract.shotId === input.shotId)
        : contracts[0];
      return selected ? { ...selected.contract, artifactPath: selected.path } : null;
    }),

  /** Read the five-question semantic report and the current G6 decision. */
  promptQuality: protectedProcedure
    .input(z.object({ projectId: z.string().min(1).max(200) }).strict())
    .query(async ({ ctx, input }) => {
      const scope = scopeOf(ctx.identity);
      const [report, decision, repairPlan, repairAttempt] = await Promise.all([
        readPromptQualityArtifact(scope, input.projectId, "semantic-quality-report.json"),
        readPromptQualityArtifact(scope, input.projectId, "prompt-quality-decision.json"),
        readPromptQualityArtifact(scope, input.projectId, "prompt-semantic-repair-plan.json"),
        readPromptQualityArtifact(scope, input.projectId, "prompt-semantic-repair-attempt.json"),
      ]);
      return report || decision ? { report, decision, repairPlan, repairAttempt } : null;
    }),

  /** Return the persisted repair plan/attempt; it never accepts a caller-authored field patch. */
  repairPrompt: protectedProcedure
    .input(z.object({ projectId: z.string().min(1).max(200) }).strict())
    .query(async ({ ctx, input }) => {
      const scope = scopeOf(ctx.identity);
      return {
        plan: await readPromptQualityArtifact(scope, input.projectId, "prompt-semantic-repair-plan.json"),
        attempt: await readPromptQualityArtifact(scope, input.projectId, "prompt-semantic-repair-attempt.json"),
      };
    }),

  renderEligibility: protectedProcedure
    .input(z.object({ projectId: z.string().min(1).max(200) }).strict())
    .query(async ({ ctx, input }) => {
      const scope = scopeOf(ctx.identity);
      const attempt = await promptEvidenceAttempt(scope, input.projectId);
      if (!attempt) return null;
      const file = path.join(archiveWorkDir(), "workspaces", scope.workspaceId, "gates", input.projectId,
        `attempt-${attempt}`, "render-eligibility.json");
      return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown> : null;
    }),

  reconcile: writeProcedure
    .mutation(async ({ ctx }) => {
      const scope = scopeOf(ctx.identity);
      const repository = new VideoPipelineRepository(scope);
      const outcomes = await new VideoPipelineReconciler(
        repository,
        `codex:${ctx.identity.memberNo}`,
      ).scan();
      return { outcomes };
    }),
});

export const videoRouter = router({
  studio: studioRouter,
  production: productionRouter,
  /** 固定影片工位（T-2026-0927-0039）：公开 full-chain 入口只提作业与读状态，外呼在服务通道内留账。 */
  film: filmRouter,
  cms: cmsRouter,
  render: renderRouter,
  gen: genRouter,
  /** 手绘白板解说引擎（T-2026-0926-0020）：口播稿 → 配音 → SRT → 分幕 → 线稿 → 标注 → 成片 */
  whiteboard: whiteboardRouter,
  publish: publishRouter,
  metrics: metricsRouter,
  comments: commentsRouter,
  deal: dealRouter,
  accounting: accountingRouter,
  delivery: deliveryRouter,
  /** 媒资库（T-2026-0926-0007…0010）：列表/详情/上传/合集/商品档案/复用/重剪/同步 */
  media: mediaRouter,
  /** 口播解说片（T-2026-0926-0008）：立项/分镜/提交/收尾/版本链/引擎体检 */
  explainer: explainerRouter,
  pipeline: pipelineRouter,
});

/**
 * server 启动钩（规格书 §6.3 改动 C；`ARCHIVE_AUTO_RESUME=1` 时启用）：
 * 把进程死亡留下的 `running` 台账归位 `interrupted` 并留工程发现；**不自动拉起管线**
 * （自动重跑会在人不知情时重复烧额度；恢复动作走 `video.studio.resume`，人工确认）。
 *
 * 位置说明：钩子随**路由模块装载**触发（tRPC 根路由 import `videoRouter` 即启动期），
 * 不改 `apps/server/src/index.ts` —— 该入口文件正被在途 base-sync PR 修改，
 * 按协议 §4「先声明后落笔、先到先得」避让文件重叠，等对方合并后再谈是否回归入口。
 */
if ((process.env.ARCHIVE_AUTO_RESUME ?? "0") === "1") {
  void scanStaleRunsOnStartup()
    .then((report) => {
      console.log(
        `[archive] 启动扫描完成：归位 interrupted ${report.interrupted.length} 条`
        + `（阈值 ${report.staleAfterMinutes} 分钟）/ 写工程发现 ${report.findingsWritten} 张`,
      );
    })
    .catch((err) => {
      console.warn(`[archive] 启动扫描失败（不阻断启动）：${err instanceof Error ? err.message : err}`);
    });
}

if ((process.env.PIPELINE_CONTROL_PLANE ?? "off") !== "off") {
  void scanVideoPipelinesOnStartup()
    .then((outcomes) => {
      console.log(
        `[pipeline-reconciler] startup scan: ${outcomes.length} actionable`
        + ` (interrupted=${outcomes.filter((item) => item.action === "marked_interrupted").length})`,
      );
    })
    .catch((error) => {
      console.warn(`[pipeline-reconciler] startup scan failed (non-blocking): ${error instanceof Error ? error.message : error}`);
    });
}
