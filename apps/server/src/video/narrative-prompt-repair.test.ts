import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rows: vi.fn(), prepare: vi.fn(), prepareG7: vi.fn(), prepareG2: vi.fn(),
  continue: vi.fn(), continueG7: vi.fn(),
}));
vi.mock("./archive-host.js", async original => ({ ...(await original() as object), scopedRows: mocks.rows }));
vi.mock("./g6-resume-runner.js", () => ({ prepareG6Resume: mocks.prepare }));
vi.mock("./g7-resume-runner.js", () => ({ prepareG7Resume: mocks.prepareG7 }));
vi.mock("./narrative-gate-resume-runner.js", () => ({ prepareNarrativeGateResume: mocks.prepareG2 }));
vi.mock("./studio-worker.js", () => ({ continuePromptCheckpoint: mocks.continue, continueG7Review: mocks.continueG7 }));

import { readNarrativePromptRepairPlan, repairNarrativePromptPrompts } from "./narrative-prompt-repair.js";

const scope = { tenantId: "tenant-narrative-repair", workspaceId: "ws-narrative-repair" };
const projectId = "VID-narrative-repair";
const runId = "RUN-12345678";
const sha = "b".repeat(64), checkpointSha = "c".repeat(64);
function context() {
  return {
    projectId, runId, attempt: 3, shots: [{}, {}, {}],
    gates: [
      { gate: "G2_THEME" }, { gate: "G3_INSIGHT" }, { gate: "G4_PRD" },
      { gate: "G6_PROMPT", decisionId: "decision-g6", promptCheckpoint: { sha256: checkpointSha, shotCount: 3 } },
    ],
    failure: { outputSha256: sha }, lease: { release: vi.fn(async () => undefined) },
  } as never;
}
function row() {
  return { id: "stage-run", attempt: 3, run_id: runId, status: "failed", error_class: "GATE_REJECTED",
    output_sha256: sha, finished_at: "2026-12-19T15:00:00.000Z" };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rows.mockResolvedValue([row()]);
  mocks.continue.mockResolvedValue({ kind: "resumed", runId, attempt: 3, stage: "preproduction" });
  mocks.prepareG7.mockRejectedValue(new Error("G7_RESUME_GATES"));
  mocks.prepareG2.mockRejectedValue(new Error("G2_RESUME_NOT_GATE"));
  mocks.continueG7.mockResolvedValue({ kind: "resumed", runId, attempt: 3, stage: "preproduction" });
});

describe("narrative prompt repair uses the verified G6 checkpoint", () => {
  it("returns a ready same-round plan and releases the project lease", async () => {
    const ctx = context();
    mocks.prepare.mockResolvedValueOnce(ctx);
    const plan = await readNarrativePromptRepairPlan(scope, projectId, "MEM-01");
    expect(plan).toMatchObject({ kind: "ready", pipelineKind: "narrative", mode: "narrative-g6-continue",
      projectId, expectedLatestAttempt: 3, sourceRunId: runId, sourceOutputSha256: sha,
      retainedGates: ["G2", "G3", "G4", "G6_PROMPT"], retainedShotCount: 3 });
    expect(mocks.prepare).toHaveBeenCalledWith(scope, { projectId, expectedRunId: runId,
      expectedAttempt: 3, operatorId: "MEM-01", expectedOutputSha256: sha });
    expect((ctx as unknown as { lease: { release: ReturnType<typeof vi.fn> } }).lease.release)
      .toHaveBeenCalledTimes(1);
  });

  it("continues the same run and attempt, never a new attempt or project", async () => {
    mocks.prepare.mockResolvedValue(context());
    const plan = await readNarrativePromptRepairPlan(scope, projectId, "MEM-01");
    if (plan.kind !== "ready") throw new Error("expected ready plan");
    const result = await repairNarrativePromptPrompts(scope, { projectId,
      expectedLatestAttempt: plan.expectedLatestAttempt, planDigest: plan.planDigest }, "MEM-01");
    expect(result).toEqual({ kind: "started", runId, sourceAttempt: 3 });
    expect(mocks.continue).toHaveBeenCalledWith(scope, { projectId, expectedRunId: runId,
      expectedAttempt: 3, operatorId: "MEM-01", expectedOutputSha256: sha });
  });

  it("refuses a stale plan digest without dispatching continuation", async () => {
    mocks.prepare.mockResolvedValue(context());
    const result = await repairNarrativePromptPrompts(scope, { projectId,
      expectedLatestAttempt: 3, planDigest: "d".repeat(64) }, "MEM-01");
    expect(result).toMatchObject({ kind: "stale" });
    expect(mocks.continue).not.toHaveBeenCalled();
  });

  it("reports an early narrative failure as unavailable when no G6 checkpoint exists", async () => {
    mocks.prepare.mockRejectedValueOnce(new Error("G6_RESUME_GATES"));
    const plan = await readNarrativePromptRepairPlan(scope, projectId, "MEM-01");
    expect(plan).toMatchObject({ kind: "unavailable", pipelineKind: "narrative",
      code: "NARRATIVE_G6_CHECKPOINT_REQUIRED" });
    expect(plan.kind === "unavailable" ? plan.message : "").toContain("G6_RESUME_GATES");
  });
});

function g7Context() {
  return {
    projectId, runId, attempt: 3, shots: [{}, {}, {}],
    g6: { decisionId: "decision-g6", promptContract: [], promptReviewedCheckpoint: { sha256: "e".repeat(64) } },
    failure: { outputSha256: sha, decisionId: "g7-evidence-digest" },
    resumeSerial: 1, resumeLimit: 1,
    lease: { release: vi.fn(async () => undefined) },
  } as never;
}

describe("narrative G7 continuation plan", () => {
  it("returns a G7 ready plan from a verified G6-passed/G7-rejected source", async () => {
    const ctx = g7Context();
    mocks.prepareG7.mockResolvedValueOnce(ctx);
    const plan = await readNarrativePromptRepairPlan(scope, projectId, "MEM-01");
    expect(plan).toMatchObject({ kind: "ready", pipelineKind: "narrative", mode: "narrative-g7-continue",
      projectId, expectedLatestAttempt: 3, sourceRunId: runId, sourceOutputSha256: sha,
      retainedGates: ["G2", "G3", "G4", "G6_PROMPT"], retainedShotCount: 3 });
    expect(mocks.prepareG7).toHaveBeenCalledWith(scope, { projectId, expectedRunId: runId,
      expectedAttempt: 3, operatorId: "MEM-01", expectedOutputSha256: sha });
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect((ctx as unknown as { lease: { release: ReturnType<typeof vi.fn> } }).lease.release)
      .toHaveBeenCalledTimes(1);
  });

  it("dispatches repairPrompts to the G7-only continuation, not the G6 reviewer", async () => {
    mocks.prepareG7.mockResolvedValue(g7Context());
    const plan = await readNarrativePromptRepairPlan(scope, projectId, "MEM-01");
    if (plan.kind !== "ready") throw new Error("expected ready plan");
    const result = await repairNarrativePromptPrompts(scope, { projectId,
      expectedLatestAttempt: plan.expectedLatestAttempt, planDigest: plan.planDigest }, "MEM-01");
    expect(result).toEqual({ kind: "started", runId, sourceAttempt: 3 });
    expect(mocks.continueG7).toHaveBeenCalledWith(scope, { projectId, expectedRunId: runId,
      expectedAttempt: 3, operatorId: "MEM-01", expectedOutputSha256: sha });
    expect(mocks.continue).not.toHaveBeenCalled();
  });

  it("reports exhausted G7 retries as unavailable instead of retrying or falling back to G6", async () => {
    mocks.prepareG7.mockRejectedValueOnce(new Error("G7_RESUME_RETRY_EXHAUSTED"));
    const plan = await readNarrativePromptRepairPlan(scope, projectId, "MEM-01");
    expect(plan).toMatchObject({ kind: "unavailable", pipelineKind: "narrative",
      code: "NARRATIVE_G7_RESUME_EXHAUSTED" });
    expect(mocks.prepare).not.toHaveBeenCalled();
  });

  it("keeps the G6 checkpoint plan path when G7 preparation says the source is not G7-rejected", async () => {
    expect(mocks.prepareG7).not.toHaveBeenCalled();
    mocks.prepare.mockResolvedValueOnce(context());
    const plan = await readNarrativePromptRepairPlan(scope, projectId, "MEM-01");
    expect(plan).toMatchObject({ kind: "ready", mode: "narrative-g6-continue" });
    expect(mocks.prepareG7).toHaveBeenCalledTimes(1);
    expect(mocks.prepare).toHaveBeenCalledTimes(1);
  });
});

function g2Context() {
  return {
    projectId, runId, attempt: 3, resumeGate: "G2_THEME",
    gates: [{ gate: "G2_THEME", approved: false, status: "failed" }],
    passedGates: [],
    failure: { outputSha256: sha, decisionId: "g2-evidence-digest" },
    lease: { release: vi.fn(async () => undefined) },
  } as never;
}

describe("narrative G2 continuation plan", () => {
  it("returns a G2 ready plan from a verified one-gate rejected source", async () => {
    const ctx = g2Context();
    mocks.prepareG2.mockResolvedValueOnce(ctx);
    const plan = await readNarrativePromptRepairPlan(scope, projectId, "MEM-01");
    expect(plan).toMatchObject({ kind: "ready", pipelineKind: "narrative", mode: "narrative-g2-continue",
      projectId, expectedLatestAttempt: 3, sourceRunId: runId, sourceOutputSha256: sha,
      retainedGates: [], retainedShotCount: 0, authoringFields: [] });
    expect(mocks.prepareG2).toHaveBeenCalledWith(scope, { projectId, expectedRunId: runId,
      expectedAttempt: 3, operatorId: "MEM-01", expectedOutputSha256: sha });
    expect(mocks.prepareG7).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect((ctx as unknown as { lease: { release: ReturnType<typeof vi.fn> } }).lease.release)
      .toHaveBeenCalledTimes(1);
  });

  it("dispatches repairPrompts through the same-round G2 continuation, not G7 or G6", async () => {
    mocks.prepareG2.mockResolvedValue(g2Context());
    const plan = await readNarrativePromptRepairPlan(scope, projectId, "MEM-01");
    if (plan.kind !== "ready") throw new Error("expected ready plan");
    const result = await repairNarrativePromptPrompts(scope, { projectId,
      expectedLatestAttempt: plan.expectedLatestAttempt, planDigest: plan.planDigest }, "MEM-01");
    expect(result).toEqual({ kind: "started", runId, sourceAttempt: 3 });
    expect(mocks.continue).toHaveBeenCalledWith(scope, { projectId, expectedRunId: runId,
      expectedAttempt: 3, operatorId: "MEM-01", expectedOutputSha256: sha });
    expect(mocks.continueG7).not.toHaveBeenCalled();
  });

  it("reports an exhausted G2 source as unavailable instead of falling through", async () => {
    mocks.prepareG2.mockRejectedValueOnce(new Error("G2_RESUME_RETRY_EXHAUSTED"));
    const plan = await readNarrativePromptRepairPlan(scope, projectId, "MEM-01");
    expect(plan).toMatchObject({ kind: "unavailable", pipelineKind: "narrative",
      code: "NARRATIVE_G2_RESUME_EXHAUSTED" });
    expect(mocks.prepareG7).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
  });

  it("keeps the G7 and G6 plan paths when the source is not a G2-only rejection", async () => {
    // The default G2 mock rejects with G2_RESUME_NOT_GATE; G7 still returns its context.
    mocks.prepareG7.mockResolvedValueOnce(g7Context());
    const plan = await readNarrativePromptRepairPlan(scope, projectId, "MEM-01");
    expect(plan).toMatchObject({ kind: "ready", mode: "narrative-g7-continue" });
    expect(mocks.prepareG2).toHaveBeenCalledTimes(1);
  });
});

function gateContext(resumeGate: "G3_INSIGHT" | "G4_PRD", passedGates: Array<{ gate: string }>) {
  return {
    projectId, runId, attempt: 3, resumeGate,
    gates: [...passedGates, { gate: resumeGate, approved: false, status: "failed" }],
    passedGates, failure: { outputSha256: sha, decisionId: resumeGate + "-decision" },
    lease: { release: vi.fn(async () => undefined) },
  } as never;
}

describe("narrative G3/G4 continuation plans", () => {
  it.each([
    ["G3_INSIGHT", "narrative-g3-continue", [{ gate: "G2_THEME" }]],
    ["G4_PRD", "narrative-g4-continue", [{ gate: "G2_THEME" }, { gate: "G3_INSIGHT" }]],
  ] as const)("returns a ready %s plan with the gate-specific mode and retained passed gates", async (resumeGate, mode, passed) => {
    mocks.prepareG2.mockResolvedValueOnce(gateContext(resumeGate, [...passed]));
    const plan = await readNarrativePromptRepairPlan(scope, projectId, "MEM-01");
    expect(plan).toMatchObject({ kind: "ready", pipelineKind: "narrative", mode,
      expectedLatestAttempt: 3, sourceRunId: runId, sourceOutputSha256: sha,
      retainedGates: passed.map(item => item.gate), authoringFields: [] });
    expect(mocks.prepareG2).toHaveBeenCalledWith(scope, { projectId, expectedRunId: runId,
      expectedAttempt: 3, operatorId: "MEM-01", expectedOutputSha256: sha });
  });

  it("maps G4 exhaustion to its own unavailable code and does not try G6/G7", async () => {
    mocks.prepareG2.mockRejectedValueOnce(new Error("G4_RESUME_RETRY_EXHAUSTED"));
    const plan = await readNarrativePromptRepairPlan(scope, projectId, "MEM-01");
    expect(plan).toMatchObject({ kind: "unavailable", code: "NARRATIVE_G4_RESUME_EXHAUSTED" });
    expect(mocks.prepareG7).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
  });

  it("dispatches a G4 repair through continuePromptCheckpoint", async () => {
    mocks.prepareG2.mockResolvedValue(gateContext("G4_PRD", [{ gate: "G2_THEME" }, { gate: "G3_INSIGHT" }]));
    const plan = await readNarrativePromptRepairPlan(scope, projectId, "MEM-01");
    if (plan.kind !== "ready") throw new Error("expected ready plan");
    expect(plan.mode).toBe("narrative-g4-continue");
    const result = await repairNarrativePromptPrompts(scope, { projectId,
      expectedLatestAttempt: plan.expectedLatestAttempt, planDigest: plan.planDigest }, "MEM-01");
    expect(result).toEqual({ kind: "started", runId, sourceAttempt: 3 });
    expect(mocks.continue).toHaveBeenCalledWith(scope, { projectId, expectedRunId: runId,
      expectedAttempt: 3, operatorId: "MEM-01", expectedOutputSha256: sha });
  });
});
