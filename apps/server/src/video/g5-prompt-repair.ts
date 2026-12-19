/** Prompt-repair plan for a validated same-attempt G5 portrait rejection.
 * G5 has no prompt fields to author: the plan is a claimable proof that only
 * the already-approved G5 replay (no generation, G1–G4, G6 or G7) will run. */
import { sha256Json } from "@hyperreality/video-studio";
import { ArchiveStore } from "@hyperreality/video-studio";
import { archiveWorkDir, scopedRows } from "./archive-host.js";
import { prepareG5Resume } from "./g5-resume-runner.js";
import { continuePromptCheckpoint } from "./studio-worker.js";
import {
  NARRATIVE_G5_REPAIR_MODE, SUPPORTED_APPROVED_SOURCE_PROMPT_REPAIR_PIPELINES,
  type PromptRepairLaunch, type PromptRepairPlanDto, type PromptRepairReady, type PromptRepairRequest,
} from "./approved-source-plan.js";

type Scope = { tenantId: string; workspaceId: string };
type StageRow = {
  id: string; attempt: number; run_id: string | null; status: string; error_class: string | null;
  output_sha256: string | null; finished_at: string | Date | null;
};
const latestSelect = `SELECT id,attempt,run_id,status,error_class,output_sha256,finished_at
  FROM production_stage_runs
 WHERE workspace_id=$1 AND project_id=$2 AND stage_id='preproduction' AND pipeline_run_id IS NULL
 ORDER BY attempt DESC LIMIT 1`;

function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }

function unavailable(projectId: string, pipelineKind: "marketing" | "narrative", code: string,
  message: string): PromptRepairPlanDto {
  return { kind: "unavailable", supported: true, pipelineKind,
    supportedPipelines: SUPPORTED_APPROVED_SOURCE_PROMPT_REPAIR_PIPELINES,
    projectId, code, message };
}

function g5ContextPlan(context: Awaited<ReturnType<typeof prepareG5Resume>>,
  finishedAt: StageRow["finished_at"]): PromptRepairReady {
  const time = finishedAt ? Date.parse(String(finishedAt)) : NaN;
  const sourceCollectedAt = Number.isFinite(time) ? new Date(time).toISOString() : new Date().toISOString();
  const planDigest = sha256Json({
    schemaVersion: "workloom.g5-portrait-resume-plan/v1",
    projectId: context.projectId, runId: context.runId, attempt: context.attempt,
    pipelineKind: context.pipelineKind, sourceOutputSha256: context.failure.outputSha256,
    sourceDecisionId: context.failure.decisionId, gate: "G5_PORTRAIT",
  });
  return {
    kind: "ready", supported: true, pipelineKind: context.pipelineKind,
    supportedPipelines: SUPPORTED_APPROVED_SOURCE_PROMPT_REPAIR_PIPELINES,
    mode: NARRATIVE_G5_REPAIR_MODE,
    projectId: context.projectId, expectedLatestAttempt: context.attempt,
    sourceRunId: context.runId, sourceOutputSha256: context.failure.outputSha256,
    planDigest, sourceCollectedAt, sourceExpiresAt: null,
    retainedGates: context.passedGates.map(proof => String(proof.gate)),
    retainedShotCount: context.shots.length, authoringFields: [],
    warnings: [
      "本计划只重验 G5：复用已通过的 G2–G4/G6/G7 及当前项目复制图，不重新出图、不改图、不改写镜头字段。",
      "同一 G5 失败源只允许一次同轮续验；再次拒绝后须重新检查或按原项目重启，不能重置次数。",
    ],
  };
}

/**
 * Returns null for any source that is not a failed G5 portrait attempt, so
 * the existing narrative/marketing repair planners remain untouched.
 */
export async function readG5PromptRepairPlan(scope: Scope, projectId: string, operatorId: string,
  pipelineKind: "marketing" | "narrative"): Promise<PromptRepairPlanDto | null> {
  const [row] = await scopedRows<StageRow>(scope, latestSelect, [scope.workspaceId, projectId]);
  if (!row || !row.run_id || !row.output_sha256
    || row.status !== "failed" || row.error_class === "RECEIPT_UNVERIFIED"
    || !Number.isSafeInteger(Number(row.attempt))) return null;
  // Cheap read-only peek: only a failed output whose last gate is a G5
  // rejection may acquire a lease or enter the G5 adapter.
  let lastGate: Record<string, unknown> | undefined;
  try {
    const store = new ArchiveStore(archiveWorkDir(), scope.workspaceId, projectId, pipelineKind);
    const bytes = await store.readBytes(`stages/preproduction/attempt-${row.attempt}.output.json`);
    if (!bytes) return null;
    const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, any>;
    const gates = parsed?.productionEvidence?.gates;
    if (!Array.isArray(gates)) return null;
    lastGate = gates[gates.length - 1];
    if (lastGate?.gate !== "G5_PORTRAIT" || lastGate?.approved !== false) return null;
  } catch { return null; }
  try {
    const context = await prepareG5Resume(scope, { projectId, expectedRunId: row.run_id,
      expectedAttempt: Number(row.attempt), operatorId, expectedOutputSha256: row.output_sha256 });
    try { return g5ContextPlan(context, row.finished_at); }
    finally { await context.lease.release(); }
  } catch (error) {
    const message = errorText(error);
    if (message === "G5_RESUME_NOT_GATE") return null;
    if (message === "G5_RESUME_RETRY_EXHAUSTED") return unavailable(projectId, pipelineKind,
      pipelineKind === "narrative" ? "NARRATIVE_G5_RESUME_EXHAUSTED" : "G5_RESUME_EXHAUSTED",
      `本轮 G5 续验次数已用尽，未启动重验：${message}`);
    if (message.startsWith("G5_RESUME_")) return unavailable(projectId, pipelineKind,
      pipelineKind === "narrative" ? "NARRATIVE_G5_CHECKPOINT_REQUIRED" : "G5_CHECKPOINT_REQUIRED",
      `当前最新 G5 失败不能按同轮续验：${message}`);
    throw error;
  }
}

/** The narrative equivalent of repairApprovedSourcePrompts for G5. */
export async function repairG5PromptPrompts(scope: Scope, request: PromptRepairRequest, operatorId: string,
  pipelineKind: "marketing" | "narrative"): Promise<PromptRepairLaunch> {
  const plan = await readG5PromptRepairPlan(scope, request.projectId, operatorId, pipelineKind);
  if (!plan || plan.kind !== "ready") return { kind: "stale", message: plan?.message ?? "当前没有可续验的 G5 源。" };
  if (plan.expectedLatestAttempt !== request.expectedLatestAttempt || plan.planDigest !== request.planDigest) {
    return { kind: "stale", message: "检查后来源或 G5 续验计划已变化，未启动续验；请重新检查。" };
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
    if (/G5_RESUME_ALREADY_CLAIMED|G5_RESUME_ALREADY|G5_RESUME_BUSY/.test(message)) {
      return { kind: "busy", message: "本轮 G5 续验已受理或正在执行，未重复启动；请用原回执查询。" };
    }
    throw error;
  }
}
