/** Narrative prompt continuation from a verified G6 prompt checkpoint.
 * The same-attempt runner already re-reviews G6 and then G7; this adapter only
 * makes the prompt-repair plan claimable for narrative projects. It never
 * creates a new project, attempt or marketing source.
 */
import { sha256Json } from "@hyperreality/video-studio";
import { scopedRows } from "./archive-host.js";
import { prepareG6Resume, type G6ResumeContext } from "./g6-resume-runner.js";
import { continuePromptCheckpoint } from "./studio-worker.js";
import {
  NARRATIVE_PROMPT_REPAIR_MODE, SUPPORTED_APPROVED_SOURCE_PROMPT_REPAIR_PIPELINES,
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
