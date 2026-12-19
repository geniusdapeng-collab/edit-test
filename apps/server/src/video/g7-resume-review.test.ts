/** Real worker + G7-only review adapter. SQL/lease/vendor boundaries are isolated. */
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ArchiveStore, type ApprovalCallback, type StageContext } from "@hyperreality/video-studio";
import { rejectedG7Fixture } from "./g7-resume.test-support.js";
import type { G7ResumeContext } from "./g7-resume-runner.js";
import type { PreproductionResumeRequest } from "./archive-resume.js";
import { reviewRecoveredFinalPackage } from "./g6-resume-review.js";
import { renderSha256 } from "./gen/compiled-request.js";

const mock = vi.hoisted(() => ({
  prepare: vi.fn(), release: vi.fn(), query: vi.fn(), claim: vi.fn(), acquire: vi.fn(),
  vendor: vi.fn(), gateway: vi.fn(), approve: vi.fn(), attach: vi.fn(),
}));
vi.mock("./g7-resume-runner.js", () => ({ prepareG7Resume: mock.prepare }));
vi.mock("@workloom/db", () => ({
  getAppPool: () => ({ connect: async () => ({ query: mock.query, release: vi.fn() }) }),
  getGatewayPool: () => ({}),
}));
vi.mock("@workloom/base/workdata", async original => ({
  ...await original<Record<string, unknown>>(), gatewayAppend: mock.gateway, gatewayAppendOnClient: mock.approve,
}));
vi.mock("@workloom/base/model-router", async original => ({
  ...await original<Record<string, unknown>>(),
  GatewayEventSink: class {
    recordModelTrace = vi.fn();
    recordDegradation = vi.fn();
    recordCircuitBreak = vi.fn();
  },
}));
vi.mock("../service/llm.js", () => ({ modelPolicyFor: () => undefined }));
vi.mock("./archive-host.js", async original => ({
  ...await original<Record<string, unknown>>(),
  acquireProjectLease: mock.acquire, makeLedgerWriter: mock.claim, serializeProjectArchive: () => undefined,
  readProjectMeta: async () => ({ kind: "narrative", title: "离线回归", createdAt: "2026-01-01T00:00:00.000Z" }),
}));

type Row = Record<string, unknown>;
const scope = { tenantId: "test-tenant", workspaceId: "test-workspace" };
const input = { projectId: "P1", expectedRunId: "RUN-1", expectedAttempt: 3, operatorId: "test-owner" };
let worker: typeof import("./studio-worker.js");
let root: string;
let fixture: Awaited<ReturnType<typeof rejectedG7Fixture>>;
let requested: PreproductionResumeRequest;
let seq = 0;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "g7-actual-worker-")));
  for (const [name, value] of Object.entries({
    HR_WORK_DIR: root, BUNDLES_ROOT: resolve(import.meta.dirname, "../../../../bundles"),
    HR_PORTRAIT_ENABLED: "1", ARCHIVE_ENABLED: "1", HR_PRODUCER: "review", HR_DEFER_RENDER: "1",
    PROMPT_CONTRACT_V2: "enforce", PIPELINE_SYSTEM_AUTO_APPROVAL: "enforce", VM_PRODUCER_RETRY: "2",
    LLM_PROVIDER: "deepseek", LLM_BASE_URL: "http://g7-offline.invalid/v1",
    LLM_API_KEY: "fixture-only", LLM_MODEL: "deepseek-flash", LLM_FORCE_MODEL: "deepseek-flash",
  })) vi.stubEnv(name, value);
  fixture = await rejectedG7Fixture(root);
  const store = new ArchiveStore(root, scope.workspaceId, input.projectId);
  await store.ensure({ title: "Test", kind: "narrative", createdAt: fixture.projectCreatedAt });
  await store.updateLedger("preproduction", { attempt: 3, status: "failed", finishedAt: fixture.projectCreatedAt });
  requested = JSON.parse(await readFile(fixture.stage.path, "utf8")).input.resumeSnapshot.request as PreproductionResumeRequest;
  worker = await import("./studio-worker.js");
}, 60_000);
afterAll(async () => {
  vi.unstubAllEnvs();
  if (root) await rm(root, { recursive: true, force: true });
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("PIPELINE_SYSTEM_AUTO_APPROVAL", "enforce");
  vi.stubEnv("HR_PRODUCER_FALLBACK_APPROVE", "0");
  mock.query.mockResolvedValue({ rowCount: 1, rows: [] });
  mock.release.mockReset().mockResolvedValue(undefined);
  mock.approve.mockResolvedValue({ eventId: "EV-fixture" });
  mock.gateway.mockResolvedValue({ eventId: "EV-fixture" });
});

async function setup() {
  const request = structuredClone(requested);
  Object.assign(request.metadata.brief as Row, { aspectRatio: "16:9", productionRequirements: {
    resolution: "480p", frameRate: 24, titleCard: false,
  } });
  const contracts = (fixture.g6.promptQuality.evidence.contracts as Row[]).map(item => item.contract);
  const shotContracts = fixture.shots.map((source, i) => ({ contract: contracts[i], source }));
  const hash = "c".repeat(64);
  const dir = join(fixture.gateDir, "g7-continuation", "review-" + (++seq));
  const captured: Row[] = [], writes = new Map<string, unknown>();
  const ctx: StageContext = {
    stageId: "preproduction", attempt: 3, log: vi.fn(), heartbeat: vi.fn(),
    async writeArtifact(ref, value) {
      writes.set(ref, value);
      const data = Buffer.from(JSON.stringify(value));
      return { sha256: renderSha256(data), bytes: data.length, truncated: false };
    },
  };
  const run = vi.fn<G7ResumeContext["runner"]["run"]>(async (_stage, body, fn) => {
    const envelope = typeof body === "function" ? body(ctx) : body;
    expect(envelope.resumeSnapshot).toMatchObject({ scope: { ...scope, runId: "RUN-1", projectId: "P1" } });
    const result = await fn(ctx);
    captured.push(result.output);
    return result.output;
  });
  const context = {
    resumeGate: "G7_FINAL" as const, lease: { projectId: input.projectId, release: mock.release,
      withScopedTransaction: vi.fn() }, projectId: "P1", runId: "RUN-1", attempt: 3,
    stageRunId: "SR-1", request, shots: fixture.shots, gates: [...fixture.previous, fixture.g6, fixture.g7],
    g6: fixture.g6, g7: fixture.g7, evidence: fixture.output.productionEvidence,
    previousOutput: fixture.output, promptQuality: { schemaVersion: "workloom.video-prompt-quality/v2",
      mode: "enforce", status: "passed", g6Eligible: true, renderEligible: false,
      decision: { id: fixture.g6.decisionId }, shotContracts } as G7ResumeContext["promptQuality"],
    portraitCount: fixture.copies.character.angles.length,
    failure: { errorClass: "GATE_REJECTED", errorMsg: "G7", decisionId: hash, outputSha256: "b".repeat(64) },
    continuationDir: dir, resumeSerial: 1, resumeLimit: 1, runner: { run, currentContext: () => ctx },
  } as unknown as G7ResumeContext;
  mock.prepare.mockResolvedValue(context);
  return { context, run, captured, writes, ctx, dir, request };
}

describe("G7-only review adapter", () => {
  it("calls only G7 and never the G6 reviewer, and exposes a successful reviewed package", async () => {
    const { context } = await setup();
    const gates: string[] = [];
    const result = await reviewRecoveredFinalPackage(context, async request => {
      gates.push(request.gate);
      return { approved: true };
    });
    expect(gates).toEqual(["G7_FINAL"]);
    expect(result).toMatchObject({ success: true, resumed: true,
      stages: { pipelineGuard: { pass: true }, portraitStudio: { completedPortraits: 10, reusedPortraits: 10,
        generatedPortraits: 0, pendingPortraits: 0 } } });
  });

  it.each(["G7_FINAL"])("stops at a rejected or fatal %s without handing off", async gate => {
    const { context, captured } = await setup();
    const review = vi.fn<ApprovalCallback>(async request => request.gate === gate
      ? { approved: false } : { approved: true });
    const result = await reviewRecoveredFinalPackage(context, review);
    expect(result).toMatchObject({ success: false, resumed: true });
    expect(result).not.toHaveProperty("shots");
    expect(review).toHaveBeenCalledTimes(1);
    expect(captured).toEqual([]);
  });

  it.each(["prompt", "fields", "order", "count"])("rejects %s drift made by the G7 handler", async key => {
    const { context } = await setup();
    await expect(reviewRecoveredFinalPackage(context, async request => {
      const shots = request.structuredArtifact as Row[];
      if (key === "prompt") shots[0]!.prompt = "changed";
      if (key === "fields") (shots[0]!.fields as Row).scene = "changed";
      if (key === "order") shots.reverse();
      if (key === "count") shots.pop();
      return { approved: true };
    })).rejects.toThrow("G7_RESUME_G7_DRIFT");
  });
});

describe("actual studio worker wiring", () => {
  it("seeds passed G2-G4-G6, runs only G7, then G5 archive reuse and both handoff artifacts → finished", async () => {
    const { context, run, captured, writes } = await setup();
    const receipt = await worker.continueG7Review(scope, input);
    expect(mock.prepare).toHaveBeenCalledWith(scope, input);
    expect(receipt).toEqual({ kind: "resumed", runId: "RUN-1", attempt: 3, stage: "preproduction" });
    await vi.waitFor(() => expect(worker.getRun("RUN-1", scope.workspaceId)?.finishedAt).toBeTruthy(),
      { timeout: 30000, interval: 15 });
    const entry = worker.getRun("RUN-1", scope.workspaceId)!;
    expect(entry.status, String(entry.error)).toBe("finished");
    expect(run).toHaveBeenCalledTimes(1);
    expect(captured).toHaveLength(1);
    const result = captured[0]!;
    expect(result).toMatchObject({ success: true, resumed: true, finalContinuation: {
      gate: "G7_FINAL", runId: "RUN-1", stageRunId: "SR-1", attempt: 3, serial: 1, limit: 1,
      sourceDecisionId: context.failure.decisionId,
    } });
    const evidence = result.productionEvidence as { gates: Row[] };
    expect(evidence.gates.map(g => g.gate))
      .toEqual(["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL", "G5_PORTRAIT"]);
    expect(evidence.gates[3]).toEqual(fixture.g6);
    expect(evidence.gates[4]).toMatchObject({ gate: "G7_FINAL", approved: true, renderEligibility: { eligible: true },
      finalReviewResume: { serial: 1, limit: 1, sourceDecisionId: context.failure.decisionId } });
    expect(evidence.gates[5]).toMatchObject({ gate: "G5_PORTRAIT", approved: true, archiveReuse: fixture.portraitProof });
    expect([...writes.keys()].sort()).toEqual([
      "stages/preproduction/attempt-3.prompts.json", "stages/preproduction/attempt-3.shotlist.json",
    ]);
    expect(fixture.options.fetchImpl).not.toHaveBeenCalled();
    expect(mock.release).toHaveBeenCalledTimes(1);
  }, 45_000);

  it.each(["project", "run", "attempt", "lease"])("rejects a stale %s binding before acknowledging", async fault => {
    const { context, run } = await setup();
    if (fault === "project") context.projectId = "P-other";
    if (fault === "run") context.runId = "RUN-other";
    if (fault === "attempt") context.attempt++;
    if (fault === "lease") context.lease.projectId = "P-other";
    await expect(worker.continueG7Review(scope, input)).rejects.toThrow("G7_RESUME_BINDING_CHANGED");
    expect(mock.release).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
  }, 30_000);
});
