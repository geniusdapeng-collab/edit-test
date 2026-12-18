import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startProviderBudgetGateway } from "./lib/provider-budget-gateway.js";
import { DEEPSEEK_CHAT_PATH, DEEPSEEK_MODEL, digest } from "./lib/provider-budget-policy.js";

type Gateway = Awaited<ReturnType<typeof startProviderBudgetGateway>>;
type Options = Parameters<typeof startProviderBudgetGateway>[0];
const day = "2026-12-19";
const now = Date.parse(day + "T11:35:00+08:00");
const scope = "tenant-fake/ws-fixture/P-local";
const projectId = "P-local";
const task = "offline-local";
const token = randomBytes(32).toString("hex");
const key = randomBytes(32).toString("hex");
const auth = "离线样例同意在本片总额内分配文字和视频费用。";
// Only substitute the original sentence digest inside this test process.
// Evidence files and all independent pins keep their real SHA-256.
vi.mock("./lib/provider-budget-policy.js", async (source) => {
  const real = await source<typeof import("./lib/provider-budget-policy.js")>();
  return { ...real, digest: (value: string | Buffer) => value === auth
    ? "553831020f30f9f7904638d1d6d4c9f1a5bbf9d70e3a7e402413b7eec9a5a6ce" : real.digest(value) };
});
const roots: string[] = [];
const gateways: Gateway[] = [];
async function start(options: Options) {
  const gateway = await startProviderBudgetGateway(options);
  gateways.push(gateway);
  return gateway;
}
afterEach(async () => {
  await Promise.all(gateways.splice(0).map(server => server.close()));
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const bytes = (path: string) => readFileSync(path);
const request = (server: Gateway, id: number) => fetch(server.baseUrl + DEEPSEEK_CHAT_PATH, {
  method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json",
    "x-workloom-narrative-scope": digest(scope), "x-workloom-narrative-run": randomBytes(16).toString("hex") },
  body: JSON.stringify({ model: DEEPSEEK_MODEL, max_tokens: 393216, response_format: { type: "json_object" },
    thinking: { type: "enabled" }, reasoning_effort: "high",
    messages: [{ role: "system", content: "JSON" }, { role: "user", content: "你是电影场景设计师。按原剧本和本次镜头合同，" + id }] }),
});
const status = (server: Gateway) => fetch(server.baseUrl + "/budget/status",
  { headers: { authorization: "Bearer " + token } }).then(response => response.json());

async function fixture(costs = [1001], opening = 0) {
  const dir = mkdtempSync(join(tmpdir(), "assignment-fixture-"));
  roots.push(dir);
  const journalPath = join(dir, "ledger");
  const provider = vi.fn(async () => {
    const price = costs.shift() ?? 1001;
    const completion = Math.floor((price - 1) / 4);
    const prompt = price - completion * 4;
    return Response.json({ id: "fixture", object: "chat.completion", model: DEEPSEEK_MODEL,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: '{"scene":"ok"}' } }],
      usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion } });
  });
  const options: Options = { port: 0, task, journalPath, profile: "workflow-v2", serializeText: true, flashWeekendCst: day,
    narrative: { key, scope }, now: () => now, approvedMicroCny: 20_000_000,
    scope: { video: { seconds: 30, resolution: "480p", ratio: "9:16" } },
    clientToken: token, deepSeekApiKey: "offline-provider", fetchImpl: provider };
  const old = await start(options);
  options.port = old.port;
  const count = costs.length;
  for (let i = 0; i < count; i++) expect((await request(old, i)).status).toBe(200);
  const before = await status(old);
  await old.close();
  const files = { decisionPath: join(dir, "decision"), taskPath: join(dir, "task"), approvalPath: join(dir, "approval"),
    videoPath: join(dir, "video") };
  const original = bytes(journalPath);
  const last = JSON.parse(original.toString().trimEnd().split("\n").at(-1)!);
  const taskInput = { task, projectId, target: 30, taskLimitCny: 30, textCeilingCny: 20, renderCeilingCny: 9,
    openingCostCny: opening, priorVideoOrders: 0, externalPublish: false, rawIntent: "离线测试", repo: "repo", source: "source",
    timestamp: now, setup: "local", brief: { duration: 30, aspectRatio: "9:16", videoModelId: "happywan",
      productionRequirements: { resolution: "480p" } } };
  const estimate = { estimate: { modelId: "happywan", provider: "happywan", unit: "second", units: 30, usd: null,
    cny: 9, pricingAsOf: day, note: "fixture" },
    spend: { dayCny: 0, monthCny: 0, caps: { dailyCapCny: 9, monthlyCapCny: 9 } }, allowed: true, reason: null };
  const decision = { schema: "workloom.assign-unallocated/v1", task, projectId, scopeSha256: digest(scope),
    journalSha256: digest(original), journalBytes: original.length, hash: last.hash ?? digest("absent"),
    settledMicroCny: before.consumed.microCny, operatorUid: process.getuid!(), at: now,
    totalMicroCny: 30_000_000, fromMicroCny: 20_000_000, videoMicroCny: 9_000_000, otherMicroCny: 0,
    addMicroCny: 1_000_000, toMicroCny: 21_000_000, initialAllocationVerified: true, noStricterLimitVerified: true };
  function pin(approval = auth, rawTask = JSON.stringify(taskInput, null, 2) + "\n") {
    const taskSha256 = digest(rawTask), approvalSha256 = digest(Buffer.from(approval)), video = JSON.stringify(estimate);
    const videoSha256 = digest(video);
    const raw = JSON.stringify({ ...decision, taskSha256, approvalSha256, videoSha256 });
    for (const [path, text] of [[files.approvalPath, approval], [files.taskPath, rawTask],
      [files.videoPath, video], [files.decisionPath, raw]] as const) writeFileSync(path, text, { mode: 0o600 });
    return { ...files, taskSha256, approvalSha256, videoSha256, decisionSha256: digest(raw), apply: true };
  }
  const unallocated = pin();
  const activate = (patch: Partial<Options> = {}) => start({ ...options, unallocated, ...patch });
  const recover = () => activate({ unallocated: { ...unallocated, apply: false } });
  return { options, dir, before, files, original, journalPath, provider, decision, taskInput, estimate, pin,
    unallocated, activate, recover, costs };
}

describe("one allocation from a fixed video-task total", () => {
  it("keeps original bytes and the native reservation, including at the exact boundary", async () => {
    const f = await fixture([...Array(11).fill(1_500_000), 200_000], 16.7);
    const server = await f.activate();
    const assigned = bytes(f.journalPath);
    expect(assigned.subarray(0, f.original.length)).toEqual(f.original);
    expect(assigned.subarray(f.original.length).toString().trimEnd().split("\n")).toHaveLength(1);
    expect(assigned.toString()).not.toContain(auth);
    expect(await status(server)).toMatchObject({ approvedMicroCny: 21_000_000, remainingMicroCny: 4_300_000,
      consumed: { microCny: 16_700_000 }, reserved: { calls: 0 },
      unallocated: { fromMicroCny: 20_000_000, addMicroCny: 1_000_000, videoMicroCny: 9_000_000, totalMicroCny: 30_000_000 } });
    expect((await request(server, 0)).headers.get("x-workloom-narrative-reused")).toBeTruthy();
    expect(f.provider).toHaveBeenCalledTimes(12);
    expect(bytes(f.journalPath)).toEqual(assigned);
    f.costs.push(1_500_000, 571_776, 5);
    expect((await request(server, 20)).status).toBe(200);
    await server.close();
    const restored = await f.recover();
    expect((await request(restored, 21)).status).toBe(200);
    expect((await status(restored)).remainingMicroCny).toBe(2_228_224);
    expect((await request(restored, 22)).status).toBe(200);
    const declined = await request(restored, 23);
    expect(declined.status).toBe(429);
    expect(await declined.text()).toContain("BUDGET_CNY_EXCEEDED");
    expect(f.provider).toHaveBeenCalledTimes(15);
    expect((await status(restored)).reserved.calls).toBe(0);
  });

  it("denies a native request short by one micro-CNY", async () => {
    const f = await fixture([...Array(11).fill(1_500_000), 200_000]);
    const gateway = await f.activate();
    f.costs.push(1_500_000, 571_777);
    for (const id of [20, 21]) expect((await request(gateway, id)).status).toBe(200);
    const before = bytes(f.journalPath);
    expect((await status(gateway)).remainingMicroCny).toBe(2_228_223);
    expect((await request(gateway, 22)).status).toBe(429);
    expect(bytes(f.journalPath)).toEqual(before);
  });

  it("requires pinned originals on each restart and rejects another activation", async () => {
    const f = await fixture();
    await expect(f.recover()).rejects.toThrow("BUDGET_");
    await (await f.activate()).close();
    const assigned = bytes(f.journalPath);
    await expect(f.activate()).rejects.toThrow("BUDGET_");
    await expect(start(f.options)).rejects.toThrow("BUDGET_");
    for (const path of Object.values(f.files)) {
      const original = bytes(path);
      writeFileSync(path, Buffer.concat([original, Buffer.from("\n")]));
      await expect(f.recover()).rejects.toThrow("BUDGET_");
      writeFileSync(path, original);
    }
    await (await f.recover()).close();
    expect(bytes(f.journalPath)).toEqual(assigned);
    const forged = assigned.toString().replace(/"addMicroCny":1000000/, '"addMicroCny":1000001');
    writeFileSync(f.journalPath, forged);
    await expect(f.recover()).rejects.toThrow("BUDGET_");
  });

  it("serializes two starts on the exact bound port and keeps one receipt", async () => {
    const f = await fixture();
    const results = await Promise.allSettled([f.activate(), f.activate()]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const receipt = bytes(f.journalPath).subarray(f.original.length);
    expect(receipt.toString().match(/"assign-unallocated"/gu)).toHaveLength(1);
    expect(f.provider).toHaveBeenCalledTimes(1);
  });

  it("rejects activation without an existing paid journal and authenticated cache", async () => {
    const f = await fixture([]);
    await expect(f.activate()).rejects.toThrow("BUDGET_");
    const path = join(f.dir, "never-created");
    const g = await fixture();
    await expect(g.activate({ journalPath: path })).rejects.toThrow("BUDGET_JOURNAL_UNAVAILABLE");
    expect(existsSync(path)).toBe(false);
    const dir = g.journalPath + ".narrative";
    renameSync(dir, dir + ".old");
    await expect(g.activate()).rejects.toThrow("BUDGET_NARRATIVE_CACHE_INVALID");
    expect(existsSync(dir)).toBe(false);
    expect(bytes(g.journalPath)).toEqual(g.original);
  });

  it("checks the cache key, original quota and narrative identity before appending", async () => {
    const f = await fixture();
    for (const patch of [
      { narrative: { scope, key: randomBytes(32).toString("hex") } }, { narrative: undefined },
      { narrative: { key, scope: "tenant-z/ws-fixture/P-local" } }, { serializeText: false }, { task: "another-task" },
      { scope: { video: { seconds: 30, ratio: "16:9", resolution: "480p" } } },
      { approvedMicroCny: 21_000_000 }, { approvedMicroCny: undefined }, { profile: "case" },
      { flashWeekendCst: undefined }, { now: () => now + 12 * 3_600_000 },
      { increase: {} }, { allocation: {} }, { rebalance: {} }, { finalWindow: {} }, { renewal: {} },
      { correction: {} }, { retainUnknownCostPath: "unused" }, { arkApiKey: "fixture-media" },
    ] as Partial<Options>[]) await expect(f.activate(patch)).rejects.toThrow("BUDGET_");
    expect(bytes(f.journalPath)).toEqual(f.original);
    expect(f.provider).toHaveBeenCalledTimes(1);
  });

  it.each(["symlink", "hardlink", "permissions", "empty", "oversize", "directory", "bad-utf8"])
  ("rejects an unsafe decision file (%s) without appending", async mode => {
    const f = await fixture();
    const file = f.files.decisionPath;
    if (mode === "symlink") { renameSync(file, file + ".other"); symlinkSync(file + ".other", file); }
    if (mode === "hardlink") linkSync(file, file + ".other");
    if (mode === "permissions") chmodSync(file, 0o644);
    if (mode === "empty") writeFileSync(file, "");
    if (mode === "oversize") writeFileSync(file, "x".repeat(4097));
    if (mode === "directory") f.unallocated.decisionPath = f.dir;
    if (mode === "bad-utf8") writeFileSync(file, Buffer.from([0xff]));
    await expect(f.activate()).rejects.toThrow("BUDGET_UNALLOCATED_INVALID");
    expect(bytes(f.journalPath)).toEqual(f.original);
  });

  it.each([
    ["approval", "a different authorization"], ["approval", auth + "\n\n"], ["approval", auth + "\r\n"],
    ["approval", auth + " more"], ["approval", " " + auth],
    ["decision", "bad"], ["task", "bad"], ["video", "bad"],
  ])("requires the exact original and all independent pins (%s)", async (name, value) => {
    const f = await fixture();
    if (name === "approval") await expect(f.activate({ unallocated: f.pin(value) })).rejects.toThrow("BUDGET_UNALLOCATED_INVALID");
    const unallocated = { ...f.unallocated, [name + "Sha256"]: digest("bad-pin") };
    await expect(f.activate({ unallocated })).rejects.toThrow("BUDGET_UNALLOCATED_INVALID");
    expect(bytes(f.journalPath)).toEqual(f.original);
  });

  it("accepts one original LF only when its actual file bytes are independently pinned", async () => {
    const f = await fixture();
    await (await f.activate({ unallocated: f.pin(auth + "\n") })).close();
    expect(bytes(f.journalPath).length).toBeGreaterThan(f.original.length);
  });

  it.each([
    ["operatorUid", process.getuid!() + 1], ["at", now + 1], ["at", now - 1],
    ["projectId", "P-other"], ["task", "other"], ["scopeSha256", digest("other")],
    ["journalSha256", digest("another")], ["journalBytes", 1], ["hash", digest("wrong-receipt")],
    ["settledMicroCny", 1000], ["otherMicroCny", 1], ["totalMicroCny", 30_000_001], ["fromMicroCny", 19_999_999],
    ["videoMicroCny", 8_999_999], ["addMicroCny", 1_000_001], ["toMicroCny", 21_000_001],
    ["initialAllocationVerified", false], ["noStricterLimitVerified", false], ["unknownField", 1],
  ])("rejects a conflicting decision even after re-pinning %s", async (name, value) => {
    const f = await fixture();
    Object.assign(f.decision, { [name]: value });
    await expect(f.activate({ unallocated: f.pin() })).rejects.toThrow("BUDGET_UNALLOCATED_");
    expect(bytes(f.journalPath)).toEqual(f.original);
  });

  it("rejects duplicate keys in any evidence, including escaped keys in nested task data", async () => {
    const f = await fixture();
    const task = JSON.stringify(f.taskInput).replace('"duration":30', '"duratio\\u006e":10,"duration":30');
    await expect(f.activate({ unallocated: f.pin(auth, task) })).rejects.toThrow("BUDGET_UNALLOCATED_INVALID");
    const options = f.pin();
    const duplicate = bytes(options.decisionPath).toString().replace('"otherMicroCny":0', '"otherMicroCny":1,"otherMicroCny":0');
    writeFileSync(options.decisionPath, duplicate);
    await expect(f.activate({ unallocated: { ...options, decisionSha256: digest(duplicate) } })).rejects.toThrow("BUDGET_UNALLOCATED_INVALID");
    expect(bytes(f.journalPath)).toEqual(f.original);
  });

  it.each([
    ["task", "other"], ["projectId", "P-other"], ["target", 10], ["rawIntent", ""], ["openingCostCny", 2],
    ["textCeilingCny", 19], ["taskLimitCny", 29], ["renderCeilingCny", 10], ["priorVideoOrders", 1],
    ["externalPublish", true], ["brief", { duration: 60 }], ["unexpected", 0],
  ])("rejects changed task terms (%s) with recalculated pins", async (name, value) => {
    const f = await fixture();
    Object.assign(f.taskInput, { [name]: value });
    await expect(f.activate({ unallocated: f.pin() })).rejects.toThrow("BUDGET_UNALLOCATED_INVALID");
    expect(bytes(f.journalPath)).toEqual(f.original);
  });

  it.each([
    ["estimate", "provider", "other"], ["estimate", "modelId", "other"], ["estimate", "unit", "minute"],
    ["estimate", "units", 31], ["estimate", "cny", 10], ["estimate", "usd", 1], ["estimate", "extra", true],
    ["caps", "dailyCapCny", 10], ["caps", "monthlyCapCny", 8], ["spend", "monthCny", 1], ["spend", "dayCny", 9],
    ["receipt", "allowed", false], ["receipt", "reason", "blocked"],
  ])("rejects an inconsistent independent video receipt (%s.%s)", async (section, name, value) => {
    const f = await fixture();
    const target = section === "estimate" ? f.estimate.estimate : section === "caps" ? f.estimate.spend.caps
      : section === "spend" ? f.estimate.spend : f.estimate;
    Object.assign(target, { [name]: value });
    await expect(f.activate({ unallocated: f.pin() })).rejects.toThrow("BUDGET_UNALLOCATED_INVALID");
    expect(bytes(f.journalPath)).toEqual(f.original);
  });

  it.each(["pending", "frozen", "superseded", "full"])("leaves a %s ledger untouched", async kind => {
    const f = await fixture();
    let raw = f.original.toString();
    if (kind === "pending") raw = raw.slice(0, raw.trimEnd().lastIndexOf("\n") + 1);
    if (kind === "frozen") raw += JSON.stringify({ type: "freeze", hash: f.decision.hash, at: now, reason: "BUDGET_OUTCOME_UNKNOWN" }) + "\n";
    if (kind === "full") raw = raw.replace("\n", " ".repeat(512 * 1024 - Buffer.byteLength(raw) - 1024) + "\n");
    if (kind === "superseded") {
      const old = await start(f.options);
      expect((await request(old, 1)).status).toBe(200);
      await old.close();
      raw = bytes(f.journalPath).toString();
    } else {
      writeFileSync(f.journalPath, raw);
      f.decision.journalBytes = Buffer.byteLength(raw);
      f.decision.journalSha256 = digest(raw);
    }
    await expect(f.activate({ unallocated: f.pin() })).rejects.toThrow(kind === "full"
      ? "BUDGET_JOURNAL_SPACE_REQUIRED" : "BUDGET_UNALLOCATED_MISMATCH");
    expect(bytes(f.journalPath).toString()).toEqual(raw);
  });

  it("rejects incomplete CLI arguments and pins before opening files or starting a listener", () => {
    for (const args of [["--apply-unallocated", "1"], ["--apply-unallocated", "0"], ["--unallocated-video", "test"]]) {
      const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/tools/provider-budget-gateway.mts",
        "--port", "32123", "--journal", "unused", ...args], { encoding: "utf8", timeout: 10_000,
        env: { PATH: process.env.PATH, WORKLOOM_BUDGET_UNALLOCATED_DECISION_SHA256: digest("invalid") } });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("BUDGET_UNALLOCATED_INVALID");
      expect(result.stdout).toBe("");
    }
  });
});
