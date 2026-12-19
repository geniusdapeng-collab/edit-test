import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createHash } from "node:crypto";
import { ArchiveStore, type StageContext } from "@hyperreality/video-studio";
import { evaluateVideoSystemAutoApproval } from "@hyperreality/video-pipeline";
import type { ProjectLease } from "./archive-host.js";
import { createPreproductionResumeSnapshot } from "./archive-resume.js";
import { prepareNarrativeGateResume, type NarrativeGateResumeContext } from "./narrative-gate-resume-runner.js";

const { acquire, append } = vi.hoisted(() => ({ acquire: vi.fn(), append: vi.fn() }));
vi.mock("./archive-host.js", async importOriginal => ({
  ...await importOriginal<typeof import("./archive-host.js")>(), acquireProjectLease: acquire,
}));
vi.mock("@workloom/base/workdata", () => ({ gatewayAppendOnClient: append }));

let root: string;
const release = vi.fn(), query = vi.fn();
const scope = { workspaceId: "test-workspace", tenantId: "test-tenant" };
const input = { projectId: "P1", expectedRunId: "RUN-1", expectedAttempt: 3, operatorId: "test-owner" };
const stem = "stages/preproduction/attempt-3", outputRef = stem + ".output.json", inputRef = stem + ".input.json";
const projectCreatedAt = "2026-01-01T00:00:00.000Z";
const hash = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const open = () => prepareNarrativeGateResume(scope, input);

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "g2-resume-")));
  vi.stubEnv("HR_WORK_DIR", root);
  vi.stubEnv("ARCHIVE_ENABLED", "1");
  acquire.mockReset();
  release.mockReset();
  append.mockReset().mockResolvedValue({ eventId: "test-event" });
  query.mockReset();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function passedEvidence() {
  return { status: "passed" as const, detail: "fixture", evidenceRef: "fixture" };
}

async function gate(key: string, approved: boolean, dir: string, workDir: string): Promise<Record<string, any>> {
  const report = join(dir, key + ".md");
  const text = (approved ? "通过：" : "退修：") + key + " fixture";
  await writeFile(report, text);
  const sha = hash(text);
  const pass = passedEvidence();
  const { receipt } = evaluateVideoSystemAutoApproval(true, {
    gateKey: key, action: ({ G2_THEME: "theme.confirm", G3_INSIGHT: "insight.confirm", G4_PRD: "prd.confirm",
      G6_PROMPT: "prompt.confirm", G7_FINAL: "preproduction.finalize" } as Record<string, string>)[key]!,
    artifactSha256: sha, factHash: sha, expectedFactHash: sha,
    deterministicChecks: [{ ...pass, id: "fixture", category: approved ? "deterministic" : "policy",
      status: approved ? "passed" : "failed", detail: "fixture gate" }],
    budget: pass, qualification: pass, permission: pass, fence: pass,
    evidenceRefs: [{ id: "gate:" + key, kind: "file", sha256: sha, ref: relative(workDir, report) }],
  });
  return { gate: key, approved, status: approved ? "passed" : "blocked", via: "llm", degraded: false,
    model: "test-model", autoApproval: receipt,
    dispatchEvidence: { invocations: 1, receiptUnverified: false },
    receipts: [{ finishReason: "stop", modelId: "test-model", inputTokens: 1, outputTokens: 1,
      requestHash: sha, responseHash: hash("response:" + key), responseId: "resp-" + key }],
    evidence: [{ path: report, sha256: sha, scope: "complete-text" }] };
}

function portraitNotApplicable() {
  return { gate: "G5_PORTRAIT", approved: true, status: "not_applicable", via: "deterministic",
    degraded: false, evidence: [], basis: "no-characters-or-products" };
}

async function fixture() {
  const store = new ArchiveStore(root, scope.workspaceId, input.projectId);
  const workDir = join(root, "workspaces", scope.workspaceId);
  const gateDir = join(workDir, "gates", input.projectId, "attempt-3");
  await mkdir(gateDir, { recursive: true });
  await store.ensure({ title: "Test", kind: "narrative", createdAt: projectCreatedAt });
  await store.updateLedger("preproduction", { attempt: 3, status: "failed", finishedAt: projectCreatedAt });
  const request = { intent: "叙事主题退修测试", rawIntent: "叙事主题退修测试", isMarketing: false,
    metadata: { brief: { title: "测试" } } };
  const resumeSnapshot = createPreproductionResumeSnapshot({
    scope: { ...scope, projectId: input.projectId, runId: input.expectedRunId },
    projectCreatedAt, request,
  });
  const stageInput = { pipelineKind: "narrative", isMarketing: false, resumeSnapshot };
  await store.writeJsonAtomic(inputRef, { stageId: "preproduction", attempt: 3, input: stageInput,
    startedAt: projectCreatedAt });
  const g2 = await gate("G2_THEME", false, gateDir, workDir);
  const evidence = { schemaVersion: "workloom.preproduction-authority/v1", issuer: "workloom.studio-worker",
    pipelineKind: "narrative", tenantId: scope.tenantId, workspaceId: scope.workspaceId,
    projectId: input.projectId, runId: input.expectedRunId, attempt: 3, gates: [g2] };
  const output = { success: false, degraded: false, productionEvidence: evidence,
    modelCallOutcomes: [{ dispatchOutcome: "verified-complete" }], vendorConfirmations: {} };
  const candidate = { id: "SR-1", created_at: projectCreatedAt, input_ref: inputRef, output_ref: outputRef,
    output_sha256: (await store.writeJsonAtomic(outputRef, output)).sha256,
    error_class: "GATE_REJECTED", error_msg: "G2 rejected" };
  const original = await store.readBytes(outputRef);
  const lease: ProjectLease = { projectId: input.projectId, release,
    withScopedTransaction: fn => fn({ query } as unknown as import("pg").PoolClient) };
  acquire.mockResolvedValue(lease);
  const one = (value: object) => ({ rowCount: 1, rows: [value] });
  query.mockImplementation(async (sql: string, args: string[]) => {
    if (sql.includes("FROM members")) return one({ role: "owner", permissions: {}, plan: "community" });
    if (sql.includes("pg_locks") || sql.includes("pg_advisory_xact_lock")) return one({});
    if (sql.includes("SELECT r.id,r.input_ref")) return one({ ...candidate });
    if (sql.includes("SELECT p.kind")) return one({ kind: "narrative", created_at: projectCreatedAt });
    if (sql.includes("SELECT r.error_class")) return one({ error_class: candidate.error_class, error_msg: candidate.error_msg });
    if (sql.includes("UPDATE production_stage_runs")) {
      expect(args.slice(3, 8)).toEqual([candidate.id, 3, input.expectedRunId, outputRef, candidate.output_sha256]);
      candidate.output_sha256 = args[8]!;
      if (sql.includes("SET status='failed'")) {
        candidate.error_class = args[9]!;
        candidate.error_msg = args[10]!;
      }
      return one({ finished_at: projectCreatedAt });
    }
    throw new Error("unregistered SQL: " + sql.slice(0, 80));
  });
  const bound = (expectedOutputSha256 = candidate.output_sha256) =>
    prepareNarrativeGateResume(scope, { ...input, expectedOutputSha256 });
  const write = async (mutate: (output: Record<string, any>) => void) => {
    const next = structuredClone(output) as Record<string, any>;
    mutate(next);
    candidate.output_sha256 = (await store.writeJsonAtomic(outputRef, next)).sha256;
  };
  const continuationDir = (outputSha256: string) => join(gateDir, "narrative-gate-continuation", outputSha256);
  return { store, workDir, gateDir, lease, candidate, original, stageInput, evidence, output, g2, bound, write, continuationDir };
}

function lineage(saved: NarrativeGateResumeContext) {
  return { gate: "G2_THEME", runId: saved.runId, stageRunId: saved.stageRunId, attempt: saved.attempt,
    sourceOutputSha256: saved.failure.outputSha256, sourceDecisionId: saved.failure.decisionId };
}

describe("narrative G2 gate resume runner", { timeout: 30_000 }, () => {
  it("validates one rejected G2 source and returns an empty predecessor set", async () => {
    const f = await fixture();
    const saved = await f.bound();
    expect(saved.lease).toBe(f.lease);
    expect(saved.kind).toBe("narrative-gate");
    expect(saved.resumeGate).toBe("G2_THEME");
    expect(saved.gates.map(g => g.gate)).toEqual(["G2_THEME"]);
    expect(saved.passedGates).toEqual([]);
    expect(saved.evidence).toEqual(f.evidence);
    expect(saved.failure).toMatchObject({ outputSha256: f.candidate.output_sha256,
      errorClass: "GATE_REJECTED", errorMsg: "G2 rejected" });
    expect(saved.request).toEqual(f.stageInput.resumeSnapshot.request);
    expect(saved.continuationDir).toBe(f.continuationDir(f.candidate.output_sha256));
    expect(saved.runner.currentContext()).toBeNull();
    await expect(readFile(join(saved.continuationDir, "claim.json"), "utf8")).rejects.toThrow();
    await saved.lease.release();
  });

  it("rejects invalid identifiers and a busy lease before reading the archive", async () => {
    for (const patch of [{ expectedRunId: "" }, { expectedAttempt: 0 }, { expectedAttempt: 3.5 }, { projectId: "../" },
      { operatorId: "GUEST" }, { expectedOutputSha256: "f".repeat(63) }]) {
      await expect(prepareNarrativeGateResume(scope, { ...input, ...patch })).rejects.toThrow("G2_RESUME_INPUT");
    }
    expect(acquire).not.toHaveBeenCalled();
    acquire.mockResolvedValue(null);
    await expect(open()).rejects.toThrow("G2_RESUME_BUSY");
    expect(query).not.toHaveBeenCalled();
  });

  it.each(["gate", "approved", "receipt", "artifact-sha", "evidence", "scope", "output"])(
    "rejects tampered %s before claiming", async mode => {
      const f = await fixture(), saved = await open();
      await saved.lease.release();
      release.mockClear();
      if (mode === "gate") await f.write(out => { out.productionEvidence.gates[0].gate = "G3_INSIGHT"; });
      if (mode === "approved") await f.write(out => { out.productionEvidence.gates[0].approved = true; });
      if (mode === "receipt") await f.write(out => { out.productionEvidence.gates[0].autoApproval.outcome = "passed"; });
      if (mode === "artifact-sha") await f.write(out => { out.productionEvidence.gates[0].autoApproval.artifactSha256 = "a".repeat(64); });
      if (mode === "evidence") await f.write(out => { out.productionEvidence.gates[0].evidence[0].sha256 = "a".repeat(64); });
      if (mode === "scope") await f.write(out => { out.productionEvidence.tenantId = "other-tenant"; });
      if (mode === "output") f.candidate.output_sha256 = "a".repeat(64);
      await expect(open()).rejects.toThrow();
      expect(release).toHaveBeenCalledTimes(1);
      expect(append).not.toHaveBeenCalled();
    });

  it("only enters from exactly one G2 rejection; other gate shapes are NOT_GATE", async () => {
    const f = await fixture();
    await f.write(out => { out.productionEvidence.gates.push({ gate: "G3_INSIGHT", approved: true, status: "passed" }); });
    await expect(open()).rejects.toThrow("G2_RESUME_NOT_GATE");
  });

  it("refuses an existing claim", async () => {
    const f = await fixture(), saved = await f.bound();
    await mkdir(saved.continuationDir, { recursive: true });
    await expect(open()).rejects.toThrow("G2_RESUME_ALREADY_CLAIMED");
  });

  it("marks a runner as used so a second runner.run is ALREADY_CLAIMED", async () => {
    const f = await fixture(), saved = await f.bound();
    const fn = vi.fn(async () => { throw new Error("stop after claim"); });
    await expect(saved.runner.run("preproduction", f.stageInput, fn)).rejects.toThrow("stop after claim");
    expect(fn).toHaveBeenCalledTimes(1);
    await expect(saved.runner.run("preproduction", f.stageInput, fn)).rejects.toThrow("ALREADY_CLAIMED");
  });

  it("advances G2 then stops at a later rejected gate, binding supersedes and the new lineage", async () => {
    const f = await fixture(), saved = await f.bound();
    const dir = saved.continuationDir, workDir = f.workDir;
    await saved.runner.run("preproduction", f.stageInput, async () => {
      const g2 = { ...await gate("G2_THEME", true, dir, workDir), supersedesDecisionId: saved.failure.decisionId };
      const g3 = await gate("G3_INSIGHT", false, dir, workDir);
      const out = { success: false, degraded: false,
        narrativeGateContinuation: lineage(saved), modelCallOutcomes: [{ dispatchOutcome: "verified-complete" }],
        productionEvidence: { ...f.evidence, gates: [g2, g3] } };
      return { output: out, outcome: { status: "failed" as const, errorClass: "GATE_REJECTED", errorMsg: "G3 rejected" } };
    });
    expect(f.candidate.output_sha256).not.toBe(hash(f.original!));
    expect(f.candidate.error_class).toBe("GATE_REJECTED");
    const claim = JSON.parse(await readFile(join(dir, "claim.json"), "utf8"));
    expect(claim).toMatchObject({ stageRunId: "SR-1", runId: "RUN-1", attempt: 3, resumeGate: "G2_THEME",
      inputSha256: hash(await readFile(join(f.store.root, inputRef), "utf8")) });
    expect(claim.previousFailure).toMatchObject({ decisionId: saved.failure.decisionId,
      outputSha256: saved.failure.outputSha256 });
    const out = JSON.parse(await readFile(join(f.store.root, outputRef), "utf8"));
    expect(out.productionEvidence.gates.map((g: any) => [g.gate, g.approved])).toEqual([
      ["G2_THEME", true], ["G3_INSIGHT", false]]);
    expect(out.productionEvidence.gates[0].supersedesDecisionId).toBe(saved.failure.decisionId);
    await saved.lease.release();
  });

  it("accepts a G6 prompt-quality rejection without producer receipts after the G2 continuation", async () => {
    const f = await fixture(), saved = await f.bound();
    const dir = saved.continuationDir, workDir = f.workDir;
    await saved.runner.run("preproduction", f.stageInput, async () => {
      const g2 = { ...await gate("G2_THEME", true, dir, workDir), supersedesDecisionId: saved.failure.decisionId };
      const g3 = await gate("G3_INSIGHT", true, dir, workDir);
      const g4 = await gate("G4_PRD", true, dir, workDir);
      const g6 = await gate("G6_PROMPT", false, dir, workDir);
      delete g6.receipts;
      delete g6.dispatchEvidence;
      return { output: { success: false, degraded: false, narrativeGateContinuation: lineage(saved),
        modelCallOutcomes: [{ dispatchOutcome: "verified-complete" }],
        productionEvidence: { ...f.evidence, gates: [g2, g3, g4, g6] } },
      outcome: { status: "failed" as const, errorClass: "GATE_REJECTED", errorMsg: "G6 rejected" } };
    });
    const out = JSON.parse(await readFile(join(f.store.root, outputRef), "utf8"));
    expect(out.productionEvidence.gates.map((g: any) => [g.gate, g.approved])).toEqual([
      ["G2_THEME", true], ["G3_INSIGHT", true], ["G4_PRD", true], ["G6_PROMPT", false]]);
    await saved.lease.release();
  });

  it("commits the full successful gate chain and keeps the same attempt", async () => {
    const f = await fixture(), saved = await f.bound();
    const dir = saved.continuationDir, workDir = f.workDir;
    let writes: Record<string, string> = {};
    await saved.runner.run("preproduction", f.stageInput, async ctx => {
      const g2 = { ...await gate("G2_THEME", true, dir, workDir), supersedesDecisionId: saved.failure.decisionId };
      const g3 = await gate("G3_INSIGHT", true, dir, workDir);
      const g4 = await gate("G4_PRD", true, dir, workDir);
      const g6 = await gate("G6_PROMPT", true, dir, workDir);
      const g7 = await gate("G7_FINAL", true, dir, workDir);
      const prompts = await ctx.writeArtifact(stem + ".prompts.json", { shots: [] });
      const shotlist = await ctx.writeArtifact(stem + ".shotlist.json", { draft: true, shots: [] });
      writes = { prompts: prompts!.sha256, shotlist: shotlist!.sha256 };
      return { output: { success: true, degraded: false, narrativeGateContinuation: lineage(saved),
        modelCallOutcomes: [{ dispatchOutcome: "verified-complete" }],
        promptsRef: stem + ".prompts.json", promptsSha256: prompts!.sha256,
        cliShotlistRef: stem + ".shotlist.json", cliShotlistSha256: shotlist!.sha256,
        productionEvidence: { ...f.evidence, gates: [g2, g3, g4, g6, g7, portraitNotApplicable()] } } };
    });
    expect(writes.prompts).toHaveLength(64);
    const out = JSON.parse(await readFile(join(f.store.root, outputRef), "utf8"));
    expect(out.success).toBe(true);
    expect(out.productionEvidence.gates.map((g: any) => g.gate)).toEqual(
      ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL", "G5_PORTRAIT"]);
    expect(out.narrativeGateContinuation).toEqual(lineage(saved));
    expect(await f.store.readBytes(stem + ".prompts.json")).not.toBeNull();
    expect(await f.store.readBytes(stem + ".shotlist.json")).not.toBeNull();
    await saved.lease.release();
  });

  it("a second G2 rejection is recorded but the one-per-source limit then refuses another claim", async () => {
    const f = await fixture(), saved = await f.bound();
    const dir = saved.continuationDir, workDir = f.workDir;
    await saved.runner.run("preproduction", f.stageInput, async () => {
      const g2 = { ...await gate("G2_THEME", false, dir, workDir), supersedesDecisionId: saved.failure.decisionId };
      return { output: { success: false, degraded: false, narrativeGateContinuation: lineage(saved),
        modelCallOutcomes: [{ dispatchOutcome: "verified-complete" }],
        productionEvidence: { ...f.evidence, gates: [g2] } },
      outcome: { status: "failed" as const, errorClass: "GATE_REJECTED", errorMsg: "G2 rejected again" } };
    });
    await expect(open()).rejects.toThrow("G2_RESUME_RETRY_EXHAUSTED");
    await saved.lease.release();
  });
});
