import { lstatSync } from "node:fs";
import { weekendUsage } from "./provider-budget-weekend.js";
import type { UnallocatedOptions } from "./provider-budget-unallocated.js";
import { openNarrativeCache, type NarrativeOptions } from "./provider-budget-narrative.js";
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { BudgetJournal, type CorrectionOptions, type IncreaseOptions, type RenewalOptions, type Reservation } from "./provider-budget-journal.js";
import {
  ARK_IMAGE_PATH, ARK_VIDEO_PATH, BudgetError, check, compileClaim, DEEPSEEK_CHAT_PATH, DEEPSEEK_MODEL, DEEPSEEK_RESPONSES_PATH, digest,
  exceededClaim, normalizeApprovedMicroCny, normalizeBudgetProfile, normalizeBudgetScope, record, responsesSettlement, safeHash, safeTaskId, SEEDANCE_MODEL, SEEDREAM_MODEL, settlementFor,
  type JsonObject, type Settlement,
} from "./provider-budget-policy.js";

const ARK_ORIGIN = "https://ark.cn-beijing.volces.com";
const DEEPSEEK_ORIGIN = "https://api.deepseek.com";
const MAX_LLM_BODY_BYTES = 48 * 1024 * 1024;
const MAX_ARK_BODY_BYTES = 64 * 1024 * 1024;
const MAX_UPSTREAM_BODY_BYTES = 32 * 1024 * 1024;
const SYNCHRONOUS_TIMEOUT_MS = 5 * 60_000;
const VIDEO_ACK_TIMEOUT_MS = 2 * 60_000;
const READBACK_TIMEOUT_MS = 45_000;
const TEXT_POST_PATHS = new Set([DEEPSEEK_CHAT_PATH, DEEPSEEK_RESPONSES_PATH]);
const POST_PATHS = new Set([...TEXT_POST_PATHS, ARK_IMAGE_PATH, ARK_VIDEO_PATH]);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface GatewayOptions {
  port: number;
  task: string;
  journalPath: string;
  /** Explicit operator decision, accepted only while reopening the original journal. */
  retainUnknownCostPath?: string;
  increase?: IncreaseOptions;
  allocation?: IncreaseOptions;
  rebalance?: IncreaseOptions;
  finalWindow?: IncreaseOptions;
  renewal?: RenewalOptions;
  correction?: CorrectionOptions;
  unallocated?: UnallocatedOptions;
  flashWeekendCst?: string;
  serializeText?: boolean;
  narrative?: NarrativeOptions;
  clientToken: string;
  deepSeekApiKey: string;
  arkApiKey?: string;
  approvedMicroCny?: unknown;
  scope?: unknown;
  profile?: unknown;
  now?: () => number;
  /** Tests can inject a provider transport. The CLI never exposes it. */
  fetchImpl?: typeof fetch;
  /** Exercise the live balance protocol also with a fixture transport. */
  balancePreflight?: true;
}

interface Upstream {
  status: number;
  body: Buffer;
  value: JsonObject;
  receiptHeaders: Record<string, string>;
}

function decode(body: Buffer, canonical: boolean): JsonObject {
  try {
    const text = utf8.decode(body);
    const value: unknown = JSON.parse(text);
    // The native serializers produce compact JSON.stringify bytes. Exact
    // re-encoding also rejects duplicate keys without changing forwarded bytes.
    if (record(value) && (!canonical || JSON.stringify(value) === text)) return value;
  } catch { /* Map parse and UTF-8 errors to the same safe protocol code. */ }
  throw new BudgetError(canonical ? "BUDGET_NONCANONICAL_JSON" : "BUDGET_UPSTREAM_RESPONSE_UNVERIFIED", canonical ? 400 : 502);
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const bytes = Buffer.from(JSON.stringify(value));
  if (response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": bytes.length,
    "cache-control": "no-store", connection: "close" });
  response.end(bytes);
}

function sendUpstream(response: ServerResponse, upstream: Upstream): void {
  if (response.destroyed) return;
  response.writeHead(upstream.status, { "content-type": "application/json; charset=utf-8", "content-length": upstream.body.length,
    "cache-control": "no-store", connection: "close", ...upstream.receiptHeaders });
  response.end(upstream.body);
}

async function incomingBody(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  check(request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() === "application/json"
    && !request.headers["content-encoding"] && !request.headers["transfer-encoding"], "BUDGET_BODY_PROTOCOL_INVALID", 415);
  const rawLength = request.headers["content-length"];
  const length = Number(rawLength);
  check(rawLength && /^[1-9]\d{0,8}$/.test(rawLength) && length <= maxBytes, "BUDGET_BODY_SIZE_INVALID", 413);
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const value of request) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    bytes += chunk.length;
    check(bytes <= length, "BUDGET_BODY_SIZE_INVALID", 413);
    chunks.push(chunk);
  }
  check(bytes === length && request.complete, "BUDGET_BODY_INCOMPLETE");
  return Buffer.concat(chunks, bytes);
}

async function upstreamBody(response: Response): Promise<Buffer> {
  const length = Number(response.headers.get("content-length") ?? 0);
  check(!(length > MAX_UPSTREAM_BODY_BYTES) && response.body, "BUDGET_UPSTREAM_RESPONSE_UNVERIFIED", 502);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      check(bytes <= MAX_UPSTREAM_BODY_BYTES, "BUDGET_UPSTREAM_RESPONSE_UNVERIFIED", 502);
      chunks.push(next.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, bytes);
}

async function safeUpstreamErrorCode(response: Response): Promise<string | null> {
  const length = Number(response.headers.get("content-length") ?? 0);
  if (!response.body || length > 64 * 1024) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(await response.text());
  } catch {
    return null;
  }
  const record = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const error = record.error && typeof record.error === "object" && !Array.isArray(record.error)
    ? record.error as Record<string, unknown>
    : record;
  const candidate = error.code;
  return typeof candidate === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(candidate)
    ? candidate
    : null;
}

function ensureLocalToken(input: string | undefined, expected: Buffer): void {
  const actual = Buffer.from(input ?? "");
  check(actual.length === expected.length && timingSafeEqual(actual, expected), "BUDGET_UNAUTHORIZED", 401);
}

function safeCredential(value: string): boolean {
  return value.length > 0 && value.length <= 4096 && /^[\x21-\x7e]+$/.test(value);
}

const directProviderFetch: typeof fetch = (url, init) => new Promise((resolve, reject) => {
  // A new direct TLS connection per request. There is no redirect follower,
  // reused connection, environment HTTP proxy, or retry middleware here.
  const headers = new Headers(init?.headers);
  headers.set("accept-encoding", "identity");
  const body = init?.body as Buffer | undefined;
  if (body) headers.set("content-length", String(body.length));
  const outgoing = httpsRequest(new URL(String(url)), {
    method: init?.method, headers: Object.fromEntries(headers.entries()), signal: init?.signal ?? undefined,
    agent: false, rejectUnauthorized: true,
  }, (message) => {
    try {
      const status = message.statusCode ?? 502;
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(message.headers)) {
        if (typeof value === "string") responseHeaders.set(name, value);
      }
      const empty = [204, 205, 304].includes(status);
      if (empty) message.resume();
      resolve(new Response(empty ? null : Readable.toWeb(message) as ReadableStream<Uint8Array>, { status, headers: responseHeaders }));
    } catch (error) {
      message.destroy();
      reject(error);
    }
  });
  outgoing.once("error", reject);
  outgoing.end(body);
});

// Keep only validated requests in memory. A queued request has no reservation
// and can be removed without changing the append-only journal.
class SerialTextQueue {
  private readonly waiting = new Map<string, { run: () => void; cancel: (error: BudgetError) => void }>();
  private readonly maxWaiting = 4;
  private readonly maxWaitMs = 90_000;
  private queuedBytes = 0;
  private active?: Promise<void>;
  private stopped = false;

  constructor(private readonly now: () => number) {}

  status() {
    return { active: !!this.active, waiting: this.waiting.size, maxWaiting: this.maxWaiting, maxWaitMs: this.maxWaitMs };
  }

  submit(hash: string, length: number, response: ServerResponse, dispatch: () => Promise<void>): Promise<void> {
    check(!this.stopped, "BUDGET_GATEWAY_STOPPING", 503);
    check(!this.waiting.has(hash), "BUDGET_DUPLICATE_REQUEST", 409);
    check(this.waiting.size < this.maxWaiting && length <= MAX_LLM_BODY_BYTES - this.queuedBytes,
      "BUDGET_TEXT_QUEUE_FULL", 429);
    const start = this.now();
    const monotonic = performance.now();
    return new Promise<void>((resolve, reject) => {
      const remove = () => {
        this.waiting.delete(hash);
        this.queuedBytes -= length;
        clearTimeout(timer);
        response.off("close", disconnected);
      };
      const cancel = (error: BudgetError) => {
        remove();
        reject(error);
      };
      const disconnected = () => cancel(new BudgetError("BUDGET_TEXT_DISCONNECTED", 408));
      const expired = () => cancel(new BudgetError("BUDGET_TEXT_QUEUE_TIMEOUT", 408));
      const timer = setTimeout(expired, this.maxWaitMs);
      const run = () => {
        if (response.destroyed || response.writableEnded || !response.socket?.writable || response.socket.readableEnded) {
          disconnected();
        } else {
          const elapsed = this.now() - start;
          if (elapsed >= 0 && elapsed < this.maxWaitMs && performance.now() - monotonic < this.maxWaitMs) {
            remove();
            this.active = dispatch().then(resolve, reject).finally(() => {
              this.active = undefined;
              // Allow socket close events to remove abandoned requests first.
              setImmediate(() => this.next());
            });
            return;
          }
          expired();
        }
        this.next();
      };
      this.waiting.set(hash, { run, cancel });
      this.queuedBytes += length;
      response.once("close", disconnected);
      this.next();
    });
  }

  private next() {
    if (!this.active && !this.stopped) this.waiting.values().next().value?.run();
  }

  stop() {
    this.stopped = true;
    for (const ticket of this.waiting.values()) ticket.cancel(new BudgetError("BUDGET_GATEWAY_STOPPING", 503));
    return this.active;
  }
}

export async function startProviderBudgetGateway(options: GatewayOptions) {
  check(Number.isInteger(options.port) && options.port >= 0 && options.port <= 65535 && safeTaskId(options.task),
    "BUDGET_GATEWAY_OPTIONS_INVALID", 503);
  const { deepSeekApiKey, arkApiKey } = options;
  const textOnly = arkApiKey === undefined || arkApiKey === "";
  check(/^[A-Za-z0-9_-]{32,256}$/.test(options.clientToken) && safeCredential(deepSeekApiKey)
    && (textOnly || (safeCredential(arkApiKey) && deepSeekApiKey !== arkApiKey))
    && options.clientToken !== deepSeekApiKey && options.clientToken !== arkApiKey, "BUDGET_GATEWAY_CREDENTIALS_INVALID", 503);
  const localAuthorization = Buffer.from(`Bearer ${options.clientToken}`);
  const approvedMicroCny = normalizeApprovedMicroCny(options.approvedMicroCny);
  const scope = normalizeBudgetScope(options.scope, textOnly);
  const profile = normalizeBudgetProfile(options.profile);
  if (profile !== "case") {
    check(scope.video.seconds !== null && scope.video.ratio !== null && scope.video.resolution !== null,
      "BUDGET_WORKFLOW_SCOPE_REQUIRED", 503);
  }
  const now = options.now ?? Date.now;
  check(options.serializeText === undefined || options.serializeText === false ||
    (options.serializeText === true && textOnly && approvedMicroCny !== null), "BUDGET_TEXT_QUEUE_INVALID", 503);
  const serial = options.serializeText ? new SerialTextQueue(now) : undefined;
  const narrative = options.narrative;
  if (options.unallocated !== undefined) {
    check(options.unallocated && narrative && serial && !options.retainUnknownCostPath && !options.increase
      && !options.allocation && !options.rebalance && !options.finalWindow && !options.renewal && !options.correction,
    "BUDGET_UNALLOCATED_INVALID", 503);
  }
  if (narrative !== undefined) {
    check(narrative && typeof narrative.scope === "string" && narrative.scope.split("/").length === 3
      && narrative.scope.split("/").every(safeTaskId) && safeHash(narrative.key)
      && narrative.key !== deepSeekApiKey && narrative.key !== options.clientToken
      && serial && profile === "workflow-v2"
      && !options.retainUnknownCostPath && !options.increase && !options.allocation && !options.rebalance
      && !options.finalWindow && !options.renewal && !options.correction, "BUDGET_NARRATIVE_OPTIONS_INVALID", 503);
    check(!lstatSync(options.journalPath + ".narrative", { throwIfNoEntry: false })
      || lstatSync(options.journalPath, { throwIfNoEntry: false })?.isFile(), "BUDGET_NARRATIVE_CACHE_INVALID", 503);
  }
  let cache: ReturnType<typeof openNarrativeCache> | undefined;
  const fetcher = options.fetchImpl ?? directProviderFetch;
  const checkBalance = !options.fetchImpl || options.balancePreflight === true;
  const inFlightPolls = new Map<string, Promise<Upstream>>();
  let journal: BudgetJournal | undefined;

  async function forward(method: "GET" | "POST", path: string, timeoutMs: number, payload?: Buffer): Promise<Upstream> {
    check(timeoutMs > 0, "BUDGET_DEADLINE_EXCEEDED", 423);
    const deepSeek = TEXT_POST_PATHS.has(path) || path === "/models" || path === "/user/balance";
    check(deepSeek || !textOnly, "BUDGET_MEDIA_DISABLED", 403);
    const response = await fetcher(`${deepSeek ? DEEPSEEK_ORIGIN : ARK_ORIGIN}${path}`, {
      method,
      headers: { authorization: `Bearer ${deepSeek ? deepSeekApiKey : arkApiKey}`,
        accept: "application/json", ...(payload ? { "content-type": "application/json" } : {}) },
      body: payload ? Buffer.from(payload) : undefined,
      signal: AbortSignal.timeout(Math.ceil(timeoutMs)),
      redirect: "error",
    });
    const encoding = response.headers.get("content-encoding") ?? "identity";
    if (!response.ok || encoding !== "identity"
      || response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
      const providerErrorCode = response.ok ? null : await safeUpstreamErrorCode(response);
      if (response.ok) await response.body?.cancel().catch(() => undefined);
      // The upstream error body may contain signed URLs or provider details.
      // Log only non-secret protocol facts so an unknown outcome can be triaged.
      console.error(JSON.stringify({
        code: "BUDGET_UPSTREAM_HTTP_UNVERIFIED",
        status: response.status,
        contentEncoding: encoding,
        contentType: response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? null,
        providerErrorCode,
      }));
      if (deepSeek && response.status === 402) throw new BudgetError("BUDGET_TEXT_INSUFFICIENT_BALANCE", 402);
      if (providerErrorCode === "AccountOverdueError" || providerErrorCode === "OperationDenied.ServiceOverdue") {
        throw new BudgetError("BUDGET_ACCOUNT_OVERDUE", 403);
      }
      throw new BudgetError("BUDGET_UPSTREAM_HTTP_UNVERIFIED", 502);
    }
    const body = await upstreamBody(response);
    const receiptHeaders: Record<string, string> = {};
    for (const name of ["x-request-id", "x-tt-logid"]) {
      const value = response.headers.get(name);
      if (value && /^[A-Za-z0-9._:-]{1,256}$/.test(value)) receiptHeaders[name] = value;
    }
    return { status: response.status, body, value: decode(body, false), receiptHeaders };
  }

  // Read-only account availability is distinct from the task's worst-case
  // journal reservation. A positive balance is not a promise of settlement.
  async function accountReadiness() {
    try {
      const { value } = await forward("GET", "/user/balance", 10_000);
      const rows = value.balance_infos;
      check(typeof value.is_available === "boolean" && Array.isArray(rows) && rows.length > 0 && rows.length <= 2,
        "BUDGET_TEXT_BALANCE_UNVERIFIED", 503);
      const seen = new Set<string>();
      const balances = rows.map(row => {
        check(record(row) && (row.currency === "CNY" || row.currency === "USD") && !seen.has(row.currency)
          && typeof row.total_balance === "string" && /^-?\d{1,16}(?:\.\d{1,12})?$/u.test(row.total_balance),
          "BUDGET_TEXT_BALANCE_UNVERIFIED", 503);
        seen.add(row.currency);
        return { currency: row.currency, total: row.total_balance };
      });
      const available = value.is_available && balances.some(({ total }) => Number(total) > 0);
      return { available, balances, code: available ? null : "BUDGET_TEXT_INSUFFICIENT_BALANCE" };
    } catch (error) {
      return { available: false, balances: [], code: error instanceof BudgetError && error.httpStatus === 402
        ? "BUDGET_TEXT_INSUFFICIENT_BALANCE" : "BUDGET_TEXT_BALANCE_UNVERIFIED" };
    }
  }

  function freezeOutcome(store: BudgetJournal, hash: string, error: unknown): never {
    const reason = error instanceof BudgetError ? error.code : "BUDGET_UPSTREAM_TRANSPORT_UNKNOWN";
    store.freeze(hash, reason);
    if (error instanceof BudgetError && ["BUDGET_ACCOUNT_OVERDUE", "BUDGET_TEXT_INSUFFICIENT_BALANCE"].includes(error.code)) throw error;
    throw new BudgetError("BUDGET_OUTCOME_UNKNOWN", 502);
  }

  function settle(store: BudgetJournal, entry: Reservation, usage: Settlement): void {
    if (entry.usage) {
      check(JSON.stringify(entry.usage) === JSON.stringify(usage), "BUDGET_UPSTREAM_USAGE_CHANGED", 502);
      return;
    }
    // Persist any observed overrun before releasing the reservation.
    if (exceededClaim(entry.claim, usage)) store.freeze(entry.hash, "BUDGET_UPSTREAM_EXCEEDED_RESERVATION");
    store.settle(entry.hash, usage);
  }

  async function poll(store: BudgetJournal, entry: Reservation, path: string): Promise<Upstream> {
    try {
      const upstream = await forward("GET", path, READBACK_TIMEOUT_MS);
      const usage = settlementFor(entry.claim, upstream.value, entry.taskId);
      if (usage) settle(store, entry, usage);
      else check(!entry.usage, "BUDGET_UPSTREAM_USAGE_CHANGED", 502);
      return upstream;
    } catch (error) {
      return freezeOutcome(store, entry.hash, error);
    }
  }

  async function submit(store: BudgetJournal, request: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
    const bytes = await incomingBody(request, TEXT_POST_PATHS.has(path) ? MAX_LLM_BODY_BYTES : MAX_ARK_BODY_BYTES);
    const wireSha256 = digest(bytes);
    const hash = digest(`${path}\n${wireSha256}`);
    const body = decode(bytes, true);
    const claim = await compileClaim(path, body, scope, (urlHash) => store.image(urlHash), textOnly);
    const scopeTag = request.headers["x-workloom-narrative-scope"];
    const runTag = request.headers["x-workloom-narrative-run"];
    check((scopeTag === undefined && runTag === undefined)
      || (cache && typeof scopeTag === "string" && typeof runTag === "string"), "BUDGET_NARRATIVE_SCOPE_MISMATCH", 403);
    const run = cache?.run(scopeTag, runTag, path, body);
    const existing = store.find(hash);
    const recovery = cache;
    if (recovery && run && existing) {
      // Never queue a second attempt for a request still in flight. An
      // unrelated paid call must settle before reading an older receipt.
      check(serial && existing.usage, "BUDGET_DUPLICATE_REQUEST", 409);
      return serial.submit(hash, bytes.length, response, async () => {
        sendUpstream(response, recovery.replay(existing, run, path));
      });
    }
    if (existing?.taskId) {
      sendJson(response, 200, { id: existing.taskId });
      return;
    }
    check(!existing, "BUDGET_DUPLICATE_REQUEST", 409);

    const dispatch = async () => {
      if (checkBalance && claim.kind === "llm") {
        const state = store.status();
        check(!state.frozen, "BUDGET_FROZEN", 423);
        check(!state.expired, "BUDGET_DEADLINE_EXCEEDED", 423);
        const account = await accountReadiness();
        if (account.code) throw new BudgetError(account.code, account.code === "BUDGET_TEXT_INSUFFICIENT_BALANCE" ? 402 : 503);
        check(!response.destroyed && !response.writableEnded && response.socket?.writable && !response.socket.readableEnded,
          "BUDGET_TEXT_DISCONNECTED", 408);
        check(!store.find(hash), "BUDGET_DUPLICATE_REQUEST", 409);
      }
      // Synchronous validation + append + fsync. No dispatch can enter the
      // event loop between this admission decision and the durable reservation.
      cache?.beforeReserve(hash);
      store.reserve(hash, wireSha256, claim, body);
      try {
        const maxDuration = claim.kind === "video" ? VIDEO_ACK_TIMEOUT_MS : SYNCHRONOUS_TIMEOUT_MS;
        const remaining = store.deadline === null ? maxDuration : Math.min(maxDuration, store.deadline - now());
        const upstream = await forward("POST", path, store.dispatchTimeout(hash, remaining), bytes);
        if (claim.kind === "video") {
          check(safeTaskId(upstream.value.id), "BUDGET_UPSTREAM_TASK_UNVERIFIED", 502);
          store.accept(hash, upstream.value.id);
        } else {
          const usage = path === DEEPSEEK_RESPONSES_PATH ? responsesSettlement(upstream.value, approvedMicroCny !== null)
            : settlementFor(claim, upstream.value, undefined, approvedMicroCny !== null);
          const entry = store.find(hash);
          check(entry && usage, "BUDGET_UPSTREAM_USAGE_UNVERIFIED", 502);
          settle(store, entry, entry.weekendAt === undefined ? usage : weekendUsage(usage, upstream.value.usage));
          cache?.afterSettle(entry, run, path, upstream);
        }
        sendUpstream(response, upstream);
      } catch (error) {
        freezeOutcome(store, hash, error);
      }
    };
    if (serial) return serial.submit(hash, bytes.length, response, dispatch);
    return dispatch();
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    ensureLocalToken(request.headers.authorization, localAuthorization);
    const store = journal;
    check(store, "BUDGET_GATEWAY_STARTING", 503);
    const path = request.url ?? "";
    if (textOnly && (path === ARK_IMAGE_PATH || path === ARK_VIDEO_PATH || path.startsWith(`${ARK_VIDEO_PATH}/`))) {
      throw new BudgetError("BUDGET_MEDIA_DISABLED", 403);
    }
    if (request.method === "GET") {
      if (path === "/budget/preflight") {
        const textAccount = await accountReadiness();
        const state = store.status();
        const { live, frozen, expired, remainingMicroCny, consumed, reserved } = state;
        const requiredMicroCny = store.fullTextHoldMicroCny;
        const shortfallMicroCny = remainingMicroCny == null ? 0 : Math.max(0, requiredMicroCny - remainingMicroCny);
        sendJson(response, 200, { ready: live && shortfallMicroCny === 0 && textAccount.available,
          textAccount, budget: { live, frozen, expired, remainingMicroCny, consumed, reserved,
            fullTextWindow: { requiredMicroCny, shortfallMicroCny } } });
        return;
      }
      if (path === "/budget/status") {
        const status = store.status();
        sendJson(response, 200, { ...status, ...(cache ? { narrative: cache.status() } : {}), ...(serial ? { textQueue: serial.status() } : {}), phaseRelays: {
          llm: { model: DEEPSEEK_MODEL, path: DEEPSEEK_CHAT_PATH, configured: true, admitted: status.usage.llmCalls,
            ...(profile === "workflow-v2" ? { structuredScenePath: DEEPSEEK_RESPONSES_PATH } : {}) },
          image: { model: SEEDREAM_MODEL, path: ARK_IMAGE_PATH, configured: !textOnly, admitted: status.usage.imageCalls },
          video: { model: SEEDANCE_MODEL, path: ARK_VIDEO_PATH, configured: !textOnly, admitted: status.usage.videoCalls },
        } });
        return;
      }
      if (path === "/models") {
        sendUpstream(response, await forward("GET", path, READBACK_TIMEOUT_MS));
        return;
      }
      if (path.startsWith(`${ARK_VIDEO_PATH}/`)) {
        const taskId = path.slice(ARK_VIDEO_PATH.length + 1);
        const entry = safeTaskId(taskId) ? store.task(taskId) : undefined;
        check(entry, "BUDGET_TASK_NOT_OWNED", 404);
        let readback = inFlightPolls.get(taskId);
        if (!readback) {
          readback = poll(store, entry, path).finally(() => inFlightPolls.delete(taskId));
          inFlightPolls.set(taskId, readback);
        }
        sendUpstream(response, await readback);
        return;
      }
    }
    check(request.method === "POST" && POST_PATHS.has(path)
      && (path !== DEEPSEEK_RESPONSES_PATH || profile === "workflow-v2"), "BUDGET_ROUTE_DENIED", 404);
    await submit(store, request, response, path);
  }

  const server = createServer({ headersTimeout: 10_000, requestTimeout: 30_000, maxHeaderSize: 8192 }, (request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (response.destroyed || response.headersSent) return;
      const failure = error instanceof BudgetError ? error : new BudgetError("BUDGET_GATEWAY_FAILED", 503);
      sendJson(response, failure.httpStatus, {
        error: { code: failure.code, message: failure.code, ...(failure.limit ? { limit: failure.limit } : {}) },
      });
    });
  });
  // No upgrade, CONNECT, or Expect admission paths.
  server.on("upgrade", (_request, socket) => socket.destroy());
  server.on("connect", (_request, socket) => socket.destroy());
  server.on("checkContinue", (_request, response) => sendJson(response, 417, { error: { code: "BUDGET_EXPECT_DENIED" } }));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  try {
    journal = BudgetJournal.open(options.journalPath, port, options.task, scope, now, profile, approvedMicroCny, textOnly,
      options.retainUnknownCostPath, options.flashWeekendCst, options.increase, options.allocation, options.rebalance,
      options.finalWindow, options.renewal, options.correction, options.unallocated && narrative
        ? { options: options.unallocated, narrative, fixture: !!options.fetchImpl } : undefined);
    if (narrative) cache = openNarrativeCache(narrative, options.journalPath, journal, !!options.fetchImpl, !!options.unallocated);
  } catch (error) {
    journal?.close();
    server.close();
    throw error;
  }

  let closePromise: Promise<void> | undefined;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close() {
      closePromise ??= new Promise<void>((resolve, reject) => {
        const drained = serial?.stop();
        server.close((error) => {
          // An already dispatched text call may outlive a disconnected client.
          void Promise.resolve(drained).then(() => {
            journal?.close();
            if (error) throw error;
          }).then(resolve, reject);
        });
      });
      return closePromise;
    },
  };
}
