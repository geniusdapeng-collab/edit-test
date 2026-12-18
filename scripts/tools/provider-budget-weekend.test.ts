import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { riskResponsesJsonSchema } from "../../packages/base/model-router/risk-responses-schema.js";
import { startProviderBudgetGateway } from "./lib/provider-budget-gateway.js";
import { DEEPSEEK_CHAT_PATH, DEEPSEEK_MODEL, DEEPSEEK_RESPONSES_PATH, digest } from "./lib/provider-budget-policy.js";

const day = "2026-12-13";
const start = Date.parse(day + "T00:00:00+08:00");
const cutoff = start + 23 * 3_600_000;
const saturday = "2026-12-19";
const saturdayStart = Date.parse(saturday + "T00:00:00+08:00");
const saturdayCutoff = saturdayStart + 23 * 3_600_000;
const maximum = 2_228_224;
const task = "weekend-fixture";
const clientToken = "isolated_test_only_01234567890123456789";
const scope = { video: { seconds: 30, resolution: "480p", ratio: "16:9" } };
const headers = { authorization: "Bearer " + clientToken, "content-type": "application/json" };
const temp: string[] = [];
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const chat = (content: string) => ({ model: DEEPSEEK_MODEL, messages: [{ role: "user", content }], max_tokens: 393_216 });
const receipt = (patch = {}) => Response.json({ model: DEEPSEEK_MODEL, choices: [{}],
  usage: { prompt_tokens: 56, completion_tokens: 3, total_tokens: 59, ...patch } });

function fixture() {
  let time = start;
  const root = mkdtempSync(join(tmpdir(), "edit-weekend-"));
  temp.push(root);
  const journalPath = join(root, "journal");
  const send = vi.fn<typeof fetch>().mockImplementation(async () => receipt());
  const options = { port: 0, task, clientToken, deepSeekApiKey: "fake-provider", profile: "workflow-v2", scope,
    journalPath, approvedMicroCny: 11_000_000, now: () => time, fetchImpl: send, flashWeekendCst: day };
  const launch = async (patch: Partial<Parameters<typeof startProviderBudgetGateway>[0]> = {}) => {
    const server = await startProviderBudgetGateway({ ...options, ...patch });
    cleanup.push(() => server.close());
    return {
      ...server,
      status: async () => (await fetch(server.baseUrl + "/budget/status", { headers })).json(),
      post: (body: unknown, path = DEEPSEEK_CHAT_PATH) => fetch(server.baseUrl + path,
        { method: "POST", body: JSON.stringify(body), headers }),
    };
  };
  const rows = () => readFileSync(journalPath, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  return { launch, send, root, journalPath, rows, clock: (newTime: number) => { time = newTime; } };
}

describe("verified Flash weekend tariff", () => {
  it("preserves both earlier prices, binds the admission day and enforces the same remaining cap after restart", async () => {
    const { launch, send, clock, rows, journalPath } = fixture();
    const approvedMicroCny = maximum * 2;
    const peak = await launch({ approvedMicroCny, flashWeekendCst: undefined });
    expect((await peak.post(chat("peak"))).status).toBe(200);
    await peak.close();
    const previous = await launch({ approvedMicroCny, port: peak.port });
    expect((await previous.post(chat("old tariff"))).status).toBe(200);
    const before = readFileSync(journalPath);
    clock(saturdayStart);
    expect((await previous.post(chat("expired process"))).status).toBe(423);
    await previous.close();
    await expect(launch({ approvedMicroCny, port: peak.port })).rejects.toThrow("BUDGET_FLASH_WEEKEND_INVALID");
    const options = { approvedMicroCny, port: peak.port, flashWeekendCst: saturday };
    const current = await launch(options);
    expect(await current.status()).toMatchObject({ approvedMicroCny, flashWeekendCst: saturday,
      flashWeekendCutoffAt: saturdayCutoff, remainingMicroCny: approvedMicroCny - 204 });
    expect((await current.post(chat("saturday"))).status).toBe(200);
    expect(readFileSync(journalPath).subarray(0, before.length)).toEqual(before);
    expect(rows().at(-2)).toMatchObject({ type: "reserve-weekend", rate: { day: saturday, model: DEEPSEEK_MODEL },
      claim: { maxOutputTokens: 393_216, microCny: maximum } });
    expect(rows().at(-1)).toMatchObject({ type: "settle-weekend", usage: { microCny: 68 } });
    await current.close();
    const restart = await launch(options);
    expect(await restart.status()).toMatchObject({ remainingMicroCny: approvedMicroCny - 272 });
    expect((await restart.post(chat("saturday"))).status).toBe(409);
    clock(saturdayCutoff);
    expect((await restart.post(chat("too late"))).status).toBe(423);
    await restart.close();
    const peakRestart = await launch({ ...options, flashWeekendCst: undefined });
    expect((await peakRestart.post(chat("insufficient at peak"))).status).toBe(429);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it.each([saturdayStart - 1, saturdayCutoff, saturdayStart + 86_400_000, start])(
    "rejects stale or future Saturday activation at %i", async at => {
      const { launch, clock, send, journalPath } = fixture();
      clock(at);
      await expect(launch({ flashWeekendCst: saturday })).rejects.toThrow("BUDGET_FLASH_WEEKEND_INVALID");
      expect(send).not.toHaveBeenCalled();
      expect(existsSync(journalPath)).toBe(false);
    });

  it("keeps the full Saturday reservation on timeout and cannot issue another request", async () => {
    const { launch, send, clock } = fixture();
    clock(saturdayStart);
    const server = await launch({ flashWeekendCst: saturday, approvedMicroCny: maximum });
    send.mockImplementationOnce(async () => { clock(saturdayStart + 300_001); return receipt(); });
    expect((await server.post(chat("unknown"))).status).toBe(502);
    await server.close();
    const replay = await launch({ port: server.port, flashWeekendCst: saturday, approvedMicroCny: maximum });
    expect(await replay.status()).toMatchObject({ live: false, remainingMicroCny: 0, reserved: { microCny: maximum } });
    expect((await replay.post(chat("blocked"))).status).toBe(423);
    expect(send).toHaveBeenCalledOnce();
  });

  it("preserves old bytes and unknown maximum while pricing only new requests, with explicit restart opt-in", async () => {
    const { launch, send, root, rows, journalPath, clock } = fixture();
    const legacy = await launch({ flashWeekendCst: undefined });
    expect((await legacy.post(chat("old"))).status).toBe(200);
    send.mockRejectedValueOnce(new Error("simulated transport timeout"));
    expect((await legacy.post(chat("unknown"))).status).toBe(502);
    await legacy.close();
    const before = readFileSync(journalPath);
    const file = join(root, "decision");
    const hash = rows().at(-1).hash;
    writeFileSync(file, JSON.stringify({ schema: "workloom.retain-unknown-llm-cost/v1", task, hash,
      journalSha256: digest(before), maxMicroCny: 2 * maximum, decisionSha256: digest("simulated decision") }), { mode: 0o600 });
    const server = await launch({ port: legacy.port, retainUnknownCostPath: file });
    expect((await server.post(chat("unknown"))).status).toBe(409);
    send.mockImplementationOnce(async (_url, init) => {
      expect(String(init?.body)).toEqual(JSON.stringify(chat("new")));
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(rows().at(-1)).toMatchObject({ type: "reserve-weekend", at: start,
        rate: { day, model: DEEPSEEK_MODEL }, claim: { maxOutputTokens: 393_216, microCny: maximum } });
      return receipt({ prompt_cache_hit_tokens: 51, prompt_cache_miss_tokens: 5 });
    });
    expect((await server.post(chat("new"))).status).toBe(200);
    expect(rows().at(-1)).toMatchObject({ type: "settle-weekend", usage: { cachedInputTokens: 51, microCny: 19 } });
    expect(readFileSync(journalPath).subarray(0, before.length)).toEqual(before);
    expect(await server.status()).toMatchObject({ flashWeekendCst: day, reserved: { microCny: 2 * maximum },
      retained: { usageVerified: false, hash }, consumed: { microCny: 136 + 19 } });
    await server.close();
    clock(start + 86_400_000);
    const replay = await launch({ port: legacy.port, flashWeekendCst: undefined });
    expect((await replay.post(chat("next-day"))).status).toBe(200);
    expect(rows().at(-2)).toMatchObject({ type: "reserve", claim: { microCny: 2 * maximum } });
    expect(await replay.status()).toMatchObject({ remainingMicroCny: 11_000_000 - 2 * maximum - 291 });
    expect(send).toHaveBeenCalledTimes(4);
  });

  it("bounds concurrent requests by the same cap and replays Responses cache rounding", async () => {
    const { launch, send, rows } = fixture();
    const server = await launch({ approvedMicroCny: maximum });
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    send.mockImplementationOnce(async () => {
      await waiting;
      return Response.json({ model: DEEPSEEK_MODEL, object: "response", id: "res-1", status: "completed", output: [],
        usage: { input_tokens: 56, output_tokens: 3, total_tokens: 59, input_tokens_details: { cached_tokens: 50 } } });
    });
    const pending = server.post({ model: DEEPSEEK_MODEL, input: "风险", reasoning: { effort: "high" }, max_output_tokens: 393_216,
      stream: false, text: { format: { type: "json_schema", ...riskResponsesJsonSchema } } }, DEEPSEEK_RESPONSES_PATH);
    try {
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      expect(await server.status()).toMatchObject({ remainingMicroCny: 0 });
      expect((await server.post(chat("race"))).status).toBe(429);
    } finally { release(); }
    expect((await pending).status).toBe(200);
    expect(rows().at(-1)).toMatchObject({ usage: { microCny: 19, cachedInputTokens: 50 } });
    await server.close();
    const next = await launch({ port: server.port, approvedMicroCny: maximum });
    expect(await next.status()).toMatchObject({ remainingMicroCny: maximum - 19 });
    expect((await next.post(chat("no headroom"))).status).toBe(429);
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([{ flashWeekendCst: "2026-12-14" }, { flashWeekendCst: "2026-12-20" }, { flashWeekendCst: "" },
    { flashWeekendCst: "2026-12-13T00:00:00" }, { profile: "case" }, { profile: "workflow" },
    { approvedMicroCny: undefined }, { arkApiKey: "fake-ark", scope: { video: { ...scope.video, resolution: "720p" } } },
    { now: () => start - 1 }, { now: () => cutoff }, { now: () => start + 86_400_000 }])
  ("rejects wrong day, policy, or clock without opening a journal %j", async patch => {
    const { launch, journalPath } = fixture();
    await expect(launch(patch)).rejects.toThrow("BUDGET_FLASH_WEEKEND");
    expect(existsSync(journalPath)).toBe(false);
  });

  it("checks the Beijing cutoff for every dispatch and permits a timely receipt after 23:00", async () => {
    const { launch, send, clock } = fixture();
    clock(cutoff - 1);
    const server = await launch();
    send.mockImplementationOnce(async () => { clock(cutoff + 1000); return receipt(); });
    expect((await server.post(chat("last"))).status).toBe(200);
    expect((await server.post(chat("late"))).status).toBe(423);
    expect(await server.status()).toMatchObject({ expired: true, live: false, consumed: { microCny: 68 } });
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([start - 1, start + 300_001, start + 86_400_000])("freezes on reversed, late, or next-day clock %i", async end => {
    const { launch, send, clock } = fixture();
    const server = await launch();
    send.mockImplementationOnce(async () => { clock(end); return receipt(); });
    expect((await server.post(chat("late receipt"))).status).toBe(502);
    expect(await server.status()).toMatchObject({ live: false, reserved: { microCny: maximum } });
    await server.close();
    const replay = await launch({ port: server.port, flashWeekendCst: undefined });
    expect(await replay.status()).toMatchObject({ live: false, reserved: { microCny: maximum } });
  });

  it.each([{ total_tokens: 0 }, { prompt_cache_hit_tokens: 57 }, { prompt_cache_hit_tokens: 50, prompt_cache_miss_tokens: 5 },
    { server_tool_use: {} }, { input_tokens: 55 }, { output_tokens: 4 }, { input_tokens_details: { cached_tokens: 3 } },
    { prompt_tokens_details: "untrusted" }, { prompt_tokens_details: { cached_tokens: 10 }, prompt_cache_hit_tokens: 11 }])
  ("never releases a reserve on inconsistent or unpriced usage %j", async patch => {
    const { launch, send } = fixture();
    const server = await launch();
    send.mockImplementationOnce(async () => receipt(patch));
    expect((await server.post(chat("unknown"))).status).toBe(502);
    expect(await server.status()).toMatchObject({ frozen: "BUDGET_UPSTREAM_USAGE_UNVERIFIED", reserved: { microCny: maximum } });
  });

  it("covers the entire approved context even when the input estimate is small", async () => {
    const { launch, send } = fixture();
    const server = await launch({ approvedMicroCny: maximum });
    send.mockImplementationOnce(async () => receipt({ prompt_tokens: 655_360, completion_tokens: 393_216, total_tokens: 1_048_576 }));
    expect((await server.post(chat("maximum"))).status).toBe(200);
    expect(await server.status()).toMatchObject({ remainingMicroCny: 0, consumed: { microCny: maximum },
      frozen: "BUDGET_UPSTREAM_EXCEEDED_RESERVATION" });
    expect(send).toHaveBeenCalledOnce();
  });

  it("does not dispatch when the clock crosses the cutoff during fsync", async () => {
    const { launch, send, rows, journalPath } = fixture();
    const server = await launch({ now: () => existsSync(journalPath) && readFileSync(journalPath).length
      && rows().at(-1)?.type === "reserve-weekend" ? cutoff : cutoff - 1 });
    expect((await server.post(chat("before fsync"))).status).toBe(502);
    expect(send).not.toHaveBeenCalled();
    expect(await server.status()).toMatchObject({ frozen: "BUDGET_FLASH_WEEKEND_EXPIRED" });
  });

  it("rejects altered rates, times, prices and event conversions on replay even without opt-in", async () => {
    const { launch, rows, journalPath } = fixture();
    const server = await launch();
    expect((await server.post(chat("test"))).status).toBe(200);
    await server.close();
    const [header, reserve, settle] = rows();
    const changes = [
      [{ ...reserve, rate: { ...reserve.rate, day: saturday } }, settle],
      [{ ...reserve, at: saturdayStart }, { ...settle, at: saturdayStart }],
      [{ ...reserve, rate: { ...reserve.rate, day: "2026-12-20" } }, settle],
      [{ ...reserve, rate: { ...reserve.rate, model: "other" } }, settle],
      [{ ...reserve, at: cutoff }, settle], [{ ...reserve, at: start - 1 }, settle],
      [{ ...reserve, claim: { ...reserve.claim, microCny: maximum - 1 } }, settle],
      [{ ...reserve, type: "reserve" }, settle], [reserve, { ...settle, type: "settle" }],
      [reserve, { ...settle, at: start + 300_001 }], [reserve, { ...settle, at: start - 1 }],
      [reserve, { ...settle, usage: { ...settle.usage, microCny: 67 } }],
    ];
    for (const pair of changes) {
      writeFileSync(journalPath, [header, ...pair].map(row => JSON.stringify(row)).join("\n") + "\n");
      await expect(launch({ port: server.port, flashWeekendCst: undefined })).rejects.toThrow("BUDGET_JOURNAL_INVALID");
    }
  });

  it("accepts the explicit CLI only with a full scope, task and profile, without a provider call", async () => {
    const { launch, root, journalPath } = fixture();
    const server = await launch();
    await server.close();
    const file = join(root, "scope");
    writeFileSync(file, JSON.stringify(scope));
    const env = { PATH: process.env.PATH, WORKLOOM_BUDGET_GATEWAY_TOKEN: clientToken,
      WORKLOOM_BUDGET_DEEPSEEK_API_KEY: "fake-provider", WORKLOOM_BUDGET_APPROVED_MICRO_CNY: "11000000" };
    const args = ["--import", "tsx", "--import", "data:text/javascript,Date.now=()=>" + start,
      "scripts/tools/provider-budget-gateway.mts", "--port", String(server.port), "--journal", journalPath,
      "--scope", file, "--profile", "workflow-v2", "--flash-weekend-cst", day];
    const rejected = spawnSync(process.execPath, args, { env, timeout: 4_000 });
    expect(rejected.status).toBe(1);
    expect(String(rejected.stderr)).toContain("BUDGET_GATEWAY_ARGUMENTS_INVALID");
    const child = spawn(process.execPath, [...args, "--task", task], { env, timeout: 5_000 });
    const closed = once(child, "close");
    try {
      const result = await Promise.race([once(child.stdout, "data"), closed]);
      expect(String(result[0])).toContain('"ready":true');
      expect(await server.status()).toMatchObject({ flashWeekendCst: day, live: true });
    } finally {
      child.kill();
      await closed;
    }
  }, 12_000);
});
