import { createHash } from "node:crypto";
import {
  DEEPSEEK_CHAT_PATH, DEEPSEEK_FLASH_MODEL_ID, DEEPSEEK_RESPONSES_PATH, OpenAiCompatibleProvider,
  type EventSink, type ModelProvider,
} from "@workloom/base/model-router";

type Route = { providers: Map<string, ModelProvider>; sink: EventSink };
type BoundRoute = Route & { transport?: { baseUrl: string; apiKey: string; fetchImpl: typeof fetch } };
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * Bind only this worker's own provider to its actual project and run. Never
 * mutate a shared pool, expose the cache key, or send scope headers off-host.
 */
export function narrativeBudgetRoute(route: Route, scope: { tenantId: string; workspaceId: string },
  project: { projectId: string; isMarketing?: boolean }, runId: string, writing: () => boolean, env = process.env): BoundRoute {
  const pin = env.WORKLOOM_NARRATIVE_RESUME_SCOPE;
  if (pin === undefined) return route;

  const parts = [scope.tenantId, scope.workspaceId, project.projectId];
  const baseUrl = env.LLM_BASE_URL;
  const apiKey = env.LLM_API_KEY;
  if (project.isMarketing || !/^RUN-[a-f0-9]{8}$/.test(runId) || !parts.every(x => typeof x === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(x))
    || parts.join("/") !== pin || !baseUrl || !/^http:\/\/127\.0\.0\.1:[1-9]\d{3,4}$/.test(baseUrl)
    || Number(new URL(baseUrl).port) < 1024 || !apiKey || !/^[A-Za-z0-9_-]{32,256}$/.test(apiKey)
    || env.WORKLOOM_BUDGET_NARRATIVE_KEY !== undefined || route.providers.size !== 1
    || !(route.providers.get(DEEPSEEK_FLASH_MODEL_ID) instanceof OpenAiCompatibleProvider)) {
    throw new Error("NARRATIVE_BUDGET_ROUTE_INVALID");
  }

  const scopeHash = sha(pin);
  const run = sha(runId).slice(0, 32);
  const reused = new Map<string, string>();
  const fetchImpl: typeof fetch = async (url, init) => {
    if (String(url) === baseUrl + "/models" && (!init?.method || init.method === "GET")) return fetch(url, { ...init, redirect: "error" });
    if (![baseUrl + DEEPSEEK_CHAT_PATH, baseUrl + DEEPSEEK_RESPONSES_PATH].includes(String(url))
      || init?.method !== "POST" || typeof init.body !== "string" || init.redirect !== "error") {
      throw new Error("NARRATIVE_BUDGET_ENDPOINT_INVALID");
    }
    const headers = new Headers(init.headers);
    const eligible = writing();
    if (eligible) {
      headers.set("x-workloom-narrative-scope", scopeHash);
      headers.set("x-workloom-narrative-run", run);
    }
    const response = await fetch(url, { ...init, headers });
    const requestHash = response.headers.get("x-workloom-narrative-reused");
    if (requestHash !== null) {
      const responseHash = response.headers.get("x-workloom-response-sha256");
      if (!eligible || !writing() || response.status !== 200 || response.redirected
        || requestHash !== sha(init.body) || !responseHash || !/^[a-f0-9]{64}$/.test(responseHash)
        || responseHash !== sha(await response.clone().text()) || reused.has(requestHash)) {
        throw new Error("NARRATIVE_BUDGET_RECEIPT_INVALID");
      }
      reused.set(requestHash, responseHash);
    }
    return response;
  };

  const providers = new Map([[DEEPSEEK_FLASH_MODEL_ID,
    new OpenAiCompatibleProvider(DEEPSEEK_FLASH_MODEL_ID, { baseUrl, apiKey, fetchImpl })]]);
  const original = route.sink;
  const sink: EventSink = {
    async recordModelTrace(trace) {
      const hash = trace.requestHash;
      if (!hash || !reused.has(hash)) return original.recordModelTrace(trace);
      if (trace.responseHash !== reused.get(hash) || trace.scene !== "preproduction") {
        throw new Error("NARRATIVE_BUDGET_TRACE_MISMATCH");
      }
      reused.delete(hash);
      return original.recordModelTrace({ ...trace, reused: true, credits: 0 });
    },
    recordCircuitBreak: event => original.recordCircuitBreak(event),
    recordDegradation: event => original.recordDegradation(event),
    ...(original.recordFeedback ? { recordFeedback: original.recordFeedback.bind(original) } : {}),
  };
  return { providers, sink, transport: { baseUrl, apiKey, fetchImpl } };
}
