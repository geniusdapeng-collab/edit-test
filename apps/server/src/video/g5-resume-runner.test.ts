import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { ArchiveStore, type StageContext } from "@hyperreality/video-studio";
import { evaluateVideoSystemAutoApproval } from "@hyperreality/video-pipeline";
import { sha256Json } from "@workloom/pipeline-control";
import type { ProjectLease } from "./archive-host.js";
import { createPreproductionResumeSnapshot } from "./archive-resume.js";
import { canonicalRenderJson, renderSha256 } from "./gen/compiled-request.js";
import { G5_RESUME_STATE_SCHEMA, prepareG5Resume, type G5ResumeContext } from "./g5-resume-runner.js";
import { portraitReuseFixture } from "./portrait-reuse.test-support.js";

const { acquire, append, meta, workerQuery, gateway, finalizeFacts, rows } = vi.hoisted(() => ({
  acquire: vi.fn(), append: vi.fn(), meta: vi.fn(), workerQuery: vi.fn(), gateway: vi.fn(),
  finalizeFacts: vi.fn(), rows: vi.fn(),
}));
vi.mock("./marketing-authority.js", async importOriginal => ({
  ...await importOriginal<typeof import("./marketing-authority.js")>(), finalizeMarketingFacts: finalizeFacts,
}));
vi.mock("./archive-host.js", async importOriginal => ({
  ...await importOriginal<typeof import("./archive-host.js")>(), acquireProjectLease: acquire,
  readProjectMeta: meta, serializeProjectArchive: () => undefined, scopedRows: rows,
}));
vi.mock("@workloom/base/workdata", () => ({ gatewayAppend: gateway, gatewayAppendOnClient: append }));
vi.mock("@workloom/db", () => ({
  getAppPool: () => ({ connect: async () => ({ query: workerQuery, release: vi.fn() }) }),
  getGatewayPool: () => ({}),
}));
vi.mock("@workloom/base/model-router", async original => ({
  ...await original<Record<string, unknown>>(),
  GatewayEventSink: class { recordModelTrace = vi.fn(); recordDegradation = vi.fn(); recordCircuitBreak = vi.fn(); },
}));
vi.mock("../service/llm.js", () => ({ modelPolicyFor: () => undefined }));

let root: string;
const release = vi.fn(), query = vi.fn();
const scope = { workspaceId: "test-workspace", tenantId: "test-tenant" };
const input = { projectId: "P1", expectedRunId: "RUN-1", expectedAttempt: 3, operatorId: "test-owner" };
const stem = "stages/preproduction/attempt-3", outputRef = stem + ".output.json", inputRef = stem + ".input.json";
const projectCreatedAt = "2026-01-01T00:00:00.000Z";
const hash = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const open = () => prepareG5Resume(scope, input);

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "g5-resume-")));
  vi.stubEnv("HR_WORK_DIR", root);
  vi.stubEnv("ARCHIVE_ENABLED", "1");
  acquire.mockReset(); release.mockReset(); append.mockReset().mockResolvedValue({ eventId: "test-event" });
  query.mockReset(); meta.mockReset(); workerQuery.mockReset(); gateway.mockReset(); rows.mockReset();
  workerQuery.mockResolvedValue({ rowCount: 1, rows: [] });
  gateway.mockResolvedValue({ eventId: "test-event" });
  finalizeFacts.mockReset();
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

async function gate(key: string, approved: boolean, dir: string, workDir: string, content?: string): Promise<Record<string, any>> {
  const report = join(dir, key + ".md");
  const text = content ?? (approved ? "通过：" : "退修：") + key + " fixture";
  await writeFile(report, text);
  const sha = hash(text);
  const pass = { status: "passed" as const, detail: "fixture", evidenceRef: "fixture" };
  const { receipt } = evaluateVideoSystemAutoApproval(true, {
    gateKey: key, action: ({ G1_DOSSIER: "dossier.confirm", G2_THEME: "theme.confirm", G3_INSIGHT: "insight.confirm",
      G4_PRD: "prd.confirm", G5_PORTRAIT: "portrait.confirm", G6_PROMPT: "prompt.confirm",
      G7_FINAL: "preproduction.finalize" } as Record<string, string>)[key]!,
    artifactSha256: sha, factHash: sha, expectedFactHash: sha,
    deterministicChecks: [{ ...pass, id: "fixture", category: approved ? "deterministic" : "deterministic",
      status: approved ? "passed" : "failed", detail: "fixture gate" }],
    budget: pass, qualification: pass, permission: pass, fence: pass,
    evidenceRefs: [{ id: "gate:" + key, kind: "file", sha256: sha, ref: relative(workDir, report) }],
  });
  return { gate: key, approved, status: approved ? "passed" : "failed", via: "llm", degraded: false,
    model: "test-model", autoApproval: receipt, dispatchEvidence: { invocations: 1, receiptUnverified: false },
    receipts: [{ finishReason: "stop", modelId: "test-model", inputTokens: 1, outputTokens: 1,
      requestHash: sha, responseHash: hash("response:" + key), responseId: "resp-" + key }],
    evidence: [{ path: report, sha256: sha, scope: "complete-text" }] };
}

async function fixture(kind: "narrative" | "marketing" = "narrative") {
  const marketingKind = kind === "marketing";
  const store = new ArchiveStore(root, scope.workspaceId, input.projectId, kind);
  const workDir = join(root, "workspaces", scope.workspaceId);
  const gateDir = join(workDir, "gates", input.projectId, "attempt-3");
  await mkdir(gateDir, { recursive: true });
  await store.ensure({ title: "Test", kind, createdAt: projectCreatedAt });
  await store.updateLedger("preproduction", { attempt: 3, status: "failed", finishedAt: projectCreatedAt });
  const request = { intent: "叙事 G5 续验测试", rawIntent: "叙事 G5 续验测试", isMarketing: marketingKind,
    metadata: { brief: { title: "测试" } } };
  const resumeSnapshot = createPreproductionResumeSnapshot({
    scope: { ...scope, projectId: input.projectId, runId: input.expectedRunId },
    projectCreatedAt, request,
  });
  const stageInput = { pipelineKind: kind, isMarketing: marketingKind, resumeSnapshot };
  await store.writeJsonAtomic(inputRef, { stageId: "preproduction", attempt: 3, input: stageInput,
    startedAt: projectCreatedAt });
  const gates: Array<Record<string, any>> = [];
  let g1Content: string | undefined;
  let marketingState: Record<string, any> | undefined;
  if (marketingKind) {
    const mscope = { tenantId: scope.tenantId, workspaceId: scope.workspaceId, projectId: input.projectId,
      runId: input.expectedRunId, attempt: 3 };
    const raw = { A1: { identity: { name: "本次商品", specs: { 功率: "1 W" } }, images: [] }, A2: { reviews: [] }, A3: { competitors: [] } };
    const sourceId = `SRC-${renderSha256(`https://source.example.com/final\n${"a".repeat(64)}`).slice(0, 24)}`;
    g1Content = JSON.stringify({ facts: { schemaVersion: "workloom.marketing-facts/v1",
      issuer: "workloom.marketing-authority", scope: mscope,
      stages: [{ stage: "A1", review: { score: 88, issues: [], suggestions: [] } }, { stage: "A2" }, { stage: "A3" }],
      restrictions: ["未提供评价", "未提供竞品"], sources: [1], optionalValue: null } });
    marketingState = {
      g1Content, raw, prefix: "stages/preproduction/attempt-3.marketing",
      storeRoot: join(store.root, "stages/preproduction/attempt-3.marketing-dossier"), root: store.root,
      bundle: { scope: mscope, rawSha256: renderSha256(canonicalRenderJson(raw)), rawByAgent: structuredClone(raw),
        productQuery: { name: "本次商品" },
        sources: [{ sourceId, finalUrl: "https://source.example.com/final", textSha256: "a".repeat(64) }],
        stages: [{ stage: "A1", sourceIds: [sourceId], facts: { stage: "A1", status: "source_bound",
          payload: structuredClone(raw.A1), claims: [{ stage: "A1", status: "source-bound",
            pointer: "/identity/specs/功率", value: "1 W", sourceId, textSha256: "a".repeat(64) }] } }] },
    };
    gates.push(await gate("G1_DOSSIER", true, gateDir, workDir, g1Content));
  }
  for (const key of ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"]) {
    gates.push(await gate(key, true, gateDir, workDir));
  }
  const g5 = await gate("G5_PORTRAIT", false, gateDir, workDir);
  gates.push(g5);
  const shots = [{ shotId: "S01", duration: 5, prompt: "01.【场景】窗边桌面。", fields: { scene: "窗边桌面" } }];
  const state: Record<string, any> = {
    schemaVersion: G5_RESUME_STATE_SCHEMA, projectId: input.projectId, runId: input.expectedRunId,
    attempt: 3, gate: "G5_PORTRAIT", gateProofSha256: sha256Json(g5),
    gateArtifactSha256: g5.autoApproval.artifactSha256, shots, prompts: shots,
    stages: { portraitStudio: { status: "skipped", reason: "no-characters-or-products" },
      scriptEngine: { report: { characters_count: 0 } } },
    confirmations: { creativeTheme: { approved: true } },
    ...(marketingState ? { marketing: marketingState } : {}),
  };
  const evidence = { schemaVersion: "workloom.preproduction-authority/v1", issuer: "workloom.studio-worker",
    pipelineKind: kind, tenantId: scope.tenantId, workspaceId: scope.workspaceId,
    projectId: input.projectId, runId: input.expectedRunId, attempt: 3, gates };
  const output: Record<string, any> = { success: false, degraded: false, productionEvidence: evidence,
    modelCallOutcomes: [{ dispatchOutcome: "verified-complete" }], vendorConfirmations: {},
    g5ResumeState: state, g5ResumeStateSha256: sha256Json(state) };
  const candidate = { id: "SR-1", created_at: projectCreatedAt, input_ref: inputRef, output_ref: outputRef,
    output_sha256: (await store.writeJsonAtomic(outputRef, output)).sha256,
    error_class: "GATE_REJECTED", error_msg: marketingKind ? "G5 marketing rejected" : "G5 rejected" };
  const original = await store.readBytes(outputRef);
  const lease: ProjectLease = { projectId: input.projectId, release,
    withScopedTransaction: fn => fn({ query } as unknown as import("pg").PoolClient) };
  acquire.mockResolvedValue(lease);
  const one = (value: object) => ({ rowCount: 1, rows: [value] });
  query.mockImplementation(async (sql: string, args: string[]) => {
    if (sql.includes("FROM members")) return one({ role: "owner", permissions: {}, plan: "community" });
    if (sql.includes("pg_locks") || sql.includes("pg_advisory_xact_lock")) return one({});
    if (sql.includes("SELECT r.id,r.input_ref")) return one({ ...candidate });
    if (sql.includes("SELECT p.kind")) return one({ kind, created_at: projectCreatedAt });
    if (sql.includes("SELECT r.error_class")) return one({ error_class: candidate.error_class, error_msg: candidate.error_msg });
    if (sql.includes("UPDATE production_stage_runs")) {
      expect(args.slice(3, 8)).toEqual([candidate.id, 3, input.expectedRunId, outputRef, candidate.output_sha256]);
      candidate.output_sha256 = args[8]!;
      if (sql.includes("SET status='failed'")) { candidate.error_class = args[9]!; candidate.error_msg = args[10]!; }
      return one({ finished_at: projectCreatedAt });
    }
    throw new Error("unregistered SQL: " + sql.slice(0, 80));
  });
  const bound = (expectedOutputSha256 = candidate.output_sha256) =>
    prepareG5Resume(scope, { ...input, expectedOutputSha256 });
  const write = async (mutate: (output: Record<string, any>) => void) => {
    const next = structuredClone(output) as Record<string, any>;
    mutate(next);
    candidate.output_sha256 = (await store.writeJsonAtomic(outputRef, next)).sha256;
  };
  const continuation = (saved: G5ResumeContext) => ({
    gate: "G5_PORTRAIT", runId: saved.runId, stageRunId: saved.stageRunId, attempt: saved.attempt,
    sourceOutputSha256: saved.failure.outputSha256, sourceDecisionId: saved.failure.decisionId, serial: 1, limit: 1,
  });
  return { store, workDir, gateDir, lease, candidate, original, stageInput, evidence, output, gates, g5, shots,
    state, bound, write, continuation };
}

describe("G5 portrait gate resume runner", { timeout: 30_000 }, () => {
  it("accepts a validated G5 rejection source and binds the snapshot and predecessor gates", async () => {
    const f = await fixture(), saved = await f.bound();
    expect(saved.kind).toBe("g5-portrait");
    expect(saved.resumeGate).toBe("G5_PORTRAIT");
    expect(saved.pipelineKind).toBe("narrative");
    expect(saved.gates.map(g => g.gate)).toEqual(["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL", "G5_PORTRAIT"]);
    expect(saved.passedGates.map(g => g.gate)).toEqual(["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"]);
    expect(saved.shots).toEqual(f.shots);
    expect(saved.stages.portraitStudio).toMatchObject({ status: "skipped" });
    expect(saved.failure.decisionId).toBe(f.g5.autoApproval.evidenceDigest);
    expect(saved.continuationDir).toBe(join(f.gateDir, "g5-continuation", f.candidate.output_sha256));
    expect(saved.lease).toBe(f.lease);
    await saved.lease.release();
  });

  it("rejects a source whose last gate is not a G5 rejection", async () => {
    const f = await fixture();
    await f.write(out => { out.productionEvidence.gates = out.productionEvidence.gates.slice(0, 5); });
    await expect(open()).rejects.toThrow("G5_RESUME_NOT_GATE");
  });

  it("rejects a changed predecessor gate proof", async () => {
    const f = await fixture();
    await f.write(out => { out.productionEvidence.gates[1].autoApproval.artifactSha256 = "a".repeat(64); });
    await expect(open()).rejects.toThrow();
  });

  it("rejects a changed G5 decision receipt", async () => {
    const f = await fixture();
    await f.write(out => { out.productionEvidence.gates[5].autoApproval.artifactSha256 = "a".repeat(64); });
    await expect(open()).rejects.toThrow();
  });

  it("rejects a tampered state snapshot, digest or gate-proof binding", async () => {
    for (const mutate of [
      (out: Record<string, any>) => { out.g5ResumeState.shots[0].prompt = "already changed"; },
      (out: Record<string, any>) => { out.g5ResumeStateSha256 = "a".repeat(64); },
      (out: Record<string, any>) => { out.g5ResumeState.gateProofSha256 = "a".repeat(64);
        out.g5ResumeStateSha256 = sha256Json(out.g5ResumeState); },
      (out: Record<string, any>) => { delete out.g5ResumeState; },
    ]) {
      const f = await fixture();
      await f.write(mutate);
      await expect(open()).rejects.toThrow();
    }
  });

  it("refuses a second G5 attempt on the same source once a continuation exists", async () => {
    const f = await fixture();
    await f.write(out => { out.g5Continuation = { gate: "G5_PORTRAIT" }; });
    await expect(open()).rejects.toThrow("G5_RESUME_RETRY_EXHAUSTED");
  });

  it("commits a successful G5-only recheck with unchanged passed gates and handoff artifacts", async () => {
    const f = await fixture(), saved = await f.bound();
    await saved.runner.run("preproduction", {} as never, async ctx => {
      const g5 = await gate("G5_PORTRAIT", true, saved.continuationDir, f.workDir);
      g5.supersedesDecisionId = saved.failure.decisionId;
      const prompts = (await ctx.writeArtifact(stem + ".prompts.json", { shots: f.shots }))!;
      const shotlist = (await ctx.writeArtifact(stem + ".shotlist.json", { shots: f.shots }))!;
      return { output: { success: true, degraded: false,
        productionEvidence: { ...f.evidence, gates: [...saved.gates.slice(0, 5), g5] },
        g5Continuation: f.continuation(saved),
        promptsRef: stem + ".prompts.json", promptsSha256: prompts.sha256,
        cliShotlistRef: stem + ".shotlist.json", cliShotlistSha256: shotlist.sha256,
      } };
    });
    const out = JSON.parse(await readFile(join(f.store.root, outputRef), "utf8"));
    expect(out.success).toBe(true);
    expect(out.g5Continuation).toMatchObject({ gate: "G5_PORTRAIT", serial: 1, limit: 1 });
    expect(out.productionEvidence.gates.map((g: any) => g.gate)).toEqual(
      ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL", "G5_PORTRAIT"]);
    expect(await readFile(join(f.store.root, stem + ".prompts.json"), "utf8")).toContain("S01");
  });

  it("commits a repeated G5 rejection and refuses another claim", async () => {
    const f = await fixture(), saved = await f.bound();
    await saved.runner.run("preproduction", {} as never, async () => {
      const g5 = await gate("G5_PORTRAIT", false, saved.continuationDir, f.workDir);
      g5.supersedesDecisionId = saved.failure.decisionId;
      return { output: { success: false, degraded: false,
        productionEvidence: { ...f.evidence, gates: [...saved.gates.slice(0, 5), g5] },
        g5Continuation: f.continuation(saved) },
      outcome: { status: "failed" as const, errorClass: "GATE_REJECTED", errorMsg: "G5 still rejected" } };
    });
    await expect(open()).rejects.toThrow("G5_RESUME_RETRY_EXHAUSTED");
    expect(f.candidate.error_class).toBe("GATE_REJECTED");
  });
});

describe("G5 resume through the actual studio worker", () => {
  it("continues a validated same-attempt G5 rejection through continuePromptCheckpoint to done", async () => {
    const f = await fixture();
    for (const [name, value] of Object.entries({
      LLM_PROVIDER: "deepseek", LLM_BASE_URL: "http://g5-offline.invalid/v1", LLM_API_KEY: "fixture-only",
      LLM_MODEL: "deepseek-flash", LLM_FORCE_MODEL: "deepseek-flash", HR_PRODUCER: "review",
      HR_DEFER_RENDER: "1", HR_PORTRAIT_ENABLED: "0",
      BUNDLES_ROOT: resolve(import.meta.dirname, "../../../../bundles"),
    })) vi.stubEnv(name, value);
    meta.mockResolvedValue({ kind: "narrative", title: "Test", createdAt: projectCreatedAt });
    const worker = await import("./studio-worker.js");
    const resumed = await worker.continuePromptCheckpoint(scope, { ...input,
      expectedOutputSha256: f.candidate.output_sha256 });
    expect(resumed).toEqual({ kind: "resumed", runId: "RUN-1", attempt: 3, stage: "preproduction" });
    await vi.waitFor(() => expect(worker.getRun("RUN-1", scope.workspaceId)?.finishedAt).not.toBeNull(),
      { timeout: 30000, interval: 15 });
    const entry = worker.getRun("RUN-1", scope.workspaceId)!;
    expect(entry.status, String(entry.error)).toBe("finished");
    const out = JSON.parse(await readFile(join(f.store.root, outputRef), "utf8"));
    expect(out.success).toBe(true);
    expect(out.g5Continuation).toMatchObject({ gate: "G5_PORTRAIT", serial: 1, limit: 1,
      sourceDecisionId: f.g5.autoApproval.evidenceDigest });
    expect(out.productionEvidence.gates.slice(0, 5)).toEqual(f.gates.slice(0, 5));
    expect(out.productionEvidence.gates[5]).toMatchObject({ gate: "G5_PORTRAIT", approved: true,
      status: "not_applicable", supersedesDecisionId: f.g5.autoApproval.evidenceDigest });
    expect(out.promptsRef).toBe(stem + ".prompts.json");
    expect(out.cliShotlistRef).toBe(stem + ".shotlist.json");
    expect(out.marketingFactsRef).toBeUndefined();
    expect(out.stageEvents.map((event: { gate: string }) => event.gate)).toEqual(["G5_PORTRAIT"]);
  }, 60_000);
});

describe("G5 portrait gate resume runner — marketing", () => {
  it("accepts a marketing G5 rejection while preserving its G1 gate and G1-bound facts", async () => {
    const f = await fixture("marketing"), saved = await f.bound();
    expect(saved.pipelineKind).toBe("marketing");
    expect(saved.gates.map(g => g.gate)).toEqual(
      ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL", "G5_PORTRAIT"]);
    expect(saved.passedGates.map(g => g.gate)).toEqual(
      ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"]);
    expect(saved.marketing?.prefix).toBe("stages/preproduction/attempt-3.marketing");
    await saved.lease.release();
  });

  it("rejects marketing snapshot binding changes to the G1 content or facts scope", async () => {
    const a = await fixture("marketing");
    await a.write(out => { out.g5ResumeState.marketing.g1Content = out.g5ResumeState.marketing.g1Content + " "; });
    await expect(open()).rejects.toThrow();
    const b = await fixture("marketing");
    await b.write(out => { out.g5ResumeState.marketing.bundle.scope.attempt = 4; });
    await expect(open()).rejects.toThrow();
  });
});

describe("G5 resume through the actual studio worker — marketing", () => {
  it("continues a validated marketing G5 source to done without re-running G1–G7", async () => {
    const f = await fixture("marketing");
    for (const [name, value] of Object.entries({
      LLM_PROVIDER: "deepseek", LLM_BASE_URL: "http://g5-offline.invalid/v1", LLM_API_KEY: "fixture-only",
      LLM_MODEL: "deepseek-flash", LLM_FORCE_MODEL: "deepseek-flash", HR_PRODUCER: "review",
      HR_DEFER_RENDER: "1", HR_PORTRAIT_ENABLED: "0",
      BUNDLES_ROOT: resolve(import.meta.dirname, "../../../../bundles"),
    })) vi.stubEnv(name, value);
    finalizeFacts.mockResolvedValue({ ref: "stages/preproduction/attempt-3.marketing-facts.json",
      sha256: "b".repeat(64) });
    meta.mockResolvedValue({ kind: "marketing", title: "Test", createdAt: projectCreatedAt });
    vi.resetModules();
    const worker = await import("./studio-worker.js");
    const resumed = await worker.continuePromptCheckpoint(scope, { ...input,
      expectedOutputSha256: f.candidate.output_sha256 });
    expect(resumed).toEqual({ kind: "resumed", runId: "RUN-1", attempt: 3, stage: "preproduction" });
    await vi.waitFor(() => expect(worker.getRun("RUN-1", scope.workspaceId)?.finishedAt).not.toBeNull(),
      { timeout: 30000, interval: 15 });
    const entry = worker.getRun("RUN-1", scope.workspaceId)!;
    expect(entry.status, String(entry.error)).toBe("finished");
    const out = JSON.parse(await readFile(join(f.store.root, outputRef), "utf8"));
    expect(out.success).toBe(true);
    expect(out.marketingFactsRef).toBe("stages/preproduction/attempt-3.marketing-facts.json");
    expect(out.productionEvidence.gates.slice(0, 6)).toEqual(f.gates.slice(0, 6));
    expect(out.productionEvidence.gates[6]).toMatchObject({ gate: "G5_PORTRAIT", approved: true,
      supersedesDecisionId: f.g5.autoApproval.evidenceDigest });
    expect(out.stageEvents.map((event: { gate: string }) => event.gate)).toEqual(["G5_PORTRAIT"]);
    expect(finalizeFacts).toHaveBeenCalledTimes(1);
  }, 60_000);
});

describe("G5 prompt repair plan", () => {
  for (const kind of ["narrative", "marketing"] as const) {
    it(`returns a ready G5 plan for a verified ${kind} source and preserves the claimed digest`, async () => {
      const f = await fixture(kind);
      const { readG5PromptRepairPlan, repairG5PromptPrompts } = await import("./g5-prompt-repair.js");
      rows.mockResolvedValue([{ id: f.candidate.id, attempt: 3, run_id: input.expectedRunId,
        status: "failed", error_class: "GATE_REJECTED", output_sha256: f.candidate.output_sha256,
        finished_at: projectCreatedAt }]);
      const plan = await readG5PromptRepairPlan(scope, input.projectId, input.operatorId, kind);
      expect(plan).toMatchObject({ kind: "ready", pipelineKind: kind, mode: "narrative-g5-continue",
        expectedLatestAttempt: 3, sourceRunId: input.expectedRunId, sourceOutputSha256: f.candidate.output_sha256,
        retainedShotCount: 1, authoringFields: [],
        retainedGates: kind === "marketing"
          ? ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"]
          : ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"] });
      expect(await repairG5PromptPrompts(scope, { projectId: input.projectId,
        expectedLatestAttempt: 3, planDigest: "a".repeat(64) }, input.operatorId, kind))
        .toEqual({ kind: "stale", message: "检查后来源或 G5 续验计划已变化，未启动续验；请重新检查。" });
      if (kind === "narrative") {
        const { readNarrativePromptRepairPlan } = await import("./narrative-prompt-repair.js");
        expect(await readNarrativePromptRepairPlan(scope, input.projectId, input.operatorId))
          .toMatchObject({ kind: "ready", pipelineKind: "narrative", mode: "narrative-g5-continue" });
      }
    });
  }

  it("does not claim a non-G5 source", async () => {
    const f = await fixture();
    await f.write(out => { out.productionEvidence.gates = out.productionEvidence.gates.slice(0, 5); });
    const { readG5PromptRepairPlan, repairG5PromptPrompts } = await import("./g5-prompt-repair.js");
    rows.mockResolvedValue([{ id: f.candidate.id, attempt: 3, run_id: input.expectedRunId,
      status: "failed", error_class: "GATE_REJECTED", output_sha256: f.candidate.output_sha256,
      finished_at: projectCreatedAt }]);
    expect(await readG5PromptRepairPlan(scope, input.projectId, input.operatorId, "narrative")).toBeNull();
  });

  it("maps an already-consumed G5 source to the exhausted plan code", async () => {
    const f = await fixture();
    await f.write(out => { out.g5Continuation = { gate: "G5_PORTRAIT" }; });
    const { readG5PromptRepairPlan } = await import("./g5-prompt-repair.js");
    rows.mockResolvedValue([{ id: f.candidate.id, attempt: 3, run_id: input.expectedRunId,
      status: "failed", error_class: "GATE_REJECTED", output_sha256: f.candidate.output_sha256,
      finished_at: projectCreatedAt }]);
    expect(await readG5PromptRepairPlan(scope, input.projectId, input.operatorId, "narrative"))
      .toMatchObject({ kind: "unavailable", code: "NARRATIVE_G5_RESUME_EXHAUSTED" });
  });
});

describe("G5 resume current portrait manifest and copied bytes", () => {
  it("accepts the same verified manifest and rejects changed copy bytes before claiming", async () => {
    const f = await fixture();
    const reuse = portraitReuseFixture(f.workDir, input.projectId);
    await f.write(out => { out.g5ResumeState.stages.portraitStudio = reuse.stage;
      out.g5ResumeStateSha256 = sha256Json(out.g5ResumeState); });
    vi.stubEnv("HR_PORTRAIT_REUSE_MANIFEST", reuse.manifestPath);
    vi.stubEnv("HR_REAL_PORTRAIT_MANIFEST_SHA256", undefined);
    const saved = await f.bound();
    expect(saved.shots).toHaveLength(1);
    await saved.lease.release();
    await writeFile(reuse.outputs.front!.path, "tampered portrait bytes");
    await expect(open()).rejects.toThrow("G5_RESUME_PORTRAIT_UNVERIFIED");
  });

  it("rejects a changed manifest file before claiming", async () => {
    const f = await fixture();
    const reuse = portraitReuseFixture(f.workDir, input.projectId);
    await f.write(out => { out.g5ResumeState.stages.portraitStudio = reuse.stage;
      out.g5ResumeStateSha256 = sha256Json(out.g5ResumeState); });
    vi.stubEnv("HR_PORTRAIT_REUSE_MANIFEST", reuse.manifestPath);
    vi.stubEnv("HR_REAL_PORTRAIT_MANIFEST_SHA256", undefined);
    await writeFile(reuse.manifestPath, reuse.manifest ? JSON.stringify({ ...reuse.manifest, changed: true }) : "{}");
    await expect(open()).rejects.toThrow("G5_RESUME_PORTRAIT_UNVERIFIED");
  });
});
