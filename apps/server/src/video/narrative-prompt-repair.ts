/** Narrative prompt continuation from a verified G6 prompt checkpoint.
 * The same-attempt runner already re-reviews G6 and then G7; this adapter only
 * makes the prompt-repair plan claimable for narrative projects. It never
 * creates a new project, attempt or marketing source.
 */
import { sha256Json } from "@hyperreality/video-studio";
import { scopedRows } from "./archive-host.js";
import { prepareG6Resume, type G6ResumeContext } from "./g6-resume-runner.js";
import { prepareG7Resume, type G7ResumeContext } from "./g7-resume-runner.js";
import { prepareNarrativeGateResume, type NarrativeGateResumeContext } from "./narrative-gate-resume-runner.js";
import { continueG7Review, continuePromptCheckpoint } from "./studio-worker.js";
import { readG5PromptRepairPlan } from "./g5-prompt-repair.js";
import {
  NARRATIVE_G2_REPAIR_MODE, NARRATIVE_G3_REPAIR_MODE, NARRATIVE_G4_REPAIR_MODE,
  NARRATIVE_G5_REPAIR_MODE, NARRATIVE_G7_REPAIR_MODE, NARRATIVE_PROMPT_REPAIR_MODE,
  SUPPORTED_APPROVED_SOURCE_PROMPT_REPAIR_PIPELINES,
  type PromptRepairLaunch, type PromptRepairPlanDto, type PromptRepairReady, type PromptRepairRequest,
} from "./approved-source-plan.js";

export type ApprovedSourceScope = { tenantId: string; workspaceId: string };
type StageRow = {
  id: string; attempt: number; run_id: string | null; status: string; error_class: string | null;
  output_sha256: string | null; finished_at: string | Date | null;
};
const latestSelect = `SELECT id,attempt,run_id,status,error_class,output_sha256,finished_at
  FROM production_stage_runs
 WHERE workspace_id=$1 AND project_id=$2 AND stage_id='preproduction' AND pipeline_run_id IS NULL
 ORDER BY attempt DESC LIMIT 1`;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function unavailable(projectId: string, code: string, message: string): PromptRepairPlanDto {
  return { kind: "unavailable", supported: true, pipelineKind: "narrative",
    supportedPipelines: SUPPORTED_APPROVED_SOURCE_PROMPT_REPAIR_PIPELINES,
    projectId, code, message };
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}
function gateOf(context: G6ResumeContext, gate: string): Record<string, unknown> | undefined {
  return context.gates.map(record).find(item => item?.gate === gate);
}
function narrativeContextPlan(context: G6ResumeContext, finishedAt: StageRow["finished_at"]): PromptRepairReady {
  const g6 = record(gateOf(context, "G6_PROMPT")?.promptCheckpoint);
  const time = finishedAt ? Date.parse(String(finishedAt)) : NaN;
  const sourceCollectedAt = Number.isFinite(time) ? new Date(time).toISOString() : new Date().toISOString();
  const planDigest = sha256Json({
    schemaVersion: "workloom.narrative-g6-repair-plan/v1",
    projectId: context.projectId, runId: context.runId, attempt: context.attempt,
    sourceOutputSha256: context.failure.outputSha256,
    promptCheckpointSha256: g6?.sha256 ?? null,
    decisionId: record(context.gates.map(record).find(item => item?.gate === "G6_PROMPT"))?.decisionId ?? null,
  });
  return {
    kind: "ready", supported: true, pipelineKind: "narrative",
    supportedPipelines: SUPPORTED_APPROVED_SOURCE_PROMPT_REPAIR_PIPELINES,
    mode: NARRATIVE_PROMPT_REPAIR_MODE,
    projectId: context.projectId, expectedLatestAttempt: context.attempt,
    sourceRunId: context.runId, sourceOutputSha256: context.failure.outputSha256,
    planDigest, sourceCollectedAt, sourceExpiresAt: null,
    retainedGates: ["G2", "G3", "G4", "G6_PROMPT"],
    retainedShotCount: context.shots.length,
    // Narrative continuation is a G6 re-review over the verified checkpoint,
    // not a caller-authored field replacement. No fields are claimable here.
    authoringFields: [],
    warnings: [
      "本计划不会改写镜头字段：按原 G6 checkpoint 在同一 run/attempt 重新审核，G7 沿用同一机制。",
      "没有 G6 退修回执（含 promptCheckpoint）的早期失败不能伪造断点；请先完成到 G6 或按原项目重启。",
    ],
  };
}

function narrativeGateContextPlan(context: NarrativeGateResumeContext, finishedAt: StageRow["finished_at"]): PromptRepairReady {
  const time = finishedAt ? Date.parse(String(finishedAt)) : NaN;
  const sourceCollectedAt = Number.isFinite(time) ? new Date(time).toISOString() : new Date().toISOString();
  const gate = context.resumeGate;
  const mode = gate === "G2_THEME" ? NARRATIVE_G2_REPAIR_MODE
    : gate === "G3_INSIGHT" ? NARRATIVE_G3_REPAIR_MODE : NARRATIVE_G4_REPAIR_MODE;
  const label = gate === "G2_THEME" ? "G2 主题" : gate === "G3_INSIGHT" ? "G3 洞察" : "G4 PRD";
  const planDigest = gate === "G2_THEME"
    ? sha256Json({
      schemaVersion: "workloom.narrative-g2-resume-plan/v1",
      projectId: context.projectId, runId: context.runId, attempt: context.attempt,
      sourceOutputSha256: context.failure.outputSha256, sourceDecisionId: context.failure.decisionId,
    })
    : sha256Json({
      schemaVersion: "workloom.narrative-gate-resume-plan/v1",
      projectId: context.projectId, runId: context.runId, attempt: context.attempt,
      resumeGate: gate,
      sourceOutputSha256: context.failure.outputSha256, sourceDecisionId: context.failure.decisionId,
    });
  return {
    kind: "ready", supported: true, pipelineKind: "narrative",
    supportedPipelines: SUPPORTED_APPROVED_SOURCE_PROMPT_REPAIR_PIPELINES,
    mode,
    projectId: context.projectId, expectedLatestAttempt: context.attempt,
    sourceRunId: context.runId, sourceOutputSha256: context.failure.outputSha256,
    planDigest, sourceCollectedAt, sourceExpiresAt: null,
    retainedGates: (context.passedGates ?? []).map(proof => String(proof.gate)),
    retainedShotCount: 0, authoringFields: [],
    warnings: [
      `本计划只重审 ${label}：同一 run/attempt 从该门继续，不新建项目或 attempt。`,
      `${gate === "G2_THEME" ? "G2 之前没有已通过的门" : "已通过的旧门证明保持逐项不变"}；同一门的失败源只允许一次同轮续接，再次退修后须按原项目重启。`,
      "vendor 由已审主题/需求快照恢复并重算门摘要，异常会 fail-closed，不会重发或伪造已通过的门。",
    ],
  };
}

function narrativeG7ContextPlan(context: G7ResumeContext, finishedAt: StageRow["finished_at"]): PromptRepairReady {
  const time = finishedAt ? Date.parse(String(finishedAt)) : NaN;
  const sourceCollectedAt = Number.isFinite(time) ? new Date(time).toISOString() : new Date().toISOString();
  const reviewed = record(context.g6.promptReviewedCheckpoint);
  const planDigest = sha256Json({
    schemaVersion: "workloom.narrative-g7-resume-plan/v1",
    projectId: context.projectId, runId: context.runId, attempt: context.attempt,
    sourceOutputSha256: context.failure.outputSha256,
    g6DecisionId: context.g6.decisionId ?? null,
    promptContractSha256: sha256Json(context.g6.promptContract),
    reviewedCheckpointSha256: reviewed?.sha256 ?? null,
    sourceDecisionId: context.failure.decisionId,
    resumeSerial: context.resumeSerial, resumeLimit: context.resumeLimit,
  });
  return {
    kind: "ready", supported: true, pipelineKind: "narrative",
    supportedPipelines: SUPPORTED_APPROVED_SOURCE_PROMPT_REPAIR_PIPELINES,
    mode: NARRATIVE_G7_REPAIR_MODE,
    projectId: context.projectId, expectedLatestAttempt: context.attempt,
    sourceRunId: context.runId, sourceOutputSha256: context.failure.outputSha256,
    planDigest, sourceCollectedAt, sourceExpiresAt: null,
    retainedGates: ["G2", "G3", "G4", "G6_PROMPT"],
    retainedShotCount: context.shots.length,
    // G7 continuation is a deterministic recheck of the G6-approved contract,
    // never a caller-authored field replacement or another G6 semantic review.
    authoringFields: [],
    warnings: [
      "本计划复用已通过的 G6 合同与审后镜头卡，只重做终审（G7），不会再次调用 G6 评审改写提示词。",
      `每次失败只增一条服务端认领链；本轮 G7 续审 ${context.resumeSerial}/${context.resumeLimit}，用尽后不重置。`,
    ],
  };
}

/** Read-only check. It acquires the project lease only for the evidence read. */
export async function readNarrativePromptRepairPlan(
  scope: ApprovedSourceScope, projectId: string, operatorId: string,
): Promise<PromptRepairPlanDto> {
  const [row] = await scopedRows<StageRow>(scope, latestSelect, [scope.workspaceId, projectId]);
  if (!row || !row.run_id || !row.output_sha256) {
    return unavailable(projectId, "SOURCE_NOT_FAILED", "尚无带输出摘要的叙事预生产失败来源。");
  }
  if (row.status !== "failed" || row.error_class === "RECEIPT_UNVERIFIED" || !Number.isSafeInteger(Number(row.attempt))) {
    return unavailable(projectId, row.status === "failed" ? "SOURCE_UNVERIFIED" : "SOURCE_NOT_FAILED",
      "只从当前最新、已明确失败的叙事预生产尝试接续；运行中、已完成或结果待核实不能重跑。");
  }
  // G5 is a common last-gate checkpoint for both pipelines; its fresh plan
  // never re-enters a prompt field review.
  const g5Plan = await readG5PromptRepairPlan(scope, projectId, operatorId, "narrative");
  if (g5Plan) return g5Plan;
  // G2–G4 gate continuations have one rejected gate and no G6 checkpoint, so
  // try that narrow source before the G7/G6 checkpoint paths.
  try {
    const gateContext = await prepareNarrativeGateResume(scope, {
      projectId, expectedRunId: row.run_id, expectedAttempt: Number(row.attempt), operatorId,
      expectedOutputSha256: row.output_sha256,
    });
    try { return narrativeGateContextPlan(gateContext, row.finished_at); }
    finally { await gateContext.lease.release(); }
  } catch (error) {
    const message = errorText(error);
    const exhausted = /^G([234])_RESUME_RETRY_EXHAUSTED$/u.exec(message);
    if (exhausted) {
      return unavailable(projectId, `NARRATIVE_G${exhausted[1]}_RESUME_EXHAUSTED`,
        `本轮 G${exhausted[1]} 续接次数已用尽，未启动重审：${message}`);
    }
    const gateError = /^G([234])_RESUME_/u.exec(message);
    if (gateError && message !== "G2_RESUME_NOT_GATE") {
      return unavailable(projectId, `NARRATIVE_G${gateError[1]}_CHECKPOINT_REQUIRED`,
        `当前最新尝试不能按 G${gateError[1]} 同轮续接：${message}`);
    }
    if (message !== "G2_RESUME_NOT_GATE") throw error;
  }

  // A failing G6 rejection has four gates and is not a G7 source; only a
  // verified G6-passed/G7-rejected source may enter the G7-only continuation.
  try {
    const g7Context = await prepareG7Resume(scope, {
      projectId, expectedRunId: row.run_id, expectedAttempt: Number(row.attempt), operatorId,
      expectedOutputSha256: row.output_sha256,
    });
    try { return narrativeG7ContextPlan(g7Context, row.finished_at); }
    finally { await g7Context.lease.release(); }
  } catch (error) {
    const message = errorText(error);
    if (message.startsWith("G7_RESUME_RETRY_EXHAUSTED")) {
      return unavailable(projectId, "NARRATIVE_G7_RESUME_EXHAUSTED",
        `本轮 G7 续审次数已用尽，未启动重审；请重新检查或按原项目重启：${message}`);
    }
    if ((message.startsWith("G7_RESUME_") || message.startsWith("G6_CHECKPOINT_REVIEWED_"))
      && !message.startsWith("G7_RESUME_GATES")) {
      return unavailable(projectId, "NARRATIVE_G7_CHECKPOINT_REQUIRED",
        `当前最新尝试不能按已通过 G6 的 G7 续审：${message}`);
    }
  }
  let context: G6ResumeContext;
  try {
    context = await prepareG6Resume(scope, {
      projectId, expectedRunId: row.run_id, expectedAttempt: Number(row.attempt), operatorId,
      expectedOutputSha256: row.output_sha256,
    });
  } catch (error) {
    // These are the normal early-failure answers. Expose the exact code so the
    // caller can distinguish "no G6 checkpoint yet" from a changed source.
    const message = errorText(error);
    return unavailable(projectId,
      /^G6_RESUME_|^G6_CHECKPOINT_/.test(message) ? "NARRATIVE_G6_CHECKPOINT_REQUIRED" : "SOURCE_UNVERIFIED",
      `当前最新尝试没有可核验的 narrative G6 退修 checkpoint：${message}`);
  }
  try { return narrativeContextPlan(context, row.finished_at); }
  finally { await context.lease.release(); }
}

/**
 * The narrative equivalent of repairApprovedSourcePrompts: claim the existing
 * same-round G6 continuation. It deliberately does not take prompt bodies from
 * a caller and cannot manufacture an approval or skip G7.
 */
export async function repairNarrativePromptPrompts(
  scope: ApprovedSourceScope, request: PromptRepairRequest, operatorId: string,
): Promise<PromptRepairLaunch> {
  const plan = await readNarrativePromptRepairPlan(scope, request.projectId, operatorId);
  if (plan.kind !== "ready") return { kind: "stale", message: plan.message };
  if (plan.expectedLatestAttempt !== request.expectedLatestAttempt || plan.planDigest !== request.planDigest) {
    return { kind: "stale", message: "检查后来源或 G6 修复计划已变化，未启动修复；请重新检查。" };
  }
  if (plan.mode === NARRATIVE_G2_REPAIR_MODE || plan.mode === NARRATIVE_G3_REPAIR_MODE
    || plan.mode === NARRATIVE_G4_REPAIR_MODE || plan.mode === NARRATIVE_G5_REPAIR_MODE) {
    try {
      const resumed = await continuePromptCheckpoint(scope, {
        projectId: request.projectId, expectedRunId: plan.sourceRunId,
        expectedAttempt: plan.expectedLatestAttempt, operatorId,
        expectedOutputSha256: plan.sourceOutputSha256,
      });
      return { kind: "started", runId: resumed.runId, sourceAttempt: resumed.attempt };
    } catch (error) {
      const message = errorText(error);
      if (/G[2345]_RESUME_ALREADY_CLAIMED|G[2345]_RESUME_ALREADY|G[2345]_RESUME_BUSY/.test(message)) {
        return { kind: "busy", message: "本轮 gate 同轮续接已受理或正在执行，未重复启动；请用原回执查询。" };
      }
      throw error;
    }
  }
  if (plan.mode === NARRATIVE_G7_REPAIR_MODE) {
    try {
      const resumed = await continueG7Review(scope, {
        projectId: request.projectId, expectedRunId: plan.sourceRunId,
        expectedAttempt: plan.expectedLatestAttempt, operatorId,
        expectedOutputSha256: plan.sourceOutputSha256,
      });
      return { kind: "started", runId: resumed.runId, sourceAttempt: resumed.attempt };
    } catch (error) {
      const message = errorText(error);
      if (/G7_RESUME_ALREADY_CLAIMED|G7_RESUME_ALREADY|G7_RESUME_BUSY/.test(message)) {
        return { kind: "busy", message: "本轮 G7 终审续接已受理或正在执行，未重复启动；请用原回执查询。" };
      }
      throw error;
    }
  }
  try {
    const resumed = await continuePromptCheckpoint(scope, {
      projectId: request.projectId, expectedRunId: plan.sourceRunId,
      expectedAttempt: plan.expectedLatestAttempt, operatorId,
      expectedOutputSha256: plan.sourceOutputSha256,
    });
    return { kind: "started", runId: resumed.runId, sourceAttempt: resumed.attempt };
  } catch (error) {
    const message = errorText(error);
    if (/G6_RESUME_ALREADY_CLAIMED|G6_RESUME_ALREADY/.test(message)) {
      return { kind: "busy", message: "本轮 G6 断点已受理或正在执行，未重复启动；请用原回执查询。" };
    }
    throw error;
  }
}
