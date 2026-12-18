import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installVendorFieldQualityBridge } from "./vendor-compat.js";

const native = createRequire(import.meta.url);
const root = "../../../vendor/supermickey/hyperreality-system/";
const { HealthMonitor } = native(root + "shields/health-monitor/health-monitor.js");
const { Phase35FieldQuality } = native(root + "engines/production-engine/phases/phase-3-5-field-quality.js");
const { BaseAgent } = native(root + "engines/production-engine/agents/base-agent.js");
const { RuleChecker } = native(root + "engines/field-quality/field-check-agent.js");
const agent = "ProductionEngine";
const reason = vi.fn();
const log = vi.fn();
const monitors: Array<{ stop(): void }> = [];
let restore: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  reason.mockReset();
  log.mockClear();
  vi.spyOn(BaseAgent.prototype, "_getLLMEngine").mockReturnValue({ reason });
  vi.spyOn(RuleChecker.prototype, "check").mockReturnValue([]);
  restore = installVendorFieldQualityBridge({ log });
});

afterEach(() => {
  restore();
  for (const monitor of monitors.splice(0)) monitor.stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function monitor() {
  const health = new HealthMonitor();
  monitors.push(health);
  health.registerAgent(agent, {});
  const alert = vi.fn();
  health.on("alert", alert);
  const update = vi.spyOn(health, "updateHeartbeat");
  const longTask = vi.spyOn(health, "setLongTaskMode");
  return { health, update, alert, longTask };
}

function phase(healthMonitor?: unknown, budget = 600_000) {
  const saveCheckpoint = vi.fn().mockResolvedValue(undefined);
  const stage = new Phase35FieldQuality({ healthMonitor, saveCheckpoint, logFn: vi.fn(),
    budgetRemaining: () => budget, globalDeadline: Date.now() + budget });
  const state = { shots: [{ shotId: "A" }], adaptedBlueprint: {}, result: { stages: {} } };
  return { run: () => stage.execute(state), saveCheckpoint, state };
}

function answer(ms: number, data: unknown) {
  reason.mockImplementationOnce(() => new Promise(resolve => setTimeout(
    () => resolve({ success: true, content: JSON.stringify(data) }), ms)));
}

describe("Phase 3.5 progress and native engine health", () => {
  it("keeps a working engine healthy across two real repair batches and a recheck", async () => {
    const { health, update, alert, longTask } = monitor();
    const { run, saveCheckpoint } = phase(health);
    const fields = ["lighting", "mood", "action", "baseline", "timeline", "audio"];
    answer(110_000, { issues: fields.map(field_en => ({ field_en, severity: "major", issue_type: "conflict" })) });
    answer(165_000, { repaired_fields: Object.fromEntries(fields.slice(0, 5).map(k => [k, "已修正"])) });
    answer(100_000, { repaired_fields: { audio: "窗外风声" } });
    answer(70_000, { issues: [] });
    const work = run();
    for (const elapsed of [0, 110_000, 275_000, 375_000, 445_000]) {
      await vi.advanceTimersByTimeAsync(elapsed - Date.now());
      expect(health.getHealthStatus(agent)).toMatchObject({ status: "healthy", lastHeartbeat: elapsed });
    }
    expect(await work).toMatchObject({ success: true, timing: 445_000, shots: [{ audio: "窗外风声" }],
      result: { stages: { fieldQuality: { semantic: "checked", status: "passed",
        summary: { totalRounds: 2, totalRepairs: 6 } } } } });
    expect(update.mock.calls).toEqual(Array.from({ length: 5 }, () => [agent]));
    expect(reason).toHaveBeenCalledTimes(4);
    expect(saveCheckpoint).toHaveBeenCalledOnce();
    expect(alert).not.toHaveBeenCalled();
    expect(longTask).not.toHaveBeenCalled();
  });

  it("keeps native checker timeout, rejects late results and still alerts on a stalled engine", async () => {
    const { health, update, alert } = monitor();
    const { run, state, saveCheckpoint } = phase(health);
    answer(150_000, { issues: [] });
    const rejected = expect(run()).rejects.toMatchObject({ message: "FIELD_QUALITY_CHECK_FAILED: A",
      cause: { message: "FIELD_QUALITY_SEMANTIC_UNVERIFIED" } });
    await vi.advanceTimersByTimeAsync(120_000);
    await rejected;
    expect(state.result.stages).toMatchObject({ fieldQuality: { status: "unverified", elapsedMs: 120_000 } });
    await vi.advanceTimersByTimeAsync(210_000);
    expect(update).toHaveBeenCalledOnce();
    expect(alert).toHaveBeenCalledOnce();
    expect(health.getHealthStatus(agent).status).toBe("dead");
    expect(saveCheckpoint).not.toHaveBeenCalled();
  });

  it.each(["check", "repair"])("preserves the budget denial during %s without issuing a second verdict", async step => {
    const { run, state, saveCheckpoint } = phase();
    if (step === "repair") reason.mockResolvedValueOnce({ success: true,
      content: JSON.stringify({ issues: [{ field_en: "mood", severity: "major", issue_type: "conflict" }] }) });
    reason.mockResolvedValueOnce({ success: false, retryable: false,
      error: "模型调用失败：HTTP 429（BUDGET_CNY_EXCEEDED: BUDGET_CNY_EXCEEDED）" });
    await expect(run()).rejects.toMatchObject({ cause: { message: "FIELD_QUALITY_BUDGET_EXCEEDED" } });
    expect(state.result.stages).toMatchObject({ fieldQuality: { status: "unverified", code: "FIELD_QUALITY_BUDGET_EXCEEDED" } });
    expect(reason).toHaveBeenCalledTimes(step === "repair" ? 2 : 1);
    expect(saveCheckpoint).not.toHaveBeenCalled();
  });

  it.each([
    { success: false, error: "模型调用失败：HTTP 429（BUDGET_TEXT_QUEUE_FULL: BUDGET_TEXT_QUEUE_FULL）" },
    { success: false, error: "private BUDGET_CNY_EXCEEDED" },
    { success: true, content: "模型调用失败：HTTP 429（BUDGET_CNY_EXCEEDED: BUDGET_CNY_EXCEEDED）" },
  ])("keeps other failures separate from a budget denial %#", async reply => {
    const { run, state, saveCheckpoint } = phase();
    reason.mockResolvedValueOnce(reply);
    await expect(run()).rejects.toMatchObject({ cause: { message: "FIELD_QUALITY_SEMANTIC_UNVERIFIED" } });
    expect(state.result.stages).toMatchObject({ fieldQuality: { status: "unverified", code: "FIELD_QUALITY_CHECK_FAILED" } });
    expect(saveCheckpoint).not.toHaveBeenCalled();
    expect(JSON.stringify(state.result.stages)).not.toContain("private");
  });

  it("reports a verified unchanged batch without extending the global deadline", async () => {
    const { health, update } = monitor();
    const { run, state } = phase(health, 300_000);
    Object.assign(state.shots[0]!, { mood: "平静" });
    answer(110_000, { issues: [{ field_en: "mood", severity: "major", issue_type: "conflict" }] });
    answer(110_000, { repaired_fields: { mood: "平静" } });
    answer(90_000, { issues: [] });
    const work = run();
    await vi.advanceTimersByTimeAsync(310_000);
    expect((await work).result.stages.fieldQuality.summary.totalRepairs).toBe(0);
    expect(update).toHaveBeenCalledTimes(3);
    expect(health.getHealthStatus(agent).lastHeartbeat).toBe(220_000);
  });

  it("excludes a timed-out repair and its late response without changing the final review", async () => {
    const { health, update } = monitor();
    const { run } = phase(health);
    const review = { issues: [{ field_en: "mood", severity: "major", issue_type: "conflict" }] };
    answer(1_000, review);
    answer(130_000, { repaired_fields: { mood: "平静" } });
    answer(1_000, review);
    const work = run();
    await vi.advanceTimersByTimeAsync(131_000);
    expect((await work).result.stages.fieldQuality).toMatchObject({ status: "needs_review",
      summary: { totalRepairs: 0, failed: 1 } });
    expect(update).toHaveBeenCalledTimes(3);
    expect(health.getHealthStatus(agent).lastHeartbeat).toBe(122_000);
  });

  it("isolates concurrent phases and ignores a stopped monitor", async () => {
    const a = monitor(), b = monitor();
    answer(900, { issues: [] });
    answer(400, { issues: [] });
    const runs = Promise.all([phase(a.health).run(), phase(b.health).run()]);
    await vi.advanceTimersByTimeAsync(400);
    expect(b.health.getHealthStatus(agent).lastHeartbeat).toBe(400);
    expect(a.health.getHealthStatus(agent).lastHeartbeat).toBe(0);
    a.health.stop();
    await vi.advanceTimersByTimeAsync(500);
    await runs;
    expect(a.update).toHaveBeenCalledOnce();
    expect(b.update).toHaveBeenCalledTimes(2);
  });

  it("preserves rules-only and skipped paths even without a working monitor", async () => {
    const updateHeartbeat = vi.fn(() => { throw new Error("offline monitor"); });
    const skipped = await phase({ updateHeartbeat }, 14_999).run();
    expect(skipped.result.stages.fieldQuality.status).toBe("not_run");
    expect(updateHeartbeat).not.toHaveBeenCalled();
    for (const health of [undefined, { updateHeartbeat }]) {
      const checked = await phase(health, 15_000).run();
      expect(checked.result.stages.fieldQuality).toMatchObject({ status: "passed", semantic: "not_run" });
    }
    expect(reason).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("心跳"));
  });
});

describe("complete field review responses", () => {
  it("sends a parseable example and preserves all native criteria and the actual card", async () => {
    const { run, state } = phase();
    Object.assign(state.shots[0]!, { action: "知道原文中的引号不会被替换", scene: "原文里的输出 JSON 格式：" });
    answer(10, { issues: [] });
    const result = run();
    await vi.advanceTimersByTimeAsync(10);
    await expect(result).resolves.toMatchObject({ success: true });
    expect(reason).toHaveBeenCalledOnce();
    const [source, options] = reason.mock.calls[0]!;
    expect(source).toContain("原文里的输出 JSON 格式：");
    expect(source).toContain("知道原文中的引号不会被替换");
    expect(options).toMatchObject({ forceJson: true, temperature: 0.5 });
    const instructions: string = options.systemPrompt;
    expect(instructions.match(/^\d+\. /gm)).toHaveLength(10);
    expect(instructions).not.toContain('"field_en","field_cn"');
    const instance = JSON.parse(instructions.split("\n").find(line => line.startsWith('{"issues":'))!);
    expect(instance.issues[0]).toMatchObject({ field_en: "lighting", issue_type: "conflict", severity: "major" });
  });
  it.each([
    'prefix {"issues":[]} suffix', '{"issues":[],"issues":[]}', '{"issues":[],"verdict":"accepted"}',
    '{"issues":[{"field_en":"lighting","severity":"major","description":"__示例__"}]}',
    '{"issues":[{"field_en":"lighting","severity":["major"]}]}', '{"issues":[{"severity":"major"}]}',
    '{"issues":[{"field_en":"lighting","severity":"fatal","severity":"minor"}]}',
  ])("does not use a partial, ambiguous or copied report %s", async content => {
    const { run, saveCheckpoint } = phase();
    reason.mockResolvedValueOnce({ success: true, content });
    await expect(run()).rejects.toMatchObject({ cause: { message: "FIELD_QUALITY_SEMANTIC_UNVERIFIED" } });
    expect(saveCheckpoint).not.toHaveBeenCalled();
    expect(reason).toHaveBeenCalledOnce();
  });
});
