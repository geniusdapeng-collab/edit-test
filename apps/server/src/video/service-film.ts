/** Current, tenant-scoped post-production input. No URL, token, caller-supplied
 * file or mutable status flag can confer a completed source receipt. */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { cinematicDelivery } from "./gen/cinematography-evidence.js";
import { verifiedProviderPrompt, type CompiledProviderRequest } from "./gen/compiled-request.js";
import { verifyHappyWanMedia } from "./gen/happywan-reference.js";
import { archiveWorkDir } from "./archive-host.js";
import { scopedQuery, type AppPool, type Scope } from "./gen/db.js";
import { mediaRoot } from "./gen/ingest.js";
import { SubmissionError } from "./gen/submission-ledger.js";
import { openProductionShotList, verifyCompletedQualification } from "./production-authority.js";
import { renderSigningReadiness, signCinematography, signServiceSources } from "./render-signing.js";

type Input = { app: AppPool; scope: Scope; projectId: string; runId: string; attempt: number; includeDelivery?: boolean; env?: NodeJS.ProcessEnv };
type Completed = Parameters<typeof verifyCompletedQualification>[0] & {
  status: string; submission: string | null; render: string | null; local_path: string | null;
  asset_id: string; sha256: string; job_id: string; task_id: string; duration: string;
  accepted: boolean; approval: boolean; approval_state: string | null; ingested: boolean; original_prompt: string;
  ingested_bytes: string | null;
};
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const digest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
function requireProof(valid: unknown): asserts valid {
  if (!valid) throw new SubmissionError("SERVICE_SOURCE_UNVERIFIED", "当前项目的原片、任务或预生产档案不一致，须核对原记录");
}

async function checkedFile(file: string, expectedHash: string, json = false) {
  requireProof(digest(expectedHash) && await realpath(file) === file);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    requireProof(before.isFile() && before.nlink === 1 && before.size > 0 && before.size <= (json ? 8_000_000 : 300 * 1024 * 1024));
    const sum = createHash("sha256"), data: Buffer[] = [];
    let size = 0;
    for await (const part of handle.createReadStream({ autoClose: false })) {
      size += part.length;
      requireProof(size <= before.size);
      sum.update(part);
      if (json) data.push(part);
    }
    const after = await handle.stat();
    requireProof(size === before.size && after.size === size && after.mtimeMs === before.mtimeMs
      && after.ctimeMs === before.ctimeMs && sum.digest("hex") === expectedHash);
    return { size, data: json ? JSON.parse(Buffer.concat(data).toString("utf8")) : undefined };
  } finally { await handle.close(); }
}

// A pending or approved ticket can age out before a background expiry job
// persists its terminal state. A consumed authorization remains historical
// evidence when its original time window closes.
const approvalState = `CASE
    WHEN a.consumed_at IS NOT NULL THEN 'consumed'
    WHEN a.status IN ('approved','pending') AND a.snapshot->>'expires_at' IS NULL THEN 'unverified'
    WHEN a.status IN ('approved','pending') AND LEAST((a.snapshot->>'expires_at')::timestamptz,q.expires_at)<=now()
      THEN 'expired'
    ELSE a.status END`;
const approvalScope = `a.tenant_id=q.tenant_id AND a.workspace_id=q.workspace_id
     AND a.tier='l4_chairman' AND a.snapshot->>'object_type'='render_script'
     AND a.snapshot->>'object_id'=q.script_id AND a.snapshot->>'gate'='G8'
     AND a.snapshot->>'action'='render.submit' AND a.snapshot->'params'->>'qualificationId'=q.id`;

// The provider task and the asset digest must meet in the append-only poll event.
// Deduplication may reuse an existing asset within a workspace. It cannot replace
// the task's own ingestion event or change its digest-named original.
const linked = `WITH latest AS (
  SELECT DISTINCT ON (shot_id) q.* FROM production_qualifications q
   WHERE q.tenant_id=$1 AND q.workspace_id=$2 AND q.project_id=$3 AND q.source_stage_run_id=$4
   ORDER BY shot_id,seq DESC
)
SELECT q.id,q.tenant_id,q.workspace_id,q.project_id,q.shot_id,q.source_stage_run_id,q.source_attempt,
  q.source_output_sha256,q.prompts_sha256,q.script_id,q.script_version,q.model_id,q.provider,q.provider_model,
  q.request_hash,q.payload_hash,q.mode,q.key_id,q.signature,q.issued_at,q.expires_at,q.status,
  q.params->>'durationSec' AS duration,r.md AS original_prompt,s.state AS submission,s.job_id,s.task_id,
  j.status AS render,j.asset_id,v.sha256,v.meta->>'localPath' AS local_path,
  (s.provider=q.provider AND s.provider_model=q.provider_model AND s.dispatch_count=1
   AND s.receipt->>'jobId'=s.job_id AND s.receipt->>'taskId'=s.task_id
   AND s.receipt->>'provider'=q.provider AND s.receipt->>'providerModel'=q.provider_model
   AND s.receipt->'mock'='false'::jsonb AND NOT j.mock AND j.result_url IS NOT NULL) AS accepted,
  a.status='approved' AND a.consumed_at IS NOT NULL AS approval,
  a.effective AS approval_state,
  e.after IS NOT NULL AS ingested,e.after->'ingest'->>'bytes' AS ingested_bytes
 FROM latest q
 LEFT JOIN render_scripts r ON r.id=q.script_id AND r.workspace_id=q.workspace_id AND r.project_id=q.project_id
   AND r.version=q.script_version AND r.shot_id=q.shot_id
 LEFT JOIN generation_submissions s ON s.tenant_id=q.tenant_id AND s.workspace_id=q.workspace_id
   AND s.project_id=q.project_id AND s.script_id=q.script_id AND s.script_version=q.script_version
   AND s.request_hash=q.request_hash AND s.idempotency_key='render:' || q.request_hash
 LEFT JOIN render_jobs j ON j.id=s.job_id AND j.workspace_id=q.workspace_id AND j.project_id=q.project_id
   AND j.script_id=s.script_id AND j.script_version=s.script_version AND j.task_id=s.task_id
   AND j.idempotency_key=s.idempotency_key AND j.provider=s.provider AND j.provider_model=s.provider_model
 LEFT JOIN video_assets v ON v.id=j.asset_id AND v.workspace_id=j.workspace_id AND v.kind='clip'
   AND v.status='registered' AND v.provenance->>'source'='generated'
 LEFT JOIN LATERAL (
   SELECT a.status,a.consumed_at,${approvalState} AS effective FROM approvals a
     WHERE ${approvalScope} ORDER BY a.created_at DESC,a.approval_id DESC LIMIT 1
 ) a ON TRUE
 LEFT JOIN LATERAL (
   SELECT b.payload->'decision'->'after' AS after FROM biz_events b
    WHERE b.tenant_id=q.tenant_id AND b.workspace_id=q.workspace_id
     AND b.payload->'object'->>'type'='render_job' AND b.payload->'object'->>'id'=j.id
     AND b.payload->'who'->>'type'='system' AND b.payload->'who'->>'id'='render-poller'
     AND b.payload->'decision'->>'action' IN ('render.complete','render.ingest.complete')
     AND b.payload->'decision'->'after'->>'provider'=q.provider
     AND b.payload->'decision'->'after'->>'task_id'=j.task_id
     AND b.payload->'decision'->'after'->>'asset_id'=v.id
     AND b.payload->'decision'->'after'->>'local_path'=v.meta->>'localPath'
     AND b.payload->'decision'->'after'->'mock'='false'::jsonb
     AND b.payload->'decision'->'after'->'ingest'->'ok'='true'::jsonb
     AND b.payload->'receipt'->'synced'='true'::jsonb AND b.payload->'receipt'->>'snapshot_uri'=j.result_url
    ORDER BY b.seq DESC LIMIT 1
 ) e ON TRUE`;

function state(row?: Completed) {
  if (!row) return "unsubmitted";
  if (row.status !== "passed") return "review_blocked";
  if (!row.submission) {
    switch (row.approval_state) {
      case "pending": return "approval_pending";
      case "expired": return "approval_expired";
      case "consumed": return "reconciliation_required";
      case "unverified": return "unverified";
      case null: return new Date(row.expires_at).getTime() <= Date.now() ? "review_blocked" : "qualified";
      case "approved": return "qualified";
      default: return "review_blocked";
    }
  }
  if (row.submission === "rejected" || row.render === "failed") return "failed";
  if (["unknown", "submitting", "accepted"].includes(row.submission)) return "reconciliation_required";
  if (row.submission !== "finalized") return "reserved";
  if (row.render === "submitted" || row.render === "rendering") return "rendering";
  if (row.render === "done" && !row.asset_id) return "ingesting";
  return row.render === "done" && row.accepted && row.ingested ? "ingested" : "unverified";
}

async function current(input: Input, stageId: string) {
  const { scope, projectId, runId, attempt } = input;
  const [row] = await scopedQuery<{ id: string; run_id: string; attempt: number; output_sha256: string; status: string }>(
    input.app, scope, `SELECT r.id,r.run_id,r.attempt,r.status,r.output_sha256 FROM production_stage_runs r
      JOIN workspaces w ON w.id=r.workspace_id AND w.tenant_id=$1
      WHERE r.workspace_id=$2 AND r.project_id=$3 AND r.stage_id='preproduction' ORDER BY r.attempt DESC LIMIT 1`,
    [scope.tenantId, scope.workspaceId, projectId]);
  requireProof(row?.id === stageId && row.run_id === runId && row.status === "done" && row.attempt === attempt && digest(row.output_sha256));
  return row.output_sha256;
}

/** Count authorization, recorded dispatch starts and accepted remote tasks
 * independently. Expired approvals and reconciliation reads never count as
 * another trigger. Scope is the current, immutable preproduction source. */
async function renderMetrics(input: Input, stageId: string, progress: { shotId: string; state: string }[]) {
  const { scope, projectId } = input;
  const rows = await scopedQuery<{ shot_id: string; pending: number; expired: number; consumed: number;
    state: string | null; dispatch_count: number | null; accepted_task: string | null }>(input.app, scope,
    `SELECT q.shot_id, a.pending, a.expired, a.consumed, s.state, s.dispatch_count,
       CASE WHEN s.state IN ('accepted','finalized') AND s.receipt->'mock'='false'::jsonb
         AND s.receipt->>'taskId'=s.task_id AND s.receipt->>'jobId'=s.job_id
         AND s.provider=q.provider AND s.provider_model=q.provider_model THEN s.task_id END AS accepted_task
     FROM production_qualifications q
     LEFT JOIN generation_submissions s ON s.tenant_id=q.tenant_id AND s.workspace_id=q.workspace_id
       AND s.project_id=q.project_id AND s.script_id=q.script_id AND s.script_version=q.script_version
       AND s.request_hash=q.request_hash AND s.idempotency_key='render:' || q.request_hash
     CROSS JOIN LATERAL (
       SELECT count(*) FILTER (WHERE effective='pending')::int AS pending,
         count(*) FILTER (WHERE effective='expired')::int AS expired,
         count(*) FILTER (WHERE effective='consumed' AND status='approved')::int AS consumed
       FROM (SELECT a.status,${approvalState} AS effective FROM approvals a WHERE ${approvalScope}) tickets
     ) a
     WHERE q.tenant_id=$1 AND q.workspace_id=$2 AND q.project_id=$3 AND q.source_stage_run_id=$4`,
    [scope.tenantId, scope.workspaceId, projectId, stageId]);
  let approvalPending = 0, approvalConsumed = 0, approvalExpired = 0, uncertainSubmissions = 0;
  const byShot = new Map<string, number>(), accepted = new Set<string>();
  for (const row of rows) {
    approvalPending += row.pending;
    approvalConsumed += row.consumed;
    approvalExpired += row.expired;
    if (!row.state) continue;
    byShot.set(row.shot_id, (byShot.get(row.shot_id) ?? 0) + (row.dispatch_count ?? 0));
    if (row.accepted_task) accepted.add(row.accepted_task);
    else if (row.state !== "reserved" && row.state !== "rejected") uncertainSubmissions++;
  }
  const starts = [...byShot.values()];
  const dispatchStarts = starts.reduce((n, v) => n + v, 0);
  const additionalDispatches = starts.reduce((n, v) => n + Math.max(0, v - 1), 0);
  const ingestedShots = progress.filter(shot => shot.state === "ingested").length;
  const firstPass = additionalDispatches > 0 ? false : !uncertainSubmissions && progress.length > 0
    && progress.length === ingestedShots && ingestedShots === accepted.size
    && progress.every(({shotId}) => byShot.get(shotId) === 1) ? true : "unknown";
  return { approvalPending, approvalConsumed, approvalExpired, dispatchStarts, additionalDispatches,
    acceptedTasks: accepted.size, uncertainSubmissions, ingestedShots, firstPass };
}

async function projectFrames(input: Input) {
  const { app, scope, projectId, runId, attempt, env = process.env } = input;
  const { production, status } = await openProductionShotList(input);
  const stageRunId = production.sourceStageRunId, promptsSha256 = production.promptsSha256;
  const outputSha256 = await current(input, stageRunId);
  const rows = await scopedQuery<Completed>(app, scope, linked, [scope.tenantId, scope.workspaceId, projectId, stageRunId]);
  const byShot = new Map(rows.map(row => [row.shot_id, row]));
  const progress = production.shots.map(({ shotId }) => ({ shotId, state: state(byShot.get(shotId)) }));
  const identity = { projectId, runId, attempt, stageRunId, outputSha256, promptsSha256, progress,
    renderMetrics: await renderMetrics(input, stageRunId, progress) };
  if (!progress.every(shot => shot.state === "ingested")) return { ...identity, receipt: null };
  requireProof(byShot.size === production.shots.length && byShot.size > 0);
  const base = await realpath(archiveWorkDir(env));
  const dir = join(base, "archive", scope.workspaceId, projectId);
  const stem = "stages/preproduction/attempt-" + attempt;
  const output = (await checkedFile(join(dir, stem + ".output.json"), outputSha256, true)).data;
  requireProof(output.cliShotlistRef === stem + ".shotlist.json" && digest(output.cliShotlistSha256));
  const sheet = (await checkedFile(join(dir, output.cliShotlistRef), output.cliShotlistSha256, true)).data;
  requireProof(sheet?.schemaVersion === "workloom.preproduction-cli-handoff/v1" && sheet.projectId === projectId
    && sheet.source?.projectId === projectId && sheet.source.runId === runId && sheet.source.attempt === attempt
    && sheet.source.tenantId === scope.tenantId && sheet.source.workspaceId === scope.workspaceId
    && sheet.source.issuer === "workloom.studio-worker" && sheet.shots?.length === production.shots.length);
  const media = await realpath(mediaRoot(env)), tasks = new Set<string>(), shots = [];
  const stages = sheet.preproduction?.stages;
  const cinematography = [];
  for (const [index, card] of production.shots.entries()) {
    const { shotId, durationSec, promptSha256 } = card, shot = sheet.shots[index], row = byShot.get(shotId)!;
    requireProof(shot.shotId === shotId && shot.duration === durationSec && shot.prompt === card.prompt && card.prompt === row.original_prompt
      && Number(row.duration) === durationSec && row.source_attempt === attempt && row.source_output_sha256 === outputSha256
      && row.prompts_sha256 === promptsSha256 && row.task_id && !tasks.has(row.task_id) && digest(row.sha256)
      && row.local_path === "video/" + scope.workspaceId + "/" + row.sha256 + ".mp4");
    tasks.add(row.task_id);
    verifyCompletedQualification(row, env);
    if (row.provider === "happywan") {
      const { ticket } = await status(shotId);
      requireProof(row.approval && ticket?.status === "submitted" && ticket.jobId === row.job_id
        && ticket.requestHash === row.request_hash && ticket.durationSec === durationSec);
    }
    const { size } = await checkedFile(join(media, row.local_path), row.sha256);
    requireProof(size === Number(row.ingested_bytes));
    const scene = card.sceneReference;
    const hasDirectives = Array.isArray(stages?.directorSkills?.details);
    if (scene || hasDirectives) {
      // Read one request at a time: reference media can make a body large.
      // Neither the prompt nor provider details cross the status boundary.
      const [stored] = await scopedQuery<{ compiled_request: CompiledProviderRequest }>(app, scope,
        `SELECT compiled_request FROM production_qualifications
          WHERE tenant_id=$1 AND workspace_id=$2 AND project_id=$3 AND source_stage_run_id=$4
            AND id=$5 AND payload_hash=$6 AND request_hash=$7`,
        [scope.tenantId, scope.workspaceId, projectId, stageRunId, row.id, row.payload_hash, row.request_hash]);
      requireProof(stored);
      if (scene) {
        const request = stored.compiled_request;
        requireProof(row.provider === "happywan" && request.provider === row.provider
          && scene.bindingSha256 === request.sceneReference?.bindingSha256 && scene.sha256 === request.sceneReference.sha256
          && card.happyWanReferenceImages?.at(-1)?.sha256 === scene.sha256);
        verifiedProviderPrompt(request, row.payload_hash, card.prompt);
        verifyHappyWanMedia(request.body, card.happyWanReferenceImages!);
      }
      if (hasDirectives) cinematography.push(cinematicDelivery(stages, shotId, card.prompt, stored.compiled_request, row.payload_hash));
    }
    shots.push({ shotId, durationSec, promptSha256, sha256: row.sha256, bytes: size, taskId: row.task_id,
      jobId: row.job_id, assetId: row.asset_id, scriptId: row.script_id, qualificationId: row.id,
      ...(scene ? { sceneReference: { spaceId: scene.spaceId, stateId: scene.stateId, viewId: scene.viewId,
        bindingSha256: scene.bindingSha256, sha256: scene.sha256, ordinal: card.happyWanReferenceImages!.length,
        visualReview: "unverified" } } : {}),
      provider: row.provider, modelId: row.model_id, requestHash: row.request_hash, payloadHash: row.payload_hash });
  }
  requireProof(await current(input, stageRunId) === outputSha256);
  const receipt = signServiceSources(env, { schemaVersion: "workloom.service-film-sources/v1", ...scope,
    projectId, runId, attempt, stageRunId, outputSha256, promptsSha256, shotlistSha256: output.cliShotlistSha256, shots });
  const result = { ...identity, mediaRootSha256: hash(media), receipt, ...(cinematography.length
    ? { cinematography, cinematographySignature: signCinematography(env, receipt, cinematography) } : {}) };
  if (!input.includeDelivery) return result;
  const signing = renderSigningReadiness(env);
  requireProof(signing.ready);
  // Same processor and checks as the local read-only workflow. Keep its
  // media dependencies lazy on hosts that never perform local post.
  const root = resolve(import.meta.dirname, "../../../..");
  const module = new URL("../../../../scripts/tools/lib/service-film-workflow.mjs", import.meta.url);
  const { readProjectDelivery } = await import(module.href);
  let delivery: { state: string; delivered: boolean; manifestSha256?: string; durationSeconds?: number;
    coverMode?: string; serviceReceiptSha256?: string; errorCode?: string };
  try {
    delivery = await readProjectDelivery({ root, studioRoot: base, workspaceId: scope.workspaceId, env,
      source: { attempt, outputSha256 }, receipt: { projectId, runId, durationSeconds: sheet.metadata?.brief?.duration },
      serviceProof: { bytes: Buffer.from(JSON.stringify(receipt) + "\n"), publicKey: signing.publicKey,
        mediaRootSha256: result.mediaRootSha256 } });
  } catch {
    // An unreadable journal does not invalidate the original service clips.
    delivery = { state: "delivery_unverified", delivered: false, errorCode: "DELIVERY_INSPECTION_FAILED" };
  }
  requireProof(await current(input, stageRunId) === outputSha256);
  return { ...result, delivery };
}

/** Keep filesystem paths and original provider errors private. */
export async function serviceFilmSources(input: Input) {
  try { return await projectFrames(input); }
  catch (error) {
    if (error instanceof SubmissionError) throw error;
    throw new SubmissionError("SERVICE_SOURCE_UNVERIFIED", "服务原片或当前归档无法读取，请核对当前项目与原任务");
  }
}
