import { randomBytes } from "node:crypto";
import { chmodSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { narrativeBudgetRoute } from "../../apps/server/src/video/narrative-budget-route.js";
import { OpenAiCompatibleProvider } from "../../packages/base/model-router/providers.js";
import { riskResponsesJsonSchema } from "../../packages/base/model-router/risk-responses-schema.js";
import {
  nativeChatJsonObjectRouteCurrent, nativeRiskResponseRouteCurrent, nativeSceneResponseRouteCurrent, WorkloomLLMEngine,
} from "../../packages/video-studio/src/llm-adapter.js";
import { resetCircuit, routeSmart, type ModelTrace } from "../../packages/base/model-router/router.js";
import { startProviderBudgetGateway } from "./lib/provider-budget-gateway.js";
import { DEEPSEEK_MODEL, DEEPSEEK_CHAT_PATH, digest } from "./lib/provider-budget-policy.js";

type Options = Parameters<typeof startProviderBudgetGateway>[0];
type Gateway = Awaited<ReturnType<typeof startProviderBudgetGateway>>;
const roots: string[] = [];
const servers: Gateway[] = [];
const client = randomBytes(32).toString("hex");
const key = randomBytes(32).toString("hex");
const scopePin = "tenant-a/workspace-a/VID-1002";
const narrative = { scope: scopePin, key };
const run = () => randomBytes(16).toString("hex");
const runId = () => "RUN-" + randomBytes(4).toString("hex");
const prompt = "你是电影场景设计师。按原剧本和本次镜头合同，为给定的每一镜设计场景、情绪、动作和可见细节。\n私有素材";
const messages = (content = prompt) => [
  { role: "system" as const, content: "你是一个严格输出 JSON 的助手。除合法 JSON 外不要输出任何额外文字。" },
  { role: "user" as const, content },
];
const wire = (content?: string) => JSON.stringify({
  model: DEEPSEEK_MODEL, messages: messages(content), max_tokens: 393216,
  response_format: { type: "json_object" }, thinking: { type: "enabled" }, reasoning_effort: "high",
});
const answer = (content = '{"scene":"私有结果"}') => ({
  id: "fixture-001", object: "chat.completion", model: DEEPSEEK_MODEL,
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
  usage: { prompt_tokens: 22, completion_tokens: 4, total_tokens: 26, prompt_cache_hit_tokens: 12, prompt_cache_miss_tokens: 10 },
});
const upstream = () => vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(answer()));

function location() {
  const root = mkdtempSync(join(tmpdir(), "edit-narrative-budget-"));
  roots.push(root);
  return join(root, "test.journal");
}
async function gate(fetchImpl: typeof fetch, journalPath: string, patch?: Partial<Options>) {
  const gateway = await startProviderBudgetGateway({
    port: 0, journalPath, task: "local-writing", profile: "workflow-v2", serializeText: true,
    approvedMicroCny: 10_000_000, scope: { video: { seconds: 30, ratio: "16:9", resolution: "480p" } },
    clientToken: client, deepSeekApiKey: "fixture-local-model", narrative, fetchImpl, ...patch,
  });
  servers.push(gateway);
  return gateway;
}
afterEach(async () => {
  resetCircuit("preproduction");
  await Promise.all(servers.splice(0).map(s => s.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function post(gateway: Gateway, body = wire(), nonce: string | null = run(), scope = scopePin, token = client) {
  const res = await fetch(gateway.baseUrl + DEEPSEEK_CHAT_PATH, {
    method: "POST", body,
    headers: { authorization: "Bearer " + token, "content-type": "application/json",
      ...(nonce === null ? {} : { "x-workloom-narrative-scope": digest(scope), "x-workloom-narrative-run": nonce }) },
  });
  return { status: res.status, body: await res.text(), reused: res.headers.get("x-workloom-narrative-reused") };
}
const status = async (server: Gateway) => (await fetch(server.baseUrl + "/budget/status",
  { headers: { authorization: "Bearer " + client } })).json();
const cacheFile = (path: string, body = wire()) => join(path + ".narrative", digest(DEEPSEEK_CHAT_PATH + "\n" + digest(body)));

describe("narrative pre-G6 local recovery", () => {
  it("uses a real Studio-compatible model route with native Chat bytes and a zero-credit reuse trace", async () => {
    const path = location(), provider = upstream();
    const server = await gate(provider, path);
    const traces: ModelTrace[] = [];
    const cfg = { baseUrl: server.baseUrl, apiKey: client };
    const route = {
      providers: new Map([[DEEPSEEK_MODEL, new OpenAiCompatibleProvider(DEEPSEEK_MODEL, cfg)]]),
      sink: { recordModelTrace: async (t: ModelTrace) => { traces.push(t); },
        recordCircuitBreak: vi.fn(), recordDegradation: vi.fn() },
    };
    const env = { LLM_BASE_URL: server.baseUrl, LLM_API_KEY: client, WORKLOOM_NARRATIVE_RESUME_SCOPE: scopePin };
    const scope = { tenantId: "tenant-a", workspaceId: "workspace-a" };
    const project = { projectId: "VID-1002" };
    const activate = (writing = true) => narrativeBudgetRoute(route, scope, project, runId(), () => writing, env);
    const invoke = async (writing = true) => {
      const { providers, sink } = activate(writing);
      return routeSmart({ scene: "preproduction", action: "preproduction", messages: messages() }, providers, sink);
    };
    expect(narrativeBudgetRoute(route, scope, project, runId(), () => true, {})).toBe(route);
    expect(() => narrativeBudgetRoute(route, scope, { projectId: "VID-1003" }, runId(), () => true, env)).toThrow("ROUTE_INVALID");
    expect(() => narrativeBudgetRoute(route, scope, { ...project, isMarketing: true }, runId(), () => true, env)).toThrow("ROUTE_INVALID");
    expect(() => narrativeBudgetRoute(route, { ...scope, tenantId: "tenant-b" }, project, runId(), () => true, env)).toThrow("ROUTE_INVALID");
    expect(() => narrativeBudgetRoute(route, scope, project, runId(), () => true, { ...env, LLM_BASE_URL: "https://invalid.test" })).toThrow("ROUTE_INVALID");
    expect((await invoke()).text).toBe('{"scene":"私有结果"}');
    const before = readFileSync(path);
    expect((await invoke()).text).toBe('{"scene":"私有结果"}');
    expect(traces[0]?.credits).toBeGreaterThan(0);
    expect(traces[1]).toMatchObject({ credits: 0, reused: true, requestHash: digest(wire()), responseHash: digest(JSON.stringify(answer())) });
    expect((await invoke(false)).kind).toBe("unavailable");
    expect(readFileSync(path)).toEqual(before);
    expect(provider).toHaveBeenCalledTimes(1);
    const init = provider.mock.calls[0]![1]!;
    expect(Buffer.from(init.body as Uint8Array).toString()).toBe(wire());
    expect(JSON.stringify(init.headers)).not.toMatch(/workloom-narrative/u);
    expect(await status(server)).toMatchObject({ narrative: { hits: 1, scopeSha256: digest(scopePin) }, usage: { llmCalls: 1 } });
  });

  it("resumes measured native audio in another run only, without widening the writer allowlist", async () => {
    const sound = { shots: [{ shotId: "S1", backgroundSoundString: "水面有一声轻响。", backgroundSound: {
      environment: "清晨", description: "水滴落入水面", intensity: "low", spatialLayer: "foreground", frequencySignature: "mid",
    } }] };
    const provider = vi.fn(async () => Response.json(answer(JSON.stringify(sound))));
    const path = location(), server = await gate(provider, path);
    const body = wire("你是一位专业的声音设计师，精通影视声音设计和视听融合理论。\n## 镜头场景\nS1");
    const first = run();
    const original = await post(server, body, first);
    expect(original).toMatchObject({ status: 200, reused: null });
    const before = readFileSync(path);
    expect((await post(server, body, first)).status).toBe(409);
    expect(await post(server, body)).toMatchObject({ status: 200, body: original.body, reused: digest(body) });
    expect(readFileSync(path)).toEqual(before);
    expect(provider).toHaveBeenCalledOnce();
    const other = wire("你是本片的声音设计师。\n## 镜头场景\nS1");
    expect((await post(server, other)).status).toBe(200);
    expect((await post(server, other)).status).toBe(409);
    expect(provider).toHaveBeenCalledTimes(2);
  });

  it("restarts with an unchanged original ledger and only replays authenticated new responses from a later run", async () => {
    const path = location(), provider = upstream();
    const old = await gate(provider, path, { narrative: undefined });
    expect((await post(old, wire("old"), null)).status).toBe(200);
    const port = old.port;
    await old.close();
    const server = await gate(provider, path, { port });
    expect((await post(server, wire("old"))).status).toBe(409);
    const first = run(), second = run();
    expect((await post(server, wire(), first)).status).toBe(200);
    expect((await post(server, wire(), first)).status).toBe(409);
    expect((await post(server, wire(), null)).status).toBe(409);
    expect((await post(server, wire(), second, "tenant-a/workspace-b/VID-1002")).status).toBe(403);
    expect((await post(server, wire(), second, scopePin, "wrong")).status).toBe(401);
    expect((await post(server, wire(prompt + "修订"))).status).toBe(200);
    await server.close();
    const history = readFileSync(path);
    for (const file of readdirSync(path + ".narrative")) {
      const name = join(path + ".narrative", file);
      expect(statSync(name).mode & 0o777).toBe(0o600);
      expect(readFileSync(name, "utf8")).not.toMatch(/私有结果|私有素材|fixture-local-model/u);
    }
    for (const patch of [{ ...narrative, scope: "tenant-a/workspace-a/VID-1003" }, { ...narrative, key: randomBytes(32).toString("hex") }]) {
      await expect(gate(provider, path, { port, narrative: patch })).rejects.toThrow("CACHE_INVALID");
    }
    const restart = await gate(provider, path, { port });
    expect(await post(restart, wire(), second)).toEqual({ status: 200, body: JSON.stringify(answer()), reused: digest(wire()) });
    expect((await post(restart, wire(), second)).status).toBe(409);
    await restart.close();
    const final = await gate(provider, path, { port });
    expect((await post(final, wire(), second)).status).toBe(409);
    expect((await post(final, wire())).status).toBe(200);
    expect(readFileSync(path)).toEqual(history);
    expect(provider).toHaveBeenCalledTimes(3);
  });

  it.each(["你是视频监制。项目 VID-1002，环节 prompt", "你是一位资深的电影剪辑师和剧本医生。审查整个视频",
    "你是一位既懂 AI 视频生成模型能力边界、又懂影视制作的技术制片人。", "未知工位"])
  ("keeps reviews and unknown prompts ineligible: %s", async prefix => {
    const provider = upstream(), path = location(), server = await gate(provider, path);
    const body = wire(prefix + "\n" + prompt);
    expect((await post(server, body)).status).toBe(200);
    expect((await post(server, body)).status).toBe(409);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(readdirSync(path + ".narrative")).toEqual(["binding"]);
  });

  it.each(["blank", "badJSON", "duplicateJSON", "refused", "length", "approval", "tool", "badReasoning"])("meters but does not replay %s replies", async kind => {
    const reply = answer(kind === "duplicateJSON" ? '{"a":1,"a":2}' : kind === "blank" ? "" : kind === "badJSON" ? "{broken" : kind === "approval" ? '{"approved":true}' : undefined);
    if (kind === "length") reply.choices[0]!.finish_reason = "length";
    if (kind === "tool") Object.assign(reply.choices[0]!.message, { tool_calls: [{}] });
    if (kind === "refused") Object.assign(reply.choices[0]!.message, { refusal: "blocked" });
    if (kind === "badReasoning") Object.assign(reply.usage, { completion_tokens_details: { reasoning_tokens: 999 } });
    const provider = vi.fn(async () => Response.json(reply));
    const server = await gate(provider, location());
    expect((await post(server)).status).toBe(200);
    expect((await post(server)).status).toBe(409);
    expect((await status(server)).reserved.calls).toBe(0);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it.each(["ciphertext", "symlink", "hardlink", "permissions", "delete", "ledger"])("fails closed on changed %s", async damage => {
    const provider = upstream(), path = location(), server = await gate(provider, path);
    expect((await post(server)).status).toBe(200);
    const file = cacheFile(path);
    if (damage === "ciphertext") {
      const bytes = readFileSync(file);
      bytes[bytes.length - 1] = bytes.at(-1)! ^ 1;
      writeFileSync(file, bytes);
    } else if (damage === "ledger") {
      writeFileSync(path, readFileSync(path, "utf8").replace("local-writing", "local-xriting"));
    } else if (damage === "permissions") chmodSync(file, 0o644);
    else if (damage === "hardlink") linkSync(file, file + ".other");
    else {
      rmSync(file);
      if (damage === "symlink") symlinkSync(path, file);
    }
    const result = await post(server);
    expect(result.status).toBe(damage === "delete" ? 409 : 503);
    expect(result.body).not.toContain("私有结果");
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it("does not duplicate in-flight or frozen requests or transfer old responses into an unknown outcome", async () => {
    const dispatched = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    const provider = vi.fn(async () => {
      if (provider.mock.calls.length === 1) return Response.json(answer());
      dispatched.resolve();
      return pending.promise;
    });
    const server = await gate(provider, location());
    expect((await post(server)).status).toBe(200);
    const body = wire(prompt + "补录");
    const outcome = post(server, body);
    await dispatched.promise;
    const queued = post(server);
    try {
      expect((await post(server, body)).status).toBe(409);
      await vi.waitFor(async () => expect((await status(server)).textQueue.waiting).toBe(1), { timeout: 5000 });
    } finally { pending.reject(new Error("connection lost")); }
    expect((await queued).status).toBe(409);
    expect((await outcome).status).toBe(502);
    expect((await post(server, body)).status).toBe(409);
    expect((await post(server)).status).toBe(409);
    expect((await status(server)).frozen).toBe("BUDGET_UPSTREAM_TRANSPORT_UNKNOWN");
    expect(provider).toHaveBeenCalledTimes(2);
  });

  it("rejects conflicting activation and never grants an extra paid window", async () => {
    const provider = upstream(), path = location();
    for (const args of [{ profile: "workflow" }, { serializeText: false }, { narrative: { scope: "project", key } },
      { narrative: { scope: scopePin, key: client } }, { narrative: { scope: scopePin, key: "BAD" } }]) {
      await expect(gate(provider, path, args)).rejects.toThrow("NARRATIVE_OPTIONS_INVALID");
    }
    const server = await gate(provider, path, { approvedMicroCny: 4456448 });
    expect((await post(server)).status).toBe(200);
    expect((await post(server)).status).toBe(200);
    expect((await post(server, wire(prompt + "新内容"))).status).toBe(429);
    expect(provider).toHaveBeenCalledTimes(1);
  });
});

describe("native Studio writer and independent review dispatches", () => {
  it("resumes writing and independently evaluates risk, continuity and shot fields after restart", async () => {
    const path = location(), traces: ModelTrace[] = [], inputs: string[] = [];
    const fixed = (n: number) => ({ type: "number", minimum: n, maximum: n });
    const segment = { type: "object", required: ["duration"], properties: { duration: fixed(10) } };
    const scene = { name: "workloom_scene_architect", schema: {
      type: "object", additionalProperties: false, required: ["opening", "scenes", "ending", "totalDuration", "sceneCount"],
      properties: { opening: segment, scenes: { type: "array", minItems: 1, maxItems: 1, items: segment },
        ending: segment, totalDuration: fixed(30), sceneCount: fixed(3), narrativeArc: { type: "string" } },
    } };
    const sceneData = { opening: { duration: 10 }, scenes: [{ duration: 10 }], ending: { duration: 10 }, totalDuration: 30, sceneCount: 3 };
    const riskData = { technicalRisks: [{ risk: "晃动", impact: "模糊", level: "low" }],
      businessConstraints: ["时长"], mitigationSuggestions: ["保持平稳"] };
    const provider = vi.fn<typeof fetch>(async (_url, init) => {
      const req = JSON.parse(Buffer.from(init!.body as Uint8Array).toString());
      const input: string = req.input ?? req.messages[1].content;
      const id = "offline-" + inputs.push(input);
      if (input.startsWith("请对以下镜头提示词")) return Response.json({ ...answer('{"issues":[]}'), id });
      if (!req.text) return Response.json({ ...answer(input.startsWith(prompt) ? undefined : '{"review":{"issues":[]}}'), id });
      const content = req.text.format.name === scene.name ? sceneData : riskData;
      return Response.json({ id, object: "response", model: DEEPSEEK_MODEL, status: "completed", text: req.text,
        output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(content) }] }],
        usage: { input_tokens: 60, output_tokens: 50, total_tokens: 110 } });
    });
    const scope = { video: { seconds: 10, ratio: "9:16", resolution: "480p" } };
    const ids = [runId(), runId()];
    let port = 0;
    for (const [i, id] of ids.entries()) {
      const day = ["2026-12-13", "2026-12-19"][i]!;
      const server = await gate(provider, path, { scope, port, flashWeekendCst: day, now: () => Date.parse(day + "T12:00:00+08:00") });
      port = server.port;
      const cfg = { baseUrl: server.baseUrl, apiKey: client };
      const env = { LLM_BASE_URL: server.baseUrl, LLM_API_KEY: client, WORKLOOM_NARRATIVE_RESUME_SCOPE: scopePin };
      const { providers, sink, transport } = narrativeBudgetRoute({
        providers: new Map([[DEEPSEEK_MODEL, new OpenAiCompatibleProvider(DEEPSEEK_MODEL, cfg)]]),
        sink: { recordModelTrace: async t => { traces.push(t); }, recordCircuitBreak: vi.fn(), recordDegradation: vi.fn() },
      }, { tenantId: "tenant-a", workspaceId: "workspace-a" }, { projectId: "VID-1002" }, id, () => true, env);
      const engine = new WorkloomLLMEngine({ ...transport!, model: DEEPSEEK_MODEL });
      engine.attachRouter({ providers, sink, scene: "preproduction", forceModel: DEEPSEEK_MODEL, narrativeReviewRunId: id });
      const chat = await engine.reasonStructured(prompt, { scene: "" });
      expect(chat.success, chat.error).toBe(true);
      expect(nativeChatJsonObjectRouteCurrent(engine, chat)).toBe(true);
      const sceneCall = await engine.reasonStructured("你是一位电影导演，正在为AI视频生成系统设计场景结构。",
        scene.schema, { responsesJsonSchema: scene });
      expect(sceneCall.success, sceneCall.error).toBe(true);
      expect(nativeSceneResponseRouteCurrent(sceneCall)).toBe(true);
      const risk = await engine.reasonStructured("风险评估", riskResponsesJsonSchema.schema, { responsesJsonSchema: riskResponsesJsonSchema });
      expect(risk.success, risk.error).toBe(true);
      expect(nativeRiskResponseRouteCurrent(risk)).toBe(true);
      const continuity = await engine.reasonStructured("你是一位资深的电影剪辑师和剧本医生。审查整个视频", { review: { issues: [] } });
      expect(continuity.success, continuity.error).toBe(true);
      expect(nativeChatJsonObjectRouteCurrent(engine, continuity)).toBe(true);
      const fields = await engine.reason('请对以下镜头提示词进行语义一致性检查：\n\n{"shotId":"S1"}',
        { systemPrompt: "你是 AI 视频生成提示词的质量审核专家，独立评审。", forceJson: true });
      expect(fields.success, fields.error).toBe(true);
      expect(inputs.slice(-3).every(text => text.includes(id))).toBe(true);
      expect(await status(server)).toMatchObject({ narrative: { hits: 2 * i }, usage: { llmCalls: 5 + 3 * i }, reserved: { calls: 0 } });
      await server.close();
    }
    expect(inputs.slice(0, 2).every(text => !text.includes("RUN-"))).toBe(true);
    expect(traces).toHaveLength(10);
    expect(traces.filter(t => t.reused)).toHaveLength(2);
    expect(provider).toHaveBeenCalledTimes(8);
  });
});
