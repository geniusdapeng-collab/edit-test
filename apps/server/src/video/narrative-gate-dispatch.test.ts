import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  meta: vi.fn(), g6: vi.fn(), g2: vi.fn(), g7: vi.fn(), release: vi.fn(),
}));
vi.mock("./archive-host.js", async original => ({
  ...await original<Record<string, unknown>>(), readProjectMeta: mocks.meta,
}));
vi.mock("./g6-resume-runner.js", async original => ({
  ...await original<Record<string, unknown>>(), prepareG6Resume: mocks.g6,
}));
vi.mock("./narrative-gate-resume-runner.js", async original => ({
  ...await original<Record<string, unknown>>(), prepareNarrativeGateResume: mocks.g2,
}));
vi.mock("./g7-resume-runner.js", async original => ({
  ...await original<Record<string, unknown>>(), prepareG7Resume: mocks.g7,
}));

import { continuePromptCheckpoint } from "./studio-worker.js";

const scope = { tenantId: "test-tenant", workspaceId: "test-workspace" };
const input = { projectId: "P1", expectedRunId: "RUN-1", expectedAttempt: 3, operatorId: "test-owner" };
const sha = "a".repeat(64);

function g2Context(over: Record<string, unknown> = {}) {
  return {
    kind: "narrative-gate", resumeGate: "G2_THEME", projectId: "P1", runId: "RUN-1", attempt: 3,
    stageRunId: "SR-1", lease: { projectId: "P1", release: mocks.release },
    request: { intent: "叙事主题退修", rawIntent: "叙事主题退修", isMarketing: false, metadata: {} },
    failure: { outputSha256: sha, decisionId: "g2-evidence-digest" },
    gates: [], passedGates: [], ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.meta.mockResolvedValue({ kind: "narrative", createdAt: "2026-01-01T00:00:00.000Z" });
  mocks.release.mockResolvedValue(undefined);
  mocks.g7.mockRejectedValue(new Error("G7_RESUME_GATES"));
});

describe("continuePromptCheckpoint narrative dispatch", () => {
  it("uses the G2 adapter after a G6 checkpoint miss, with source-bound refusal", async () => {
    mocks.g6.mockRejectedValueOnce(new Error("G6_RESUME_GATES"));
    mocks.g2.mockResolvedValueOnce(g2Context());
    await expect(continuePromptCheckpoint(scope, { ...input, expectedOutputSha256: "b".repeat(64) }))
      .rejects.toThrow("G2_RESUME_SOURCE_UNBOUND");
    expect(mocks.g6).toHaveBeenCalledTimes(1);
    expect(mocks.g2).toHaveBeenCalledExactlyOnceWith(scope, { ...input, expectedOutputSha256: "b".repeat(64) });
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it("does not let a non-G2 source turn an existing G6 error into a G2 attempt", async () => {
    mocks.g6.mockRejectedValueOnce(new Error("G6_RESUME_GATES"));
    mocks.g2.mockRejectedValueOnce(new Error("G2_RESUME_NOT_GATE"));
    await expect(continuePromptCheckpoint(scope, input)).rejects.toThrow("G6_RESUME_GATES");
    expect(mocks.g2).toHaveBeenCalledTimes(1);
  });

  it("keeps the original G6 path untouched and never probes G2 when G6 prepares", async () => {
    mocks.g6.mockResolvedValueOnce({ projectId: "P1", runId: "RUN-other", attempt: 3,
      lease: { projectId: "P1", release: mocks.release } });
    await expect(continuePromptCheckpoint(scope, input)).rejects.toThrow("G6_RESUME_BINDING_CHANGED");
    expect(mocks.g6).toHaveBeenCalledTimes(1);
    expect(mocks.g2).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it("does not hide an unrelated G6 failure behind a G2 attempt", async () => {
    mocks.g6.mockRejectedValueOnce(new Error("unexpected database failure"));
    await expect(continuePromptCheckpoint(scope, input)).rejects.toThrow("unexpected database failure");
    expect(mocks.g2).not.toHaveBeenCalled();
  });

  it("surfaces the G2 exhausted limit instead of reinterpretation", async () => {
    mocks.g6.mockRejectedValueOnce(new Error("G6_RESUME_GATES"));
    mocks.g2.mockRejectedValueOnce(new Error("G2_RESUME_RETRY_EXHAUSTED"));
    await expect(continuePromptCheckpoint(scope, input)).rejects.toThrow("G2_RESUME_RETRY_EXHAUSTED");
  });
});

describe("continuePromptCheckpoint G3/G4 dispatch", () => {
  it.each([["G3_INSIGHT", "G3"], ["G4_PRD", "G4"]] as const)(
    "routes a %s narrative source through the generalized gate adapter", async (resumeGate, short) => {
      mocks.g6.mockRejectedValueOnce(new Error("G6_RESUME_GATES"));
      mocks.g2.mockResolvedValueOnce(g2Context({ resumeGate,
        gates: [{ gate: "G2_THEME" }, { gate: resumeGate }], passedGates: [{ gate: "G2_THEME" }] }));
      await expect(continuePromptCheckpoint(scope, { ...input, expectedOutputSha256: "b".repeat(64) }))
        .rejects.toThrow(`${short}_RESUME_SOURCE_UNBOUND`);
      expect(mocks.g2).toHaveBeenCalledTimes(1);
      expect(mocks.release).toHaveBeenCalledTimes(1);
    });
});

describe("continuePromptCheckpoint G7 fallback", () => {
  it("uses the G7-only adapter after G6 and gate shapes both miss", async () => {
    mocks.g6.mockRejectedValueOnce(new Error("G6_RESUME_GATES"));
    mocks.g2.mockRejectedValueOnce(new Error("G2_RESUME_NOT_GATE"));
    mocks.g7.mockResolvedValueOnce({ resumeGate: "G7_FINAL", projectId: "P1", runId: "RUN-other", attempt: 3,
      lease: { projectId: "P1", release: mocks.release } });
    await expect(continuePromptCheckpoint(scope, input)).rejects.toThrow("G7_RESUME_BINDING_CHANGED");
    expect(mocks.g7).toHaveBeenCalledTimes(1);
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });
});
