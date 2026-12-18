/** Authenticated CLI adapter. Only the service can compile, qualify and submit a production request. */
import { createHash } from "node:crypto";
export interface ServiceShot { shotId: string; durationSec: number; prompt: string; fields: Record<string, unknown>; promptSha256: string }
export interface ServiceShotList { projectId: string; sourceStageRunId: string; sourceAttempt: number; promptsSha256: string; sourceRevision?: string; shots: ServiceShot[] }
export interface QualifiedShot {
  qualificationId: string; qualificationToken: string; scriptId: string; scriptVersion: number; modelId: string;
  params: Record<string, unknown>; mode: "auto"; requestHash: string; payloadHash: string; promptSha256: string;
  promptContractSha256?: string | null; expiresAt: string;
}
export interface ProductionShotResult {
  shotId: string; seconds: number; approvalId?: string; status: "ready" | "awaiting_approval" | "submitted" | "rendering" | "done" | "failed" | "unknown" | "unverified";
  sourceStageRunId: string; sourceAttempt: number; promptSha256: string;
  scriptId?: string; scriptVersion?: number; qualificationId?: string; requestHash?: string; payloadHash?: string;
  jobId?: string; taskId?: string; assetId?: string | null; localPath?: string | null; resultUrl?: string | null;
  estimatedCny?: number; actualCny?: number | null; mock?: boolean; error?: string;
}
export interface ProductionProjectResult {
  mode: "service-production"; projectId: string; modelId: string; sourceStageRunId: string; sourceAttempt: number;
  estimatedCny: number; status: "running" | "done" | "failed" | "unverified"; shots: ProductionShotResult[];
}
export class ProductionClientError extends Error {
  constructor(readonly code: string, message: string) { super(`${code}: ${message}`); this.name = "ProductionClientError"; }
}
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const obj = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (obj(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
export class ProductionClient {
  private readonly url: string;
  private readonly secrets: Set<string>;
  constructor(private readonly options: { api: string; token: string; fetchImpl?: typeof fetch; timeoutMs?: number }) {
    const api = new URL(options.api);
    if (api.username || api.password || api.search || api.hash || (api.protocol !== "https:" && !(api.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(api.hostname)))) {
      throw new ProductionClientError("API_ENDPOINT_INVALID", "Use HTTPS or a local loopback service without URL credentials");
    }
    if (!options.token.trim() || /[\r\n]/.test(options.token)) throw new ProductionClientError("AUTH_REQUIRED", "Set WORKLOOM_TOKEN for the authorized workspace");
    if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) throw new ProductionClientError("TIMEOUT_INVALID", "Request timeout must be positive");
    this.url = api.toString().replace(/\/$/, ""); this.secrets = new Set([options.token]);
  }
  safeError(error: unknown): string {
    let message = error instanceof Error ? error.message : String(error);
    for (const secret of this.secrets) message = message.split(secret).join("[redacted]");
    return message.replace(/https?:\/\/[^\s"<>]+/giu, "[redacted-url]").slice(0, 1200);
  }
  async request<T>(route: string, input: unknown, method: "GET" | "POST" = "POST"): Promise<T> {
    if (!(route === "video.production.g8Status" && method === "GET") && !/^video\.(production|render|gen)\.[A-Za-z]+$/.test(route)) throw new ProductionClientError("ROUTE_INVALID", "Only production service routes are permitted");
    const suffix = method === "GET" ? `?input=${encodeURIComponent(JSON.stringify(input))}` : "";
    let response: Response, bytes: string;
    try {
      response = await (this.options.fetchImpl ?? fetch)(`${this.url}/trpc/${route}${suffix}`, { method, redirect: "error",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.options.token}` },
        ...(method === "POST" ? { body: JSON.stringify(input) } : {}), signal: AbortSignal.timeout(this.options.timeoutMs ?? 180_000) });
      bytes = await response.text();
    } catch (error) { throw new ProductionClientError("SERVICE_OUTCOME_UNKNOWN", this.safeError(error)); }
    if ([408, 429, 502, 503, 504].includes(response.status)) {
      throw new ProductionClientError("SERVICE_TEMPORARY", `HTTP ${response.status}`);
    }
    if (bytes.length > 8_000_000) throw new ProductionClientError("SERVICE_RESPONSE_INVALID", "Response exceeds the complete parsing budget");
    let envelope: unknown;
    try { envelope = JSON.parse(bytes); } catch { throw new ProductionClientError("SERVICE_RESPONSE_INVALID", `HTTP ${response.status}: invalid JSON response`); }
    if (!response.ok || !obj(envelope) || envelope.error) {
      const detail = obj(envelope) && obj(envelope.error) && typeof envelope.error.message === "string" ? envelope.error.message : `HTTP ${response.status}`;
      throw new ProductionClientError("SERVICE_REJECTED", this.safeError(detail));
    }
    if (!obj(envelope.result) || !("data" in envelope.result)) throw new ProductionClientError("SERVICE_RESPONSE_INVALID", "Missing tRPC result.data");
    return envelope.result.data as T;
  }
  async shots(projectId: string): Promise<ServiceShotList> {
    const value = await this.request<ServiceShotList>("video.production.shots", { projectId }, "GET");
    if (!obj(value) || value.projectId !== projectId || typeof value.sourceStageRunId !== "string" || !value.sourceStageRunId
      || !Number.isInteger(value.sourceAttempt) || value.sourceAttempt <= 0 || !hash(value.promptsSha256)
      || (value.sourceRevision !== undefined && !hash(value.sourceRevision)) || !Array.isArray(value.shots) || !value.shots.length) {
      throw new ProductionClientError("SOURCE_INVALID", "Service archive identity or shot registry is invalid");
    }
    const seen = new Set<string>();
    for (const shot of value.shots) {
      if (!obj(shot) || typeof shot.shotId !== "string" || !shot.shotId || seen.has(shot.shotId) || !Number.isInteger(shot.durationSec) || shot.durationSec <= 0
        || typeof shot.prompt !== "string" || !shot.prompt.trim() || !obj(shot.fields) || sha(shot.prompt) !== shot.promptSha256) throw new ProductionClientError("SOURCE_INVALID", "Shot identity, planned duration or original bytes are invalid");
      seen.add(shot.shotId);
    }
    return value;
  }
  async qualify(projectId: string, shot: ServiceShot, modelId: string, params: Record<string, unknown>): Promise<QualifiedShot> {
    const finalParams = { ...params, durationSec: shot.durationSec };
    const q = await this.request<QualifiedShot>("video.production.qualifyShot", { projectId, shotId: shot.shotId, modelId, params: finalParams, mode: "auto" });
    if (typeof q?.qualificationToken === "string" && q.qualificationToken) this.secrets.add(q.qualificationToken);
    if (!q || typeof q.qualificationToken !== "string" || !q.qualificationToken || typeof q.qualificationId !== "string" || !q.qualificationId
      || typeof q.scriptId !== "string" || !q.scriptId || !Number.isInteger(q.scriptVersion) || q.scriptVersion <= 0
      || q.modelId !== modelId || q.mode !== "auto" || q.promptSha256 !== shot.promptSha256 || !hash(q.requestHash) || !hash(q.payloadHash)
      || !obj(q.params) || Object.entries(finalParams).some(([key, value]) => stable(q.params[key]) !== stable(value))
      || !Number.isFinite(Date.parse(q.expiresAt))) {
      throw new ProductionClientError("QUALIFICATION_MISMATCH", "The service qualified different source bytes or generation parameters");
    }
    return q;
  }
}

/** Only the server can reconstruct the signed qualification. Never transmit an archived token. */
async function resumeApproval(client: ProductionClient, previous: ProductionProjectResult, source: ServiceShotList,
  modelId: string, row: ProductionShotResult, params: Record<string, unknown>) {
  const saved = Array.isArray(previous?.shots) ? previous.shots.filter(s => s?.shotId === row.shotId) : [];
  const prior = saved[0];
  const invalid = () => new ProductionClientError("G8_RESUME_INVALID", "Check the current approval, source, quote and original pending receipt");
  if (previous?.mode !== "service-production" || previous.projectId !== source.projectId || previous.modelId !== modelId
    || previous.sourceStageRunId !== source.sourceStageRunId || previous.sourceAttempt !== source.sourceAttempt
    || !prior || saved.length !== 1 || prior.status !== "awaiting_approval" || prior.taskId || prior.jobId
    || prior.sourceStageRunId !== row.sourceStageRunId || prior.sourceAttempt !== row.sourceAttempt
    || prior.promptSha256 !== row.promptSha256 || prior.seconds !== row.seconds || prior.estimatedCny !== row.estimatedCny
    || typeof prior.approvalId !== "string" || !/^apr-[a-f0-9]{20}$/.test(prior.approvalId)
    || typeof prior.scriptId !== "string" || !prior.scriptId || !Number.isSafeInteger(prior.scriptVersion) || !(prior.scriptVersion! > 0)
    || typeof prior.qualificationId !== "string" || !prior.qualificationId || !hash(prior.requestHash) || !hash(prior.payloadHash)) throw invalid();
  const status = await client.request<unknown>("video.production.g8Status", {projectId:source.projectId,shotId:row.shotId}, "GET");
  if (!obj(status) || !obj(status.ticket) || !obj(status.contract)) throw invalid();
  const {contract, ticket} = status;
  if (ticket.status !== "approved" || ticket.approvalId !== prior.approvalId || ticket.modelId !== modelId
    || contract.modelId !== modelId || ticket.shotId !== row.shotId || ticket.requestHash !== prior.requestHash
    || ticket.qualificationId !== prior.qualificationId || ticket.payloadHash !== prior.payloadHash
    || ticket.scriptId !== prior.scriptId || ticket.scriptVersion !== prior.scriptVersion
    || ticket.allowOverage !== false || ticket.jobId !== null || ticket.durationSec !== row.seconds || ticket.estimatedCny !== row.estimatedCny
    || typeof ticket.expiresAt !== "string" || !(Date.parse(ticket.expiresAt) > Date.now())
    || Object.entries(params).some(([k,v]) => !["aspectRatio","resolution","generateAudio"].includes(k) || v !== contract[k])) throw invalid();
  Object.assign(row, {scriptId:prior.scriptId,scriptVersion:prior.scriptVersion,requestHash:prior.requestHash,
    payloadHash:prior.payloadHash,approvalId:prior.approvalId,qualificationId:prior.qualificationId});
  return {g8ApprovalId:prior.approvalId, scriptId:prior.scriptId, modelId, mode:"auto", durationSec:row.seconds};
}

/** No automatic re-submit after timeout, rejection or malformed response; resume through the same service archive. */
export async function renderServiceProject(input: {
  client: ProductionClient; projectId: string; modelId: string; only?: string[]; params?: Record<string, unknown>;
  maxEstimatedCny?: number; pollRounds?: number; pollIntervalMs?: number;
  /** A bare ID cannot prove the approved script revision. Use the credential-free pending receipt. */
  resumeG8?: ProductionProjectResult;
  g8ApprovalId?: string;
  onProgress?: (result: ProductionProjectResult) => void | Promise<void>; wait?: (ms: number) => Promise<void>;
}): Promise<ProductionProjectResult> {
  if (!input.projectId.trim() || !input.modelId.trim()) throw new ProductionClientError("REQUEST_INVALID", "Project and model are required");
  const rounds = input.pollRounds ?? 80, interval = input.pollIntervalMs ?? 15_000;
  if (!Number.isInteger(rounds) || rounds < 0 || rounds > 240 || !Number.isFinite(interval) || interval < 0 || interval > 60_000
    || (input.maxEstimatedCny !== undefined && (!Number.isFinite(input.maxEstimatedCny) || input.maxEstimatedCny < 0))) throw new ProductionClientError("LIMIT_INVALID", "Polling and budget limits are invalid");
  if (input.params?.durationSec !== undefined) throw new ProductionClientError("DURATION_SOURCE_REQUIRED", "Duration is loaded from the service archive");
  if (input.g8ApprovalId !== undefined || (input.resumeG8 !== undefined && (!obj(input.resumeG8)
    || input.only?.length !== 1 || input.maxEstimatedCny === undefined))) {
    throw new ProductionClientError("G8_RESUME_SCOPE_INVALID", "Resume exactly one shot with its pending receipt and an explicit budget");
  }
  const source = await input.client.shots(input.projectId);
  const only = input.only ?? [];
  if (new Set(only).size !== only.length || only.some(id => !source.shots.some(shot => shot.shotId === id))) throw new ProductionClientError("SHOT_SCOPE_INVALID", "Selected shots are missing or repeated");
  const shots = only.length ? source.shots.filter(shot => only.includes(shot.shotId)) : source.shots;
  if (shots.length > 100) throw new ProductionClientError("SHOT_SCOPE_TOO_LARGE", "Run at most 100 registered shots per batch with --only");
  const result: ProductionProjectResult = { mode: "service-production", projectId: input.projectId, modelId: input.modelId,
    sourceStageRunId: source.sourceStageRunId, sourceAttempt: source.sourceAttempt, estimatedCny: 0, status: "running",
    shots: shots.map(shot => ({ shotId: shot.shotId, seconds: shot.durationSec, status: "ready", sourceStageRunId: source.sourceStageRunId,
      sourceAttempt: source.sourceAttempt, promptSha256: shot.promptSha256 })) };
  const persist = async (): Promise<void> => { await input.onProgress?.(structuredClone(result)); };
  // Quote every selected shot before the first review or generation side effect.
  let totalFen = 0;
  for (const row of result.shots) {
    const quote = await input.client.request<{ allowed: boolean; estimate: { cny: number }; reason?: string }>("video.gen.estimate", { modelId: input.modelId, seconds: row.seconds }, "GET");
    if (quote?.allowed !== true || !Number.isFinite(quote.estimate?.cny) || quote.estimate.cny < 0) throw new ProductionClientError("BUDGET_UNVERIFIED", quote?.reason || "Service estimate is absent or blocked");
    // Service quotes are denominated in fen. Never round a fractional quote down into budget.
    const fen = Math.round(quote.estimate.cny * 100);
    if (fen / 100 !== quote.estimate.cny || !Number.isSafeInteger(totalFen + fen)) {
      throw new ProductionClientError("BUDGET_UNVERIFIED", "Quote must be an exact number of fen");
    }
    totalFen += fen;
    row.estimatedCny = quote.estimate.cny; result.estimatedCny = totalFen / 100;
  }
  if (input.maxEstimatedCny !== undefined && result.estimatedCny > input.maxEstimatedCny) throw new ProductionClientError("BUDGET_EXCEEDED", `Estimate ${result.estimatedCny} exceeds ${input.maxEstimatedCny}`);
  // Check the whole selection before replacing a previous summary or requesting a new review.
  // The issuing service repeats this check under the exclusive project lease.
  if (input.modelId === "happywan" && !input.resumeG8) {
    for (const { shotId } of shots) {
      const status = await input.client.request<unknown>("video.production.g8Status", { projectId: input.projectId, shotId }, "GET");
      if (!obj(status) || !obj(status.contract) || status.contract.modelId !== input.modelId) {
        throw new ProductionClientError("G8_APPROVAL_UNAVAILABLE", "HappyWan requires an enforced service contract for this shot");
      }
      const ticket = status.ticket;
      if (ticket !== null && (!obj(ticket) || ticket.shotId !== shotId
        || typeof ticket.status !== "string" || !["stale", "expired", "rejected"].includes(ticket.status))) {
        throw new ProductionClientError("G8_CONTINUATION_REQUIRED", "Check the existing approval or job for " + shotId + " before requesting another review");
      }
    }
  }
  await persist();
  for (const [index, shot] of shots.entries()) {
    const row = result.shots[index]!; let submitting = false;
    try {
      let submission: Record<string, unknown>;
      if (input.resumeG8) {
        submission = await resumeApproval(input.client, input.resumeG8, source, input.modelId, row, input.params ?? {});
      } else {
        const q = await input.client.qualify(input.projectId, shot, input.modelId, input.params ?? {});
        Object.assign(row, { scriptId: q.scriptId, scriptVersion: q.scriptVersion, qualificationId: q.qualificationId, requestHash: q.requestHash, payloadHash: q.payloadHash });
        submission = { qualificationToken: q.qualificationToken };
      }
      // No fallback after a failed revision check. Older servers don't
      // advertise sourceRevision and retain the complete byte comparison.
      const current = source.sourceRevision === undefined ? await input.client.shots(input.projectId)
        : await input.client.request<unknown>("video.production.sourceRevision", { projectId: input.projectId }, "GET");
      if (!obj(current) || current.projectId !== source.projectId || current.sourceStageRunId !== source.sourceStageRunId
        || current.sourceAttempt !== source.sourceAttempt || current.promptsSha256 !== source.promptsSha256
        || (source.sourceRevision === undefined ? stable(current.shots) !== stable(source.shots)
          : !hash(source.sourceRevision) || source.sourceRevision !== current.sourceRevision)) {
        throw new ProductionClientError("SOURCE_CHANGED", "Service preproduction changed after the batch was quoted; no new generation was submitted");
      }
      await persist(); submitting = true;
      const reply = await input.client.request<{ jobId: string; taskId: string; mock: boolean; durationSec: number }>(
        "video.render.submit",
        submission,
      );
      if (!reply || typeof reply.jobId !== "string" || !reply.jobId || typeof reply.taskId !== "string" || !reply.taskId
        || typeof reply.mock !== "boolean" || reply.durationSec !== shot.durationSec) throw new ProductionClientError("SUBMISSION_RECEIPT_INVALID", "Submission receipt is incomplete or duration changed");
      Object.assign(row, { jobId: reply.jobId, taskId: reply.taskId, mock: reply.mock, status: reply.mock ? "unverified" : "submitted" });
      if (reply.mock) { row.error = "MOCK_RESULT: no real generation was accepted"; result.status = "unverified"; await persist(); break; }
      await persist();
    } catch (error) {
      const pending = submitting && !input.resumeG8 && error instanceof ProductionClientError && error.code === "SERVICE_REJECTED"
        ? /^SERVICE_REJECTED: G8_HUMAN_APPROVAL_REQUIRED:(apr-[a-f0-9]{20})$/.exec(error.message) : null;
      if (pending) {
        row.status = "awaiting_approval";
        row.approvalId = pending[1]!;
      } else {
        row.status = submitting ? "unknown" : "unverified";
        row.error = input.client.safeError(error);
      }
      result.status = "unverified";
      // Stop dispatching, but keep collecting receipts for earlier, accepted shots.
      await persist(); break;
    }
  }
  const wait = input.wait ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  for (let round = 0; round < rounds && result.shots.some(row => ["submitted", "rendering"].includes(row.status)); round++) {
    await wait(interval);
    try {
      await input.client.request("video.render.poll", { limit: 100 });
      const jobs = await input.client.request<Array<Record<string, unknown>>>("video.gen.jobs", { projectId: input.projectId, limit: 100 }, "GET");
      if (!Array.isArray(jobs)) throw new ProductionClientError("JOB_RESPONSE_INVALID", "Service jobs response is not an array");
      for (const row of result.shots) {
        if (!["submitted", "rendering"].includes(row.status)) continue;
        const matches = jobs.filter(job => job.id === row.jobId); if (!matches.length) continue;
        const job = matches[0]!;
        if (matches.length !== 1 || job.project_id !== input.projectId || job.script_id !== row.scriptId || job.script_version !== row.scriptVersion || job.task_id !== row.taskId || job.mock !== false) throw new ProductionClientError("JOB_IDENTITY_MISMATCH", "Job receipt does not match the submitted service revision");
        if (job.status === "done") {
          // The server can commit provider success before a failed local download is repaired.
          if (typeof job.asset_id !== "string" || !job.asset_id || typeof job.local_path !== "string" || !job.local_path.trim()
            || /^(?:[a-z][\w+.-]*:\/\/|\/\/)|[?#\x00-\x1f]/iu.test(job.local_path.trim())) {
            row.error = "MEDIA_UNVERIFIED: generation has no persisted media receipt";
            continue;
          }
          delete row.error;
          row.status = "done"; row.assetId = job.asset_id; row.localPath = job.local_path; row.resultUrl = null;
          row.actualCny = typeof job.actual_cny === "number" && Number.isFinite(job.actual_cny) ? job.actual_cny : null;
        } else if (job.status === "failed") { row.status = "failed"; row.error = "SERVICE_GENERATION_FAILED: inspect the service job receipt before retry"; }
        else if (["submitted", "rendering"].includes(String(job.status))) row.status = job.status as "submitted" | "rendering";
        else throw new ProductionClientError("JOB_STATUS_UNVERIFIED", `Unrecognized service job state ${String(job.status)}`);
      }
      await persist();
    } catch (error) {
      // Only poll and jobs can be repeated here. Never requalify or submit on a transport failure.
      if (error instanceof ProductionClientError && ["SERVICE_OUTCOME_UNKNOWN", "SERVICE_TEMPORARY"].includes(error.code)
        && round + 1 < rounds) continue;
      for (const row of result.shots.filter(row => ["submitted", "rendering"].includes(row.status))) { row.status = "unknown"; row.error = input.client.safeError(error); }
      result.status = "unverified"; await persist(); return result;
    }
  }
  const unresolved = result.shots.filter(row => ["submitted", "rendering"].includes(row.status));
  for (const row of unresolved) { row.status = "unknown"; row.error ??= "POLL_LIMIT: generation may still be running; inspect its existing job, do not re-submit"; }
  result.status = result.shots.every(row => row.status === "done") ? "done" : result.shots.some(row => row.status === "failed") ? "failed" : "unverified";
  await persist(); return result;
}
