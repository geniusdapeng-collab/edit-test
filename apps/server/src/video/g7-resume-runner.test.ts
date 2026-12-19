import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { ArchiveStore } from "@hyperreality/video-studio";
import type { ProjectLease } from "./archive-host.js";
import { rejectedG7Fixture } from "./g7-resume.test-support.js";
import { prepareG7Resume, NARRATIVE_G7_RESUME_LIMIT, type G7ResumeContext } from "./g7-resume-runner.js";
import type { StageContext } from "@hyperreality/video-studio";
import { evaluateVideoSystemAutoApproval } from "@hyperreality/video-pipeline";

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
const hash = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const open = () => prepareG7Resume(scope, input);
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "g7-resume-")));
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

function receiptFor(reportPath: string, reportSha: string, workDir: string, approved: boolean) {
  const passed = { status: "passed" as const, detail: "fixture", evidenceRef: "fixture" };
  return evaluateVideoSystemAutoApproval(true, {
    gateKey: "G7_FINAL", action: "preproduction.finalize",
    artifactSha256: reportSha, factHash: reportSha, expectedFactHash: reportSha,
    deterministicChecks: [{ ...passed, id: "fixture", category: "deterministic" as const,
      status: approved ? "passed" as const : "failed" as const, detail: "fixture G7" }],
    budget: passed, qualification: passed, permission: passed, fence: passed,
    evidenceRefs: [{ id: "gate:G7_FINAL", kind: "file", sha256: reportSha, ref: relativeRef(workDir, reportPath) }],
  }).receipt;
}
function relativeRef(workDir: string, file: string) {
  return file.slice(workDir.length + 1);
}

async function fixture() {
  const f = await rejectedG7Fixture(root);
  const store = new ArchiveStore(root, scope.workspaceId, input.projectId);
  const stageInput = JSON.parse(await readFile(f.stage.path, "utf8")).input;
  const lease: ProjectLease = { projectId: input.projectId, release,
    withScopedTransaction: fn => fn({ query } as unknown as import("pg").PoolClient) };
  acquire.mockResolvedValue(lease);
  await store.ensure({ title: "Test", kind: "narrative", createdAt: f.projectCreatedAt });
  await store.updateLedger("preproduction", { attempt: 3, status: "failed", finishedAt: f.projectCreatedAt });
  const candidate = { id: "SR-1", created_at: f.projectCreatedAt, input_ref: inputRef, output_ref: outputRef,
    output_sha256: (await store.writeJsonAtomic(outputRef, f.output)).sha256, error_class: "GATE_REJECTED", error_msg: "G7" };
  const original = await store.readBytes(outputRef);
  const dir = join(f.gateDir, "g7-continuation", candidate.output_sha256);
  const one = (value: object) => ({ rowCount: 1, rows: [value] });
  query.mockImplementation(async (sql: string, args: string[]) => {
    if (sql.includes("FROM members")) return one({ role: "owner", permissions: {}, plan: "community" });
    if (sql.includes("pg_locks") || sql.includes("pg_advisory_xact_lock")) return one({});
    if (sql.includes("SELECT r.id,r.input_ref")) return one({ ...candidate });
    if (sql.includes("SELECT p.kind")) return one({ kind: "narrative", created_at: f.projectCreatedAt });
    if (sql.includes("SELECT r.error_class")) return one({ error_class: candidate.error_class, error_msg: candidate.error_msg });
    if (sql.includes("UPDATE production_stage_runs")) {
      expect(args.slice(3, 8)).toEqual([candidate.id, 3, input.expectedRunId, outputRef, candidate.output_sha256]);
      candidate.output_sha256 = args[8]!;
      if (sql.includes("SET status='failed'")) {
        candidate.error_class = args[9]!;
        candidate.error_msg = args[10]!;
      }
      return one({ finished_at: f.projectCreatedAt });
    }
    throw new Error("unregistered SQL: " + sql.slice(0, 80));
  });
  const bound = (expectedOutputSha256 = candidate.output_sha256) =>
    prepareG7Resume(scope, { ...input, expectedOutputSha256 });
  const write = async (mutate: (output: Record<string, any>) => void) => {
    const output = structuredClone(f.output) as Record<string, any>;
    mutate(output);
    candidate.output_sha256 = (await store.writeJsonAtomic(outputRef, output)).sha256;
  };
  const continuation = (saved: G7ResumeContext, serial = 1) => ({
    gate: "G7_FINAL", runId: saved.runId, stageRunId: saved.stageRunId, attempt: saved.attempt,
    sourceOutputSha256: saved.failure.outputSha256, sourceDecisionId: saved.failure.decisionId,
    serial, limit: saved.resumeLimit,
  });
  const g7Gate = async (saved: G7ResumeContext, approved: boolean) => {
    const dir = saved.continuationDir;
    const name = approved ? "G7 终审通过：fixture" : "G7 终审拒：fixture";
    const reportPath = join(dir, "G7_FINAL.md");
    await writeFile(reportPath, name);
    const reportSha = hash(name);
    const eligibilityPath = join(dir, "render-eligibility.json");
    const report = { schemaVersion: "workloom.video-render-eligibility/v2", projectId: saved.projectId,
      runId: saved.runId, attempt: saved.attempt, g6DecisionId: saved.g6.decisionId,
      promptContracts: saved.g6.promptContract, current: approved, eligible: approved,
      reasons: approved ? [] : ["G7_FIXTURE_REJECT"] };
    const text = JSON.stringify(report);
    await writeFile(eligibilityPath, text);
    const sha = hash(text);
    return { gate: "G7_FINAL", approved, status: approved ? "passed" : "failed",
      via: "deterministic", degraded: false, model: null,
      autoApproval: receiptFor(reportPath, reportSha, f.args().workDir, approved),
      evidence: [{ path: eligibilityPath, sha256: sha, scope: "complete-text" }],
      promptContract: saved.g6.promptContract,
      renderEligibility: { schemaVersion: "workloom.video-render-eligibility/v2", eligible: approved,
        path: eligibilityPath, sha256: sha, reasons: approved ? [] : ["G7_FIXTURE_REJECT"] } };
  };
  const passed = async (saved: G7ResumeContext, ctx: StageContext) => {
    const g7 = await g7Gate(saved, true);
    const g5 = { gate: "G5_PORTRAIT", status: "passed", approved: true, via: "archive-reuse-acceptance",
      degraded: false, archiveReuse: f.portraitProof, evidence: f.portraitEvidence };
    const promptsRef = stem + ".prompts.json", cliShotlistRef = stem + ".shotlist.json";
    const a = await ctx.writeArtifact(promptsRef, { shots: saved.shots });
    const b = await ctx.writeArtifact(cliShotlistRef, { draft: true, shots: saved.shots });
    return { output: { success: true, finalContinuation: continuation(saved), promptsRef,
      promptsSha256: a!.sha256, cliShotlistRef, cliShotlistSha256: b!.sha256,
      productionEvidence: { ...f.output.productionEvidence, gates: [...f.previous, saved.g6, g7, g5] } } };
  };
  const rejected = async (saved: G7ResumeContext) => {
    const g7 = await g7Gate(saved, false);
    return { output: { success: false, finalContinuation: continuation(saved),
      productionEvidence: { ...f.output.productionEvidence, gates: [...f.previous, saved.g6, g7] } },
    outcome: { status: "failed" as const, errorClass: "GATE_REJECTED", errorMsg: "G7 again" } };
  };
  return { ...f, store, lease, candidate, original, stageInput, dir, bound, write, g7Gate, passed, rejected };
}

describe("narrative G7 resume runner", { timeout: 30_000 }, () => {
  it("accepts only a G6-passed, G7-rejected source and releases on every read-only path", async () => {
    const f = await fixture(), saved = await f.bound();
    expect(saved).toMatchObject({ resumeGate: "G7_FINAL", resumeSerial: 1, resumeLimit: NARRATIVE_G7_RESUME_LIMIT,
      attempt: 3, runId: "RUN-1", stageRunId: "SR-1" });
    expect(saved.gates.map(gate => gate.gate)).toEqual(["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"]);
    expect(saved.shots.map(shot => shot.shotId)).toEqual(["S1", "S2", "S3"]);
    expect(saved.failure.outputSha256).toBe(f.candidate.output_sha256);
    expect(saved.failure.decisionId).toBe((f.g7.autoApproval as { evidenceDigest: string }).evidenceDigest);
    expect(saved.continuationDir).toBe(join(f.gateDir, "g7-continuation", f.candidate.output_sha256));
    await saved.lease.release();
    await expect(f.bound("a".repeat(64))).rejects.toThrow("G7_RESUME_STALE");
    acquire.mockResolvedValueOnce(null);
    await expect(open()).rejects.toThrow("G7_RESUME_BUSY");
  });

  it("rejects a source whose G6 is not passed, and never accepts the G6-rejection shape", async () => {
    const f = await fixture();
    await f.write(output => { output.productionEvidence.gates[3] = { ...output.productionEvidence.gates[3], approved: false, status: "failed" }; });
    await expect(f.bound()).rejects.toThrow(/G7_RESUME_(G6_STATE|GATES|G6_QUALITY)/);
    await f.write(output => { output.productionEvidence.gates.pop(); });
    await expect(f.bound()).rejects.toThrow("G7_RESUME_GATES");
  });

  it("never runs the G6 reviewer again; G7 success keeps the G6 proof byte-identical and commits G5→done", async () => {
    const f = await fixture(), saved = await f.bound();
    const result = await saved.runner.run("preproduction", f.stageInput, ctx => f.passed(saved, ctx));
    expect(result).toMatchObject({ success: true });
    const out = await f.store.readJson(outputRef) as Record<string, any>;
    expect(out.finalContinuation).toEqual({
      gate: "G7_FINAL", runId: "RUN-1", stageRunId: "SR-1", attempt: 3,
      sourceOutputSha256: saved.failure.outputSha256, sourceDecisionId: saved.failure.decisionId, serial: 1, limit: 1,
    });
    expect(out.productionEvidence.gates.map((g: { gate: string }) => g.gate))
      .toEqual(["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL", "G5_PORTRAIT"]);
    expect(out.productionEvidence.gates[3]).toEqual(saved.g6);
    expect(await f.store.readBytes(stem + ".failed-" + saved.failure.outputSha256 + ".output.json")).toEqual(f.original);
    expect((await f.store.readManifest())!.ledger.preproduction).toMatchObject({ status: "done", attempt: 3 });
    expect(await f.store.readBytes(stem + ".prompts.json")).not.toBeNull();
    expect(await f.store.readBytes(stem + ".shotlist.json")).not.toBeNull();
    expect(await f.store.readBytes(outputRef)).not.toEqual(f.original);
    expect(f.options.fetchImpl).not.toHaveBeenCalled();
    await expect(f.bound()).rejects.toThrow(/^G7_RESUME_/);
    await saved.lease.release();
  });

  it("records a second G7 rejection under its lineage and exhausts the single allowed re-review", async () => {
    const f = await fixture(), saved = await f.bound();
    await expect(saved.runner.run("preproduction", f.stageInput, () => f.rejected(saved))).resolves.toMatchObject({ success: false });
    const after = await f.store.readJson(outputRef) as Record<string, any>;
    expect(after.finalContinuation).toMatchObject({ serial: 1, limit: 1, sourceOutputSha256: saved.failure.outputSha256 });
    expect(after.productionEvidence.gates.map((g: { gate: string }) => g.gate))
      .toEqual(["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"]);
    expect(after.productionEvidence.gates[3]).toEqual(saved.g6);
    expect(await f.store.readBytes(stem + ".failed-" + saved.failure.outputSha256 + ".output.json")).toEqual(f.original);
    expect((await f.store.readManifest())!.ledger.preproduction).toMatchObject({ status: "failed", attempt: 3 });
    await expect(f.bound()).rejects.toThrow("G7_RESUME_RETRY_EXHAUSTED");
    await saved.lease.release();
  });

  it.each(["G6 contract", "G6 status", "G6 quality decision", "reviewed snapshot", "reviewed receipt", "G7 eligibility", "G7 prompt contract"])(
    "rejects a tampered %s before any claim", async mode => {
      const f = await fixture();
      if (mode === "reviewed snapshot") {
        const receipt = f.g6.promptReviewedCheckpoint as { path: string };
        const bytes = await readFile(receipt.path, "utf8");
        await writeFile(receipt.path, bytes.replace('"shots":[', '"shots":[{"tampered":true},'));
      } else if (mode === "reviewed receipt") {
        f.g6.promptReviewedCheckpoint = { ...(f.g6.promptReviewedCheckpoint as object), sha256: "0".repeat(64) };
        await f.write(output => { output.productionEvidence.gates[3] = f.g6; });
      } else {
        await f.write(output => {
          const g6 = output.productionEvidence.gates[3], g7 = output.productionEvidence.gates[4];
          if (mode === "G6 contract") g6.promptContract[0].promptSha256 = "0".repeat(64);
          if (mode === "G6 status") g6.approved = false;
          if (mode === "G6 quality decision") g6.promptQuality.decisionId = "PQ-other";
          if (mode === "G7 eligibility") g7.renderEligibility.eligible = true;
          if (mode === "G7 prompt contract") g7.promptContract = [];
        });
      }
      await expect(f.bound()).rejects.toThrow(/G7_RESUME_|G6_CHECKPOINT_REVIEWED_/);
      expect(release).toHaveBeenCalledTimes(1);
      expect(append).not.toHaveBeenCalled();
    });

  it.each(["already claimed", "claimed after run"])("refuses a duplicate %s", async mode => {
    const f = await fixture(), saved = await f.bound();
    if (mode === "already claimed") await mkdir(saved.continuationDir, { recursive: true });
    else {
      await saved.runner.run("preproduction", f.stageInput, ctx => f.passed(saved, ctx));
    }
    await expect(saved.runner.run("preproduction", f.stageInput, ctx => f.passed(saved, ctx)))
      .rejects.toThrow(mode === "already claimed" ? "G7_RESUME_ALREADY_CLAIMED" : "G7_RESUME_ALREADY_CLAIMED");
    await saved.lease.release();
  });
});
