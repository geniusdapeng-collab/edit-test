/**
 * Commit a trusted worker's continuation of the same failed preproduction
 * attempt. The worker owns the project lease until this call returns. Prior
 * failure bytes and decisions must survive even when the transaction aborts.
 * No generation, dispatch, credential access or approval is performed here.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gatewayAppendOnClient } from "@workloom/base/workdata";
import { sha256Json } from "@workloom/pipeline-control";
import { ArchiveStore, isMarketingReportInterruption } from "@hyperreality/video-studio";
import { memberAccessGrants } from "../service/access-authority.js";
import { archiveWorkDir, projectRunLockKey, type ProjectLease } from "./archive-host.js";

export interface ContinuedStageCommit {
  scope: { tenantId: string; workspaceId: string };
  projectId: string;
  runId: string;
  attempt: number;
  stageRunId: string;
  expectedOutputSha256: string;
  operatorId: string;
  lease: ProjectLease;
  output: unknown;
}

const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2));
function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error("STAGE_CONTINUATION_" + code);
}

async function read(file: string): Promise<Buffer> {
  check(await realpath(file) === file, "UNSAFE_PATH");
  const f = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await f.stat();
    check(info.isFile() && info.nlink === 1 && info.size > 0 && info.size <= 8_000_000, "UNSAFE_FILE");
    const bytes = await f.readFile();
    check(bytes.length === info.size && await realpath(file) === file, "SOURCE_CHANGED");
    return bytes;
  } finally { await f.close(); }
}

async function durableWrite(file: string, bytes: Buffer, backup = false) {
  const target = backup ? file : file + "." + randomUUID() + ".tmp";
  const handle = await open(target, "wx", backup ? 0o400 : 0o600);
  try {
    try { await handle.writeFile(bytes); await handle.sync(); }
    finally { await handle.close(); }
    if (!backup) await rename(target, file);
    const directory = await open(dirname(file), "r");
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { if (!backup) await rm(target, { force: true }); }
}

async function preserve(file: string, bytes: Buffer) {
  try { await durableWrite(file, bytes, true); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  check((await read(file)).equals(bytes), "BACKUP_CONFLICT");
}

/** Only this lease's own backend can complete the attempt. Check the lock
 * rather than acquiring a new one after a lease was released. */
type StageIdentity = Pick<ContinuedStageCommit, "scope" | "projectId" | "runId" | "attempt" | "operatorId" | "lease">;

async function guardLease(client: import("pg").PoolClient, input: Omit<StageIdentity, "operatorId">) {
  const { scope, projectId } = input;
  const lease = await client.query(`
    SELECT 1 FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory'
      AND granted AND mode='ExclusiveLock' AND objsubid=1
      AND ((classid::bigint << 32) | objid::bigint)=hashtext($1)::bigint
      AND current_setting('app.workspace_id',true)=$2 AND current_setting('app.tenant_id',true)=$3`,
    [projectRunLockKey(scope, projectId), scope.workspaceId, scope.tenantId]);
  check(lease.rowCount === 1, "LEASE_REQUIRED");
  const key = [scope.tenantId, scope.workspaceId, projectId];
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
    JSON.stringify(["archive-stage", ...key, "preproduction"]),
  ]);
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    JSON.stringify(["archive-manifest", ...key]),
  ]);
}

async function guardOperator(client: import("pg").PoolClient, input: StageIdentity) {
  const { scope, operatorId } = input;
  const permissions = await client.query<Parameters<typeof memberAccessGrants>[0]>(`
    SELECT m.role, m.permissions, t.plan FROM members m
      JOIN workspaces w ON w.id=m.workspace_id JOIN tenants t ON t.id=w.tenant_id
     WHERE t.id=$1 AND w.id=$2 AND m.member_no=$3 AND m.status='active' AND t.status='active'
       AND m.role='owner' FOR SHARE OF m`, [scope.tenantId, scope.workspaceId, operatorId]);
  const current = permissions.rows[0];
  check(permissions.rowCount === 1 && current?.role === "owner"
    && memberAccessGrants({ ...current, guest: operatorId === "GUEST" }).actionPermissions.includes("workspace.write"),
    "FORBIDDEN");
}

const candidate = `
  r.workspace_id=$2 AND r.project_id=$3 AND r.attempt=$5 AND r.run_id=$6
  AND r.stage_id='preproduction' AND r.pipeline_run_id IS NULL AND r.status='failed'
  AND r.finished_at IS NOT NULL
  AND r.error_class IS DISTINCT FROM 'RECEIPT_UNVERIFIED'
  AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id=$2 AND w.tenant_id=$1)
  AND NOT EXISTS (SELECT 1 FROM production_stage_runs s WHERE s.workspace_id=$2 AND s.project_id=$3
    AND (s.status='running' OR s.error_class='RECEIPT_UNVERIFIED'
      OR (s.status='interrupted' AND s.output_ref IS NOT NULL)
      OR (s.stage_id='preproduction' AND s.attempt>=$5 AND s.id<>r.id)))
  AND NOT EXISTS (SELECT 1 FROM production_qualifications q WHERE q.workspace_id=$2 AND q.project_id=$3)
  AND NOT EXISTS (SELECT 1 FROM generation_submissions s WHERE s.workspace_id=$2 AND s.project_id=$3)
  AND NOT EXISTS (SELECT 1 FROM render_jobs j WHERE j.workspace_id=$2 AND j.project_id=$3)
  AND NOT EXISTS (SELECT 1 FROM approvals a JOIN biz_events e ON e.event_id=a.event_id
    AND e.workspace_id=a.workspace_id AND e.tenant_id=a.tenant_id
    WHERE a.workspace_id=$2 AND a.tenant_id=$1 AND a.status='pending'
      AND (e.payload->'object'->>'id'=$3 OR starts_with(e.payload->'object'->>'id',$3 || ':')
        OR e.payload->'decision'->'after'->>'projectId'=$3))`;

const unchanged = candidate + " AND r.id=$4 AND r.output_ref=$7 AND r.output_sha256=$8";
const resultAction = "video.preproduction.continuation_result";
const resultEvent = `FROM biz_events e
  WHERE e.tenant_id=$1 AND e.workspace_id=$2 AND e.event_id ~ '^E-[0-9]+$'
    AND e.payload->'who'->>'type'='system' AND e.payload->'who'->>'id'='video-studio'
    AND e.payload->'object'->>'type'='video_project' AND e.payload->'object'->>'id'=$3
    AND e.payload->'decision'->>'action'='${resultAction}' AND e.payload->'decision'->'after'->>'sourceOutputSha256'=`;

/** Use the same locks, operator permissions and exclusions at launch and final CAS. */
async function readCandidate(input: StageIdentity, kind: "marketing" | "narrative", beforeDispatch = false) {
  const { lease, projectId, runId, attempt, scope } = input;
  check(lease.projectId === projectId, "LEASE_REQUIRED");
  return lease.withScopedTransaction(async client => {
    await guardLease(client, input);
    await guardOperator(client, input);
    const result = await client.query<{
      id: string; input_ref: string; output_ref: string; output_sha256: string;
      error_class: string | null; error_msg: string | null; created_at: Date | string;
    }>(`SELECT r.id,r.input_ref,r.output_ref,r.output_sha256,r.error_class,r.error_msg,p.created_at
        FROM production_stage_runs r JOIN video_projects p ON p.workspace_id=r.workspace_id AND p.id=r.project_id
       WHERE p.kind=$7 AND p.status='preproduction' AND r.input_ref=$4 AND ${candidate}
         ${beforeDispatch ? `AND NOT EXISTS (SELECT 1 ${resultEvent}r.output_sha256)` : ""}
       FOR SHARE OF p,r`, [scope.tenantId, scope.workspaceId, projectId,
        `stages/preproduction/attempt-${attempt}.input.json`, attempt, runId, kind]);
    check(result.rowCount === 1 && result.rows[0], "STALE_OR_BUSY");
    return result.rows[0];
  });
}

export const readContinuationCandidate = (input: StageIdentity) => readCandidate(input, "narrative");
export const readG3ContinuationCandidate = (input: StageIdentity, beforeDispatch = false) => readCandidate(input, "marketing", beforeDispatch);

type G4Identity = Omit<StageIdentity, "operatorId">;
interface G4Binding {
  inputSha256: string;
  sourceOutputSha256: string | null;
  claimSha256: string | null;
  reportSha256: string;
  nativeSha256: string;
  approvalSha256: string;
}
const approvalAction = "video.preproduction.marketing_g4_approved";

/** A live worker can sign only its running stage or its owner's exact failed
 * predecessor. Reconciliation reads the signature, never writes one. */
export async function bindMarketingG4(input: G4Identity, binding: G4Binding,
  mode: { record: true; continuation?: { stageRunId: string; operatorId: string } } | { record: false; stageRunId: string }) {
  const { scope, projectId, runId, attempt, lease } = input;
  const { inputSha256, sourceOutputSha256, claimSha256, reportSha256, nativeSha256, approvalSha256 } = binding;
  const initial = sourceOutputSha256 === null;
  check(lease.projectId === projectId && (initial === (claimSha256 === null))
    && [inputSha256, reportSha256, nativeSha256, approvalSha256, ...(initial ? [] : [sourceOutputSha256, claimSha256])]
      .every(s => typeof s === "string" && /^[a-f0-9]{64}$/u.test(s)), "G4_BINDING");
  const actor = { type: "system" as const, id: "video-studio" };
  return lease.withScopedTransaction(async client => {
    await guardLease(client, input);
    let stageRunId: string;
    if (mode.record) {
      check(initial === !mode.continuation, "G4_BINDING");
      if (mode.continuation) await guardOperator(client, { ...input, operatorId: mode.continuation.operatorId });
      const stem = `stages/preproduction/attempt-${attempt}`;
      const stage = await client.query<{ id: string }>(`
        SELECT r.id AS id FROM production_stage_runs r JOIN video_projects p
          ON p.workspace_id=r.workspace_id AND p.id=r.project_id
         WHERE p.kind='marketing' AND p.status='preproduction' AND r.input_ref=$4 AND
         ${initial ? `r.workspace_id=$2 AND r.project_id=$3 AND r.attempt=$5 AND r.run_id=$6
           AND r.stage_id='preproduction' AND r.pipeline_run_id IS NULL AND r.status='running'
           AND r.output_ref IS NULL AND r.output_sha256 IS NULL AND r.finished_at IS NULL
           AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id=$2 AND w.tenant_id=$1)`
          : candidate + " AND r.id=$7 AND r.output_ref=$8 AND r.output_sha256=$9"
            + ` AND NOT EXISTS (SELECT 1 ${resultEvent}r.output_sha256)`}
          FOR SHARE OF p,r`, [scope.tenantId, scope.workspaceId, projectId, stem + ".input.json", attempt, runId,
            ...(mode.continuation ? [mode.continuation.stageRunId, stem + ".output.json", sourceOutputSha256] : [])]);
      check(stage.rowCount === 1 && stage.rows[0]?.id, "G4_STALE");
      stageRunId = stage.rows[0].id;
    } else stageRunId = mode.stageRunId;
    const after = { projectId, runId, attempt, stageId: "preproduction", stageRunId, pipelineKind: "marketing", ...binding };
    const records = () => client.query<{ binding: unknown }>(`
      SELECT e.payload->'decision'->'after' AS binding FROM biz_events e
       WHERE e.tenant_id=$1 AND e.workspace_id=$2 AND e.event_id ~ '^E-[0-9]+$'
         AND e.payload->'who'->>'type'='system' AND e.payload->'who'->>'id'='video-studio'
         AND e.payload->'object'->>'type'='video_project' AND e.payload->'object'->>'id'=$3
         AND e.payload->'decision'->>'action'='${approvalAction}'
         AND e.payload->'decision'->'after'->>'stageRunId'=$4
         AND e.payload->'decision'->'after'->>'sourceOutputSha256' IS NOT DISTINCT FROM $5::text LIMIT 2`,
      [scope.tenantId, scope.workspaceId, projectId, stageRunId, sourceOutputSha256]);
    if (mode.record) {
      check((await records()).rowCount === 0, "G4_ALREADY_RECORDED");
      const receipt = await gatewayAppendOnClient(client, { ...scope, actor }, {
        who: actor,
        context: { tenant_id: scope.tenantId, workspace_id: scope.workspaceId, channel: "inapp", time: new Date().toISOString() },
        object: { type: "video_project", id: projectId },
        decision: { action: approvalAction, after, basis: ["G4 原稿与本轮 G1 至 G4 完整裁决已归档，后续制作仍须独立验收"] },
        rule_impact: [],
      });
      check(!receipt.deduped && !receipt.piiHits && /^E-[0-9]+$/u.test(receipt.eventId), "G4_UNVERIFIED");
    }
    const result = await records();
    check(result.rowCount === 1 && isDeepStrictEqual(result.rows[0]?.binding, after), "G4_UNVERIFIED");
    return stageRunId;
  });
}

interface ResultBinding {
  stageRunId: string;
  sourceOutputSha256: string;
  inputSha256: string;
  claimSha256: string;
  resultSha256: string;
}

/** Persist only worker-generated digests. A file, a neighbouring checksum or a
 * replay event is never an authority for adopting a result after a crash. */
export async function bindG3Result(input: StageIdentity, binding: ResultBinding, mode: "record" | "verify") {
  const { scope, projectId, runId, attempt, operatorId, lease } = input;
  const { stageRunId, sourceOutputSha256, inputSha256, claimSha256, resultSha256 } = binding;
  check(lease.projectId === projectId && stageRunId
    && [sourceOutputSha256, inputSha256, claimSha256, resultSha256].every(h => /^[a-f0-9]{64}$/u.test(h)), "RESULT_BINDING");
  const actor = { type: "system" as const, id: "video-studio" };
  const after = { projectId, runId, attempt, operatorId, stageId: "preproduction", stageRunId,
    pipelineKind: "marketing", sourceOutputSha256, inputSha256, claimSha256, resultSha256 };
  return lease.withScopedTransaction(async client => {
    await guardLease(client, input);
    await guardOperator(client, input);
    const records = await client.query<{ binding: unknown }>(
      `SELECT e.payload->'decision'->'after' AS binding ${resultEvent}$4 LIMIT 2`,
      [scope.tenantId, scope.workspaceId, projectId, sourceOutputSha256]);
    if (mode === "verify") {
      check(records.rowCount === 1 && isDeepStrictEqual(records.rows[0]?.binding, after), "RESULT_UNVERIFIED");
      return;
    }
    check(mode === "record" && records.rowCount === 0, "RESULT_ALREADY_RECORDED");
    const receipt = await gatewayAppendOnClient(client, { ...scope, actor }, {
      who: actor,
      context: { tenant_id: scope.tenantId, workspace_id: scope.workspaceId, channel: "inapp", time: new Date().toISOString() },
      object: { type: "video_project", id: projectId },
      decision: { action: resultAction, after, basis: ["记录同轮执行结果原始摘要，尚未验收或提交"] }, rule_impact: [],
    });
    check(!receipt.deduped && !receipt.piiHits && /^E-[0-9]+$/u.test(receipt.eventId), "RESULT_UNVERIFIED");
  });
}

interface StageTransition {
  inputSha256: string;
  sourceDecisionId: string;
  failure?: { errorClass: string; errorMsg: string };
}

type G6Rejection = Required<StageTransition>;
type G7Rejection = Required<StageTransition> & { kind: "narrative-g7" };
type GateRejection = Required<StageTransition> & { kind: "narrative-gate" };
type G5Rejection = Required<StageTransition> & { kind: "g5-portrait" };
type Transition = (StageTransition & { kind: "marketing" }) | (G6Rejection & { kind: "narrative" }) | G7Rejection | GateRejection | G5Rejection;

/** G5 can be retried only with the same passed predecessor gates and the
 * source G5 decision. A second rejection is archived, never reparsed. */
function checkG5PortraitRejection(previous: Buffer, bytes: Buffer, decisionId: string, kind: string) {
  const source = JSON.parse(previous.toString("utf8")), result = JSON.parse(bytes.toString("utf8"));
  const { gates, ...scope } = result.productionEvidence;
  const { gates: old, ...origin } = source.productionEvidence ?? {};
  const order = kind === "marketing"
    ? ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL", "G5_PORTRAIT"]
    : ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL", "G5_PORTRAIT"];
  check(isDeepStrictEqual(scope, origin) && Array.isArray(old) && old.length === order.length
    && Array.isArray(gates) && gates.length === order.length
    && order.every((key, i) => old[i]?.gate === key && gates[i]?.gate === key), "G5_PREDECESSOR");
  check(old.slice(0, -1).every((gate: { approved: boolean; status: string; degraded: boolean }) =>
    gate.approved === true && gate.status === "passed" && gate.degraded === false)
    && old.slice(0, -1).every((gate: unknown, i: number) => isDeepStrictEqual(gates[i], gate)), "G5_PREDECESSOR");
  const priorG5 = old[old.length - 1], g5 = gates[gates.length - 1];
  check(priorG5.approved === false && ["failed", "blocked"].includes(String(priorG5.status))
    && priorG5.degraded === false
    && (priorG5.autoApproval?.evidenceDigest === decisionId
      || (priorG5.autoApproval === undefined && sha256Json(priorG5) === decisionId)), "G5_DECISION");
  check(g5.approved === false && ["failed", "blocked"].includes(String(g5.status)) && g5.degraded === false
    && g5.supersedesDecisionId === decisionId, "G5_REJECTION");
  check(!result.receiptUnverified && !result.promptsRef && !result.cliShotlistRef && !result.marketingFactsRef
    && !result.shotlistRef && !result.scenePolicyReportRef && !result.insightContinuation
    && !result.promptContinuation && !result.finalContinuation && !result.narrativeGateContinuation, "G5_OUTCOME");
}

/** The gate runner verifies all external artifacts. Inside the transaction bind
 * that verdict to the bytes of the locked source, including its accepted gates. */
function checkNarrativeRejection(previous: Buffer, bytes: Buffer, decisionId: string) {
  const source = JSON.parse(previous.toString("utf8")), result = JSON.parse(bytes.toString("utf8"));
  const { gates, ...scope } = result.productionEvidence;
  const { gates: old, ...origin } = source.productionEvidence ?? {};
  const order = ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT"];
  check(isDeepStrictEqual(scope, origin) && Array.isArray(old) && old.length === order.length
    && gates.length === order.length && order.every((key, i) => old[i]?.gate === key && gates[i]?.gate === key)
    && old.slice(0, 3).every((g: { approved: boolean; status: string; degraded: boolean }, i: number) =>
      g.approved === true && g.status === "passed" && g.degraded === false && isDeepStrictEqual(gates[i], g))
    && old[3].approved === false && ["failed", "blocked"].includes(old[3].status)
    && old[3].decisionId === decisionId && gates[3].supersedesDecisionId === decisionId, "G6_PREDECESSOR");
  const gate = gates[3], quality = gate.promptQuality;
  check(!source.receiptUnverified && !result.insightContinuation && !result.insightInterruption
    && gate.via === "llm" && gate.degraded === false && gate.approved === false
    && typeof gate.decisionId === "string" && gate.decisionId.trim()
    && quality?.mode === "enforce" && quality.g6Eligible === false && quality.decisionId === gate.decisionId
    && ["rejected", "stalled"].includes(quality.status)
    && Array.isArray(gate.evidence) && gate.evidence.length > 0, "G6_REJECTION");
}

/** A G7-only continuation keeps all four passed gates (including G6) byte-identical. */
function checkNarrativeG7Rejection(previous: Buffer, bytes: Buffer, decisionId: string) {
  const source = JSON.parse(previous.toString("utf8")), result = JSON.parse(bytes.toString("utf8"));
  const { gates, ...scope } = result.productionEvidence;
  const { gates: old, ...origin } = source.productionEvidence ?? {};
  const order = ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"];
  check(isDeepStrictEqual(scope, origin) && Array.isArray(old) && old.length === order.length
    && Array.isArray(gates) && gates.length === order.length
    && order.every((key, i) => old[i]?.gate === key && gates[i]?.gate === key)
    && old.slice(0, 4).every((g: { approved: boolean; status: string; degraded: boolean }, i: number) =>
      g.approved === true && g.status === "passed" && g.degraded === false && isDeepStrictEqual(gates[i], g))
    && old[4].approved === false && ["failed", "blocked"].includes(String(old[4].status))
    && old[4].autoApproval?.evidenceDigest === decisionId
    && gates[4].approved === false && ["failed", "blocked"].includes(String(gates[4].status))
    && gates[4].via === "deterministic" && gates[4].degraded === false
    && isDeepStrictEqual(gates[4].promptContract, gates[3].promptContract)
    && gates[4].renderEligibility?.eligible === false
    && Array.isArray(gates[4].evidence) && gates[4].evidence.length > 0
    && !result.receiptUnverified && !result.promptsRef && !result.cliShotlistRef && !result.marketingFactsRef
    && !result.shotlistRef && !result.scenePolicyReportRef, "G7_REJECTION");
}

/** A G2–G4 continuation may replace only the rejected gate's proof. Passed
 * predecessor gate proofs must be byte-identical; the new proof must supersede
 * the exact source decision. The resumed gate may fail again or advance. */
function checkNarrativeGateRejection(previous: Buffer, bytes: Buffer, decisionId: string) {
  const source = JSON.parse(previous.toString("utf8")), result = JSON.parse(bytes.toString("utf8"));
  const { gates, ...scope } = result.productionEvidence;
  const { gates: old, ...origin } = source.productionEvidence ?? {};
  const order = ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"];
  const oldIndex = Array.isArray(old) ? old.length - 1 : -1;
  check(isDeepStrictEqual(scope, origin) && Array.isArray(old) && old.length >= 1 && old.length <= 3
    && oldIndex >= 0 && old.every((gate: { gate: string }, i: number) => gate.gate === order[i])
    && old.slice(0, oldIndex).every((gate: { approved: boolean; status: string; degraded: boolean }) =>
      gate.approved === true && gate.status === "passed" && gate.degraded === false)
    && old[oldIndex].approved === false && ["failed", "blocked"].includes(String(old[oldIndex].status))
    && old[oldIndex].degraded === false && old[oldIndex].autoApproval?.evidenceDigest === decisionId, "GATE_PREDECESSOR");
  check(Array.isArray(gates) && gates.length >= old.length && gates.length <= order.length
    && gates.every((gate: { gate: string }, i: number) => gate.gate === order[i]), "GATE_GATES");
  check(old.slice(0, oldIndex).every((gate: unknown, i: number) => isDeepStrictEqual(gates[i], gate))
    && gates[oldIndex].gate === old[oldIndex].gate && gates[oldIndex].supersedesDecisionId === decisionId, "GATE_SUPERSEDED");
  check(gates.slice(0, -1).every((gate: { approved: boolean; status: string; degraded: boolean }) =>
    gate.approved === true && gate.status === "passed" && gate.degraded === false), "GATE_PREDECESSOR");
  const last = gates[gates.length - 1];
  check(last.approved === false && ["failed", "blocked"].includes(String(last.status))
    && last.degraded === false, "GATE_REJECTION");
  check(!result.receiptUnverified && !result.promptsRef && !result.cliShotlistRef && !result.marketingFactsRef
    && !result.shotlistRef && !result.scenePolicyReportRef && !result.insightInterruption
    && !result.promptContinuation && !result.finalContinuation && !result.insightContinuation, "GATE_OUTCOME");
}

async function validateOutput(store: ArchiveStore, input: ContinuedStageCommit, bytes: Buffer, kind: string,
  previous: Buffer, transition?: Transition) {
  const result = JSON.parse(bytes.toString("utf8"));
  const evidence = result?.productionEvidence;
  check(bytes.length <= 8_000_000 && result?.success === !transition?.failure && result.degraded !== true
    && evidence?.issuer === "workloom.studio-worker" && evidence.schemaVersion === "workloom.preproduction-authority/v1"
    && evidence.tenantId === input.scope.tenantId && evidence.workspaceId === input.scope.workspaceId
    && evidence.projectId === input.projectId && evidence.runId === input.runId && evidence.attempt === input.attempt
    && evidence.pipelineKind === kind && Array.isArray(evidence.gates), "OUTPUT_UNVERIFIED");
  if (transition) {
    if (transition.kind === "g5-portrait") {
      const source = result.g5Continuation;
      const stem = `stages/preproduction/attempt-${input.attempt}`;
      check((kind === "narrative" || kind === "marketing") && source?.gate === "G5_PORTRAIT"
        && source.runId === input.runId && source.stageRunId === input.stageRunId
        && source.attempt === input.attempt && source.sourceOutputSha256 === input.expectedOutputSha256
        && source.sourceDecisionId === transition.sourceDecisionId && transition.sourceDecisionId
        && source.serial === 1 && source.limit === 1
        && sha(await read(join(store.root, stem + ".input.json"))) === transition.inputSha256, "SOURCE_CHANGED");
      check(transition.failure.errorClass && transition.failure.errorClass !== "RECEIPT_UNVERIFIED"
        && transition.failure.errorMsg?.trim()
        && (result.modelCallOutcomes === undefined || Array.isArray(result.modelCallOutcomes)
          && result.modelCallOutcomes.every((call: { dispatchOutcome?: string }) => call?.dispatchOutcome === "verified-complete")), "FAILURE_UNVERIFIED");
      checkG5PortraitRejection(previous, bytes, transition.sourceDecisionId, kind);
      return;
    }
    if (transition.kind === "narrative-gate") {
      const lineage = result.narrativeGateContinuation;
      const stem = `stages/preproduction/attempt-${input.attempt}`;
      check(kind === "narrative" && ["G2_THEME", "G3_INSIGHT", "G4_PRD"].includes(String(lineage?.gate))
        && lineage.runId === input.runId
        && lineage.stageRunId === input.stageRunId && lineage.attempt === input.attempt
        && lineage.sourceOutputSha256 === input.expectedOutputSha256
        && lineage.sourceDecisionId === transition.sourceDecisionId && transition.sourceDecisionId
        && sha(await read(join(store.root, stem + ".input.json"))) === transition.inputSha256, "SOURCE_CHANGED");
      check(transition.failure.errorClass && transition.failure.errorClass !== "RECEIPT_UNVERIFIED"
        && transition.failure.errorMsg?.trim()
        && (result.modelCallOutcomes === undefined || Array.isArray(result.modelCallOutcomes)
          && result.modelCallOutcomes.every((call: { dispatchOutcome?: string }) => call?.dispatchOutcome === "verified-complete")), "FAILURE_UNVERIFIED");
      checkNarrativeGateRejection(previous, bytes, transition.sourceDecisionId);
      return;
    }
    if (transition.kind === "narrative-g7") {
      const source = result.finalContinuation;
      const stem = `stages/preproduction/attempt-${input.attempt}`;
      check(kind === "narrative" && source?.gate === "G7_FINAL" && source.runId === input.runId
        && source.stageRunId === input.stageRunId && source.attempt === input.attempt
        && source.sourceOutputSha256 === input.expectedOutputSha256
        && source.sourceDecisionId === transition.sourceDecisionId && transition.sourceDecisionId
        && Number.isSafeInteger(source.serial) && source.serial >= 1
        && Number.isSafeInteger(source.limit) && source.serial <= source.limit
        && sha(await read(join(store.root, stem + ".input.json"))) === transition.inputSha256, "SOURCE_CHANGED");
      if (transition.failure) {
        check(transition.failure.errorClass && transition.failure.errorClass !== "RECEIPT_UNVERIFIED"
          && transition.failure.errorMsg?.trim()
          && (result.modelCallOutcomes === undefined || Array.isArray(result.modelCallOutcomes)
            && result.modelCallOutcomes.every((call: { dispatchOutcome?: string }) => call?.dispatchOutcome === "verified-complete")), "FAILURE_UNVERIFIED");
        checkNarrativeG7Rejection(previous, bytes, transition.sourceDecisionId);
        return;
      }
    } else {
    const marketing = transition.kind === "marketing";
    const source = marketing ? result.insightContinuation : result.promptContinuation;
    const stem = `stages/preproduction/attempt-${input.attempt}`;
    check(kind === transition.kind && source?.runId === input.runId && source.stageRunId === input.stageRunId
      && source.attempt === input.attempt && source.sourceOutputSha256 === input.expectedOutputSha256
      && source.sourceDecisionId === transition.sourceDecisionId && transition.sourceDecisionId
      && sha(await read(join(store.root, stem + ".input.json"))) === transition.inputSha256, "SOURCE_CHANGED");
    if (transition.failure) {
      const rejected = evidence.gates.filter((gate: { approved: boolean }) => gate.approved === false);
      const local = marketing && result.insightInterruption?.dispatchOutcome === "not-dispatched";
      const refused = marketing && result.insightInterruption?.dispatchOutcome === "provider-refused";
      const fusion = marketing && (result.insightInterruption?.dispatchOutcome === "fusion-invalid"
        || transition.failure.errorClass === "PRODUCTION_FUSION_INVALID");
      const signed = marketing && result.g4ApprovalSha256 !== undefined;
      if (signed && (local || fusion)) {
        const order = ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT", "G4_PRD"];
        const retained = JSON.parse(previous.toString("utf8")).productionEvidence?.gates;
        check(local && result.insightInterruption.gate === "G6_PROMPT" && evidence.gates.length === 4
          && /^[a-f0-9]{64}$/u.test(result.g4ApprovalSha256) && order.every((key,i) => {
            const gate = evidence.gates[i];
            return gate.gate === key && gate.approved === true && gate.status === "passed" && gate.degraded === false
              && gate.via === "llm" && gate.dispatchEvidence?.receiptUnverified === false
              && Array.isArray(gate.receipts) && gate.receipts.length > 0 && gate.receipts.length === gate.dispatchEvidence.invocations;
          }) && Array.isArray(retained) && retained.filter((g: { approved: boolean }) => g.approved)
            .every((g: unknown, i: number) => isDeepStrictEqual(g, evidence.gates[i])), "G4_BINDING");
      }
      check(transition.failure.errorClass && transition.failure.errorClass !== "RECEIPT_UNVERIFIED"
        && transition.failure.errorMsg?.trim() && !result.receiptUnverified && !result.promptsRef && !result.cliShotlistRef
        && !result.marketingFactsRef && !result.shotlistRef && !result.scenePolicyReportRef
        && (result.modelCallOutcomes === undefined || Array.isArray(result.modelCallOutcomes)
          && result.modelCallOutcomes.every((call: { dispatchOutcome?: string }) => call?.dispatchOutcome === "verified-complete"))
        && evidence.gates.every((gate: { dispatchEvidence?: { receiptUnverified?: boolean } }) =>
          gate.dispatchEvidence === undefined || gate.dispatchEvidence?.receiptUnverified === false)
        && (marketing && isMarketingReportInterruption(result)
          ? rejected.length === 0 && transition.failure.errorClass === "BUG" && transition.failure.errorMsg === result.failureMessage
          : fusion ? rejected.length === 0 && transition.failure.errorClass === "PRODUCTION_FUSION_INVALID"
          && (signed ? result.fusionRecovery?.reportSha256 === evidence.gates[3].autoApproval?.artifactSha256
            && /^[a-f0-9]{64}$/u.test(result.fusionRecovery?.exceptionSha256)
            : result.insightInterruption.gate === "G4_PRD" && evidence.gates.length === 3
              && result.insightInterruption.exceptionSha256 === result.fusionRecovery?.exceptionSha256)
          && Number.isSafeInteger(result.fusionRecovery?.settlements) && result.fusionRecovery.settlements > 0
          : refused ? rejected.length === 0 && transition.failure.errorClass === "PRODUCTION_PROVIDER_REFUSED"
          && result.providerRecovery?.status === 402 && result.providerRecovery?.taskHoldPreserved === true
          && result.insightInterruption.gate === "G4_PRD" && evidence.gates.length === 3
          && result.insightInterruption.refusalSha256 === result.providerRecovery.requestHash
          : local ? rejected.length === 0 && transition.failure.errorClass === "LOCAL_PREPARATION_FAILED"
            && (!signed || result.marketingDispatches?.pending === 0 && result.marketingDispatches.unverified === 0)
          : rejected.length === 1 && ["failed", "blocked"].includes(rejected[0].status)), "FAILURE_UNVERIFIED");
      if (!marketing) checkNarrativeRejection(previous, bytes, transition.sourceDecisionId);
      return;
    }
    check(marketing && result.marketingFactsRef === stem + ".marketing-facts.json"
      && sha(await read(join(store.root, result.marketingFactsRef))) === result.marketingFactsSha256, "FACTS_MISMATCH");
    }
  }
  for (const gate of ["G6_PROMPT", "G7_FINAL"]) {
    const matches = evidence.gates.filter((row: { gate: string }) => row.gate === gate);
    check(matches.length === 1 && matches[0].approved === true && matches[0].status === "passed"
      && matches[0].degraded !== true && Array.isArray(matches[0].evidence) && matches[0].evidence.length > 0,
      "GATE_UNVERIFIED");
  }
  for (const [file, ref, hash] of [["prompts", result.promptsRef, result.promptsSha256],
    ["shotlist", result.cliShotlistRef, result.cliShotlistSha256]]) {
    check(ref === `stages/preproduction/attempt-${input.attempt}.${file}.json`
      && sha(await read(join(store.root, ref))) === hash, "ARTIFACT_MISMATCH");
  }
}

export async function commitContinuedStage(input: ContinuedStageCommit) {
  return commit(input);
}

/** A verified marketing rejection advances only the existing failed row's receipt.
 * The original narrative entry point can still commit only a success. */
export async function commitG3ContinuedStage(input: ContinuedStageCommit, transition: StageTransition) {
  check(transition && /^[a-f0-9]{64}$/u.test(transition.inputSha256), "INVALID_INPUT");
  return commit(input, { ...transition, kind: "marketing" });
}

/** Record a verified narrative G6 rejection only. Success still requires
 * commitContinuedStage and the complete G6, G7 and handoff artifacts. */
export async function commitG6RejectedStage(input: ContinuedStageCommit, transition: G6Rejection) {
  check(transition?.failure && /^[a-f0-9]{64}$/u.test(transition.inputSha256)
    && typeof transition.sourceDecisionId === "string" && transition.sourceDecisionId.trim()
    && typeof transition.failure.errorClass === "string" && transition.failure.errorClass.trim()
    && typeof transition.failure.errorMsg === "string" && transition.failure.errorMsg.trim(), "INVALID_INPUT");
  return commit(input, { ...transition, kind: "narrative" });
}

/** Record a verified narrative G2-only continuation. Success continues to use
 * commitContinuedStage after the runner verifies the complete gate chain. */
export async function commitNarrativeGateContinuedStage(input: ContinuedStageCommit, transition: G6Rejection) {
  check(transition?.failure && /^[a-f0-9]{64}$/u.test(transition.inputSha256)
    && typeof transition.sourceDecisionId === "string" && transition.sourceDecisionId.trim()
    && typeof transition.failure.errorClass === "string" && transition.failure.errorClass.trim()
    && typeof transition.failure.errorMsg === "string" && transition.failure.errorMsg.trim(), "INVALID_INPUT");
  return commit(input, { ...transition, kind: "narrative-gate" });
}

/** Record a verified G5-only rejection after the optional same-attempt retry. */
export async function commitG5RejectedStage(input: ContinuedStageCommit, transition: G6Rejection) {
  check(transition?.failure && /^[a-f0-9]{64}$/u.test(transition.inputSha256)
    && typeof transition.sourceDecisionId === "string" && transition.sourceDecisionId.trim()
    && typeof transition.failure.errorClass === "string" && transition.failure.errorClass.trim()
    && typeof transition.failure.errorMsg === "string" && transition.failure.errorMsg.trim(), "INVALID_INPUT");
  return commit(input, { ...transition, kind: "g5-portrait" });
}

/** Record a verified narrative G7 rejection; G6 and its reviewed cards must remain unchanged. */
export async function commitG7RejectedStage(input: ContinuedStageCommit, transition: G6Rejection) {
  check(transition?.failure && /^[a-f0-9]{64}$/u.test(transition.inputSha256)
    && typeof transition.sourceDecisionId === "string" && transition.sourceDecisionId.trim()
    && typeof transition.failure.errorClass === "string" && transition.failure.errorClass.trim()
    && typeof transition.failure.errorMsg === "string" && transition.failure.errorMsg.trim(), "INVALID_INPUT");
  return commit(input, { ...transition, kind: "narrative-g7" });
}

async function commit(input: ContinuedStageCommit, transition?: Transition) {
  const { scope, projectId, runId, attempt, stageRunId, operatorId, expectedOutputSha256, lease } = input;
  check(lease?.projectId === projectId && Number.isSafeInteger(attempt) && attempt > 0
    && /^[a-f0-9]{64}$/u.test(expectedOutputSha256)
    && [scope.tenantId, scope.workspaceId, projectId, runId, stageRunId, operatorId].every(value =>
      typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/u.test(value)), "INVALID_INPUT");
  const store = new ArchiveStore(await realpath(archiveWorkDir()), scope.workspaceId, projectId);
  const stem = `stages/preproduction/attempt-${attempt}`;
  const outputRef = stem + ".output.json", outputFile = join(store.root, outputRef);
  const backupRef = stem + ".failed-" + expectedOutputSha256 + ".output.json";
  const next = json(input.output), outputSha256 = sha(next);
  const params = [scope.tenantId, scope.workspaceId, projectId, stageRunId, attempt, runId, outputRef, expectedOutputSha256];
  const identity = { projectId, stageRunId, runId, attempt, stageId: "preproduction", operatorId };
  const receipt = { outputRef, outputSha256, backupRef };
  const rejection = transition?.failure;
  const status = rejection ? "failed" : "done";
  const cas = transition ? unchanged + " AND r.input_ref=replace($7,'.output.json','.input.json')" : unchanged;
  const event = await lease.withScopedTransaction(async client => {
    await guardLease(client, input);
    await guardOperator(client, input);
    const project = await client.query(`SELECT p.kind, p.created_at FROM video_projects p JOIN workspaces w ON w.id=p.workspace_id
      WHERE w.tenant_id=$1 AND p.workspace_id=$2 AND p.id=$3 AND p.status='preproduction' FOR UPDATE OF p`, params.slice(0,3));
    check(project.rowCount === 1, "PROJECT_MISMATCH");
    const prior = await client.query(`SELECT r.error_class,r.error_msg,r.finished_at,r.duration_ms,r.cost
      FROM production_stage_runs r WHERE ${cas} FOR UPDATE OF r`, params);
    check(prior.rowCount === 1, "STALE_OR_BUSY");
    const failed = await read(outputFile);
    check(sha(failed) === expectedOutputSha256 && JSON.parse(failed.toString("utf8"))?.success === false, "FAILURE_MISMATCH");
    const manifest = await store.readManifest();
    check(manifest && manifest.ledger.preproduction?.attempt === attempt && manifest.ledger.preproduction.status === "failed"
      && manifest.pipelineKind === project.rows[0].kind
      && (!manifest.projectIdentity?.createdAt || manifest.projectIdentity.createdAt === new Date(project.rows[0].created_at).toISOString()),
      "ARCHIVE_MISMATCH");
    await validateOutput(store, input, next, project.rows[0].kind, failed, transition);
    await preserve(join(store.root, backupRef), failed);
    const evidenceRef = stem + ".failed-" + expectedOutputSha256 + ".receipt.json";
    const evidence = json({ ...identity, outputRef, backupRef, expectedOutputSha256, row: prior.rows[0] });
    await preserve(join(store.root, evidenceRef), evidence);
    const actor = { type: "system" as const, id: "video-studio" };
    const append = (action: string, after: Record<string, unknown>) => gatewayAppendOnClient(client, { ...scope, actor }, {
      who: actor, context: { tenant_id: scope.tenantId, workspace_id: scope.workspaceId, channel: "inapp", time: new Date().toISOString() },
      object: { type: "video_project", id: projectId },
      decision: { action, after: { ...identity, ...after }, basis: ["同一运行接续，保留旧失败回执和已核验的本次档案"] },
      rule_impact: [],
    });
    const previous = await append("video.preproduction.failure_preserved", { outputRef, backupRef, expectedOutputSha256,
      evidenceRef, evidenceSha256: sha(evidence) });
    try {
      check((await read(outputFile)).equals(failed), "SOURCE_CHANGED");
      await durableWrite(outputFile, next);
      check((await read(outputFile)).equals(next), "OUTPUT_CHANGED");
      const assignment = rejection ? "status='failed',error_class=$10,error_msg=$11" : "status='done',error_class=NULL,error_msg=NULL";
      const row = await client.query(`UPDATE production_stage_runs r SET ${assignment}, output_sha256=$9,
          finished_at=clock_timestamp() WHERE ${cas} RETURNING finished_at`,
        [...params, outputSha256, ...(rejection ? [rejection.errorClass, rejection.errorMsg] : [])]);
      check(row.rowCount === 1, "CAS_FAILED");
      const finishedAt = new Date(row.rows[0].finished_at).toISOString();
      const after = { ...receipt, previousEventId: previous.eventId, expectedOutputSha256, finishedAt };
      const completed = await append(rejection ? "video.preproduction.continuation_failed"
        : "video.preproduction.continuation_completed", after);
      return { ...identity, ...after, eventId: completed.eventId };
    } catch (error) {
      try {
        const current = await read(outputFile);
        if (current.equals(next)) await durableWrite(outputFile, failed);
        else check(current.equals(failed), "ROLLBACK_CONFLICT");
      } catch (restore) { throw new AggregateError([error, restore], "STAGE_CONTINUATION_ROLLBACK_FAILED"); }
      throw error;
    }
  });
  // Never roll back committed output on failure to write an archive projection.
  const archive = new ArchiveStore(archiveWorkDir(), scope.workspaceId, projectId,
    transition?.kind === "marketing" ? "marketing" : "narrative", undefined,
    async fn => lease.withScopedTransaction(async client => { await guardLease(client, input); return fn(); }));
  try {
    await archive.updateLedger("preproduction", { status, attempt, finishedAt: event.finishedAt });
    await archive.appendJsonl("events.jsonl", { kind: "stage." + status, continued: true, ...event });
  } catch (error) {
    throw new Error("STAGE_CONTINUATION_COMMITTED_ARCHIVE_UNVERIFIED", { cause: error });
  }
  return receipt;
}
