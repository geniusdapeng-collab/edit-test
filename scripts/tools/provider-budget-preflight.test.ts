import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { startProviderBudgetGateway } from "./lib/provider-budget-gateway.js";
import { DEEPSEEK_CHAT_PATH, DEEPSEEK_MODEL } from "./lib/provider-budget-policy.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const stop of cleanup.splice(0)) await stop(); });
const balances = (total: string, enabled = true) => ({
  is_available: enabled, balance_infos: [{ currency: "CNY", total_balance: total, private: "must-not-leak" }],
});
async function fixture(read: () => Response, declined = false,
    budget: { limit?: number | null; weekend?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "edit-preflight-"));
  const token = "test-local-authentication-credential-12345";
  const requests: string[] = [];
  const server = await startProviderBudgetGateway({
    task: "test-budget", journalPath: join(dir, "journal"), port: 0, clientToken: token, balancePreflight: true,
    approvedMicroCny: budget.limit === null ? undefined : (budget.limit ?? 21000000), deepSeekApiKey: "test-provider-key",
    ...(budget.weekend ? { flashWeekendCst: "2026-12-19", profile: "workflow-v2",
      scope: { video: { seconds: 30, ratio: "9:16", resolution: "480p" } },
      now: () => Date.parse("2026-12-19T06:00:00+08:00") } : {}),
    fetchImpl: async (url, init) => {
      requests.push(String(url));
      if (init?.method === "GET") return read();
      if (declined) return Response.json({ error: { message: "must-not-leak" } }, { status: 402 });
      return Response.json({ model: DEEPSEEK_MODEL, choices: [{}], usage: { prompt_tokens: 5, completion_tokens: 9, total_tokens: 14 } });
    },
  });
  cleanup.push(async () => { await server.close(); rmSync(dir, { recursive: true, force: true }); });
  async function call(path: string, auth = token) {
    const post = path === DEEPSEEK_CHAT_PATH;
    const response = await fetch(server.baseUrl + path, {
      method: post ? "POST" : "GET",
      headers: { authorization: "Bearer " + auth, "content-type": "application/json" },
      body: post ? JSON.stringify({ model: DEEPSEEK_MODEL, max_tokens: 393216, messages: [{ role: "user", content: "fixture" }] }) : undefined,
    });
    const data = await response.json();
    expect(JSON.stringify(data)).not.toMatch(/must-not-leak|test-provider-key/);
    return { status: response.status, data };
  }
  return { requests, call };
}
it.each([
  [() => Response.json(balances("-0.14", false)), 402],
  [() => Response.json(balances("0")), 402],
  [() => Response.json(balances("2.00", false)), 402],
  [() => Response.json(balances("2.00e3")), 503],
  [() => Response.json({ is_available: true }), 503],
  [() => { throw new Error("private network failure"); }, 503],
] as const)("blocks before reservation when the balance cannot fund text, case %#", async (read, status) => {
  const { call, requests } = await fixture(read);
  expect((await call("/budget/preflight", "wrong")).status).toBe(401);
  expect(requests).toHaveLength(0);
  expect((await call("/budget/preflight")).data.ready).toBe(false);
  expect((await call(DEEPSEEK_CHAT_PATH)).status).toBe(status);
  expect(requests).toEqual(Array(2).fill("https://api.deepseek.com/user/balance"));
  expect((await call("/budget/status")).data).toMatchObject({ live: true, reserved: { calls: 0 }, usage: { llmCalls: 0 } });
});
it("keeps the hold and identifies a post-admission 402 without a retry", async () => {
  const { call, requests } = await fixture(() => Response.json(balances("3.95")), true);
  expect((await call("/budget/preflight")).data.ready).toBe(true);
  expect(await call(DEEPSEEK_CHAT_PATH)).toMatchObject({ status: 402, data: { error: { code: "BUDGET_TEXT_INSUFFICIENT_BALANCE" } } });
  expect((await call("/budget/preflight")).data).toMatchObject({ ready: false, textAccount: { available: true },
    budget: { live: false, reserved: { calls: 1, microCny: 4456448 } } });
  expect((await call(DEEPSEEK_CHAT_PATH)).status).toBe(409);
  expect(requests.filter(r => !r.endsWith("/balance"))).toHaveLength(1);
});
it("rechecks the request identity after awaiting two overlapping readbacks", async () => {
  const { call, requests } = await fixture(() => Response.json(balances("3.95")));
  const pair = await Promise.all([call(DEEPSEEK_CHAT_PATH), call(DEEPSEEK_CHAT_PATH)]);
  expect(pair.map(r => r.status).sort()).toEqual([200, 409]);
  expect(requests.filter(r => !r.endsWith("/balance"))).toHaveLength(1);
});

it.each([
  [false, 4_456_448, 4_456_448], [false, 4_456_447, 4_456_448],
  [true, 2_228_224, 2_228_224], [true, 2_215_569, 2_228_224],
  [true, 1, 2_228_224], [false, null, 4_456_448],
] as const)("previews the full text hold without reserving money, case %#", async (weekend, limit, requiredMicroCny) => {
  const { call, requests } = await fixture(() => Response.json(balances("4.51")), false, { limit, weekend });
  const shortfallMicroCny = limit === null ? 0 : Math.max(0, requiredMicroCny - limit);
  const before = (await call("/budget/status")).data;
  for (let i = 0; i < 2; i++) {
    expect((await call("/budget/preflight")).data).toMatchObject({ ready: !shortfallMicroCny,
      textAccount: { available: true }, budget: { live: true, reserved: { calls: 0 },
        fullTextWindow: { requiredMicroCny, shortfallMicroCny } } });
  }
  expect((await call("/budget/status")).data).toEqual(before);
  expect((await call(DEEPSEEK_CHAT_PATH)).status).toBe(shortfallMicroCny ? 429 : 200);
  expect(requests.filter(r => !r.endsWith("/balance"))).toHaveLength(shortfallMicroCny ? 0 : 1);
  if (shortfallMicroCny) expect((await call("/budget/status")).data).toEqual(before);
  if (limit === requiredMicroCny) expect((await call("/budget/preflight")).data.ready).toBe(false);
});
