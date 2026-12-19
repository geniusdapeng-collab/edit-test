import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createHash } from "node:crypto";
import { evaluateVideoSystemAutoApproval } from "@hyperreality/video-pipeline";
import { ArchiveStore, type StageContext } from "@hyperreality/video-studio";
import type { ProjectLease } from "./archive-host.js";
import { rejectedG6Fixture } from "./g6-resume.test-support.js";
import { prepareG6Resume, type G6ResumeContext } from "./g6-resume-runner.js";
import { evaluatePromptPackage, promptContractSummary, writePromptQualityEvidence } from "./prompt-quality-gate.js";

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
const open = () => prepareG6Resume(scope, input);
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "g6-resume-")));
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

async function fixture() {
  const f = await rejectedG6Fixture(root);
  const store = new ArchiveStore(root, scope.workspaceId, input.projectId);
  const stageInput = JSON.parse(await readFile(f.stage.path, "utf8")).input;
  const lease: ProjectLease = { projectId: input.projectId, release,
    withScopedTransaction: fn => fn({ query } as unknown as import("pg").PoolClient) };
  acquire.mockResolvedValue(lease);
  await store.ensure({ title: "Test", kind: "narrative", createdAt: f.projectCreatedAt });
  await store.updateLedger("preproduction", { attempt: 3, status: "failed", finishedAt: f.projectCreatedAt });
  const candidate = { id: "SR-1", created_at: f.projectCreatedAt, input_ref: inputRef, output_ref: outputRef,
    output_sha256: (await store.writeJsonAtomic(outputRef, f.output)).sha256, error_class: "GATE_REJECTED", error_msg: "G6" };
  const original = await store.readBytes(outputRef);
  const dir = join(dirname(f.g6.promptCheckpoint.path), "g6-continuation");
  const local = async (name: string) => JSON.parse(await readFile(join(dir, name), "utf8"));
  const one = (value: object) => ({ rowCount: 1, rows: [value] });
  query.mockImplementation(async (sql: string, args: string[]) => {
    if (sql.includes("FROM members")) return one({ role: "owner", permissions: {}, plan: "community" });
    if (sql.includes("pg_locks") || sql.includes("pg_advisory_xact_lock")) return one({});
    if (sql.includes("SELECT r.id,r.input_ref")) return one({ ...candidate });
    if (sql.includes("SELECT p.kind")) return one({ kind: "narrative", created_at: f.projectCreatedAt });
    if (sql.includes("SELECT r.error_class")) return one({ error_class: candidate.error_class, error_msg: candidate.error_msg });
    if (sql.includes("UPDATE production_stage_runs")) {
      expect(args.slice(3, 8)).toEqual([candidate.id, 3, input.expectedRunId, outputRef, candidate.output_sha256]);
      if (sql.includes("SET status='failed'")) {
        candidate.output_sha256 = args[8]!;
        candidate.error_class = args[9]!;
        candidate.error_msg = args[10]!;
      }
      return one({ finished_at: f.projectCreatedAt });
    }
    throw new Error("unregistered SQL");
  });
  const passed = async (ctx: StageContext, source?: G6ResumeContext) => {
    const target = source?.continuationDir ?? dir;
    const decisionId = source?.failure.decisionId ?? f.g6.decisionId;
    const promptsRef = stem + ".prompts.json", cliShotlistRef = stem + ".shotlist.json";
    const shots = source?.shots ?? f.drafts;
    const a = await ctx.writeArtifact(promptsRef, { shots });
    const b = await ctx.writeArtifact(cliShotlistRef, { draft: true, shots });
    const g6 = { ...f.gate("G6_PROMPT", true, target), supersedesDecisionId: decisionId, promptCheckpoint: f.g6.promptCheckpoint,
      promptQuality: { g6Eligible: true } };
    const g7 = { ...f.gate("G7_FINAL", true, target), renderEligibility: { eligible: true } };
    const g5 = { gate: "G5_PORTRAIT", status: "passed", approved: true, via: "archive-reuse-acceptance",
      degraded: false, archiveReuse: f.portraitProof, evidence: f.portraitEvidence };
    return { output: { success: true, promptsRef, promptsSha256: a!.sha256, cliShotlistRef, cliShotlistSha256: b!.sha256,
      productionEvidence: { ...f.output.productionEvidence, gates: [...f.previous, g6, g7, g5] },
      promptContinuation: { runId: input.expectedRunId, stageRunId: candidate.id, attempt: ctx.attempt,
        sourceOutputSha256: candidate.output_sha256, sourceDecisionId: decisionId } } };
  };
  const rejected = async (saved: G6ResumeContext, scene: string) => {
    const shots = structuredClone(saved.shots);
    shots[0]!.fields.scene = scene;
    const quality = await evaluatePromptPackage({ mode: "enforce", projectId: saved.projectId, runId: saved.runId,
      stageRunId: saved.runId + ":g6", revision: saved.attempt, maxFinalPromptChars: 3000, reviewer: null,
      shots: shots.map((source, index) => ({ source, compile: saved.cards.compileOptions[index]! })) });
    expect(quality.decision.status).toBe("rejected");
    const proof = writePromptQualityEvidence(join(saved.continuationDir, "prompt-quality"), quality);
    const gate = { ...f.gate("G6_PROMPT", false, saved.continuationDir),
      promptCheckpoint: saved.cards.checkpoint, supersedesDecisionId: saved.failure.decisionId, decisionId: quality.decision.id,
      promptContract: promptContractSummary(proof.contracts.map(e => e.contract)),
      promptQuality: { decisionId: quality.decision.id, mode: "enforce", status: quality.status, g6Eligible: false, evidence: proof },
      evidence: [...proof.contracts, { path: proof.decisionPath, sha256: proof.sha256.decision },
        { path: proof.semanticReportPath, sha256: proof.sha256.semanticReport }]
        .map(({ path, sha256 }) => ({ path, sha256, scope: "complete-text" })) };
    const old = saved.previousOutput.vendorConfirmations as typeof f.output.vendorConfirmations;
    const output = { success: false, resumed: true, degraded: false, modelCallOutcomes: [{ dispatchOutcome: "verified-complete" }],
      productionEvidence: { ...f.output.productionEvidence, gates: [...f.previous, gate] },
      vendorConfirmations: { ...structuredClone(old), priorPrompts: old.prompts, prompts: { ...old.prompts, reason: scene } },
      promptContinuation: { runId: saved.runId, stageRunId: saved.stageRunId, attempt: saved.attempt,
        sourceOutputSha256: saved.failure.outputSha256, sourceDecisionId: saved.failure.decisionId } };
    return { output, outcome: { status: "failed" as const, errorClass: "GATE_REJECTED", errorMsg: "G6 " + scene } };
  };
  const bound = (expectedOutputSha256 = candidate.output_sha256) => prepareG6Resume(scope, { ...input, expectedOutputSha256 });
  return { ...f, store, dir, local, lease, candidate, original, stageInput, passed, rejected, bound };
}

describe("bound G6 stage runner", { timeout: 30_000 }, () => {
  it("rejects unsigned identifiers and an occupied lease before reading anything", async () => {
    for (const patch of [{ expectedRunId: "" }, { expectedAttempt: 0 }, { expectedAttempt: 3.5 }, { projectId: "../" },
      { expectedAttempt: Number.MAX_SAFE_INTEGER + 1 }, { operatorId: "GUEST" },
      { expectedOutputSha256: "f".repeat(63) }, { expectedOutputSha256: "../" }]) {
      await expect(prepareG6Resume(scope, { ...input, ...patch })).rejects.toThrow("G6_RESUME_INPUT");
    }
    expect(acquire).not.toHaveBeenCalled();
    acquire.mockResolvedValue(null);
    await expect(open()).rejects.toThrow("BUSY");
    expect(query).not.toHaveBeenCalled();
  });
  it("recovers original cards and predecessor evidence, owns one execution and backs up prior bytes before CAS", async () => {
    const f = await fixture(), saved = await open();
    const { runner } = saved;
    expect(saved.lease).toBe(f.lease);
    expect(saved.request).toEqual(f.stageInput.resumeSnapshot.request);
    expect(saved.failure).toMatchObject({ decisionId: f.g6.decisionId, outputSha256: f.candidate.output_sha256 });
    expect(saved.shots.map(s => s.shotId)).toEqual(["S1", "S2", "S3"]);
    expect(saved.cards.compileOptions.map(o => o.assets!.length)).toEqual([0, 10, 10]);
    expect(saved.gates).toEqual(f.output.productionEvidence.gates);
    expect(runner.currentContext()).toBeNull();
    let stale: StageContext | undefined;
    const run = runner.run("preproduction", f.stageInput, async ctx => {
      stale = ctx;
      expect(ctx).toBe(runner.currentContext());
      await ctx.log("info", "test");
      await ctx.heartbeat({ attempt: 500 });
      return f.passed(ctx);
    });
    await expect(runner.run("preproduction", f.stageInput, f.passed)).rejects.toThrow("ALREADY_CLAIMED");
    await expect(run).resolves.toMatchObject({ success: true });
    expect((await f.store.readEvents())[0]).toMatchObject({ kind: "stage.heartbeat", attempt: 3 });
    expect(runner.currentContext()).toBeNull();
    await expect(stale!.writeArtifact(stem + ".shotlist.json", {})).rejects.toThrow();
    expect(await f.store.readBytes(stem + ".failed-" + f.candidate.output_sha256 + ".output.json")).toEqual(f.original);
    expect(await f.store.readJson(outputRef)).toMatchObject({ success: true });
    expect(await f.local("claim.json")).toMatchObject({ stageRunId: "SR-1", runId: "RUN-1", attempt: 3 });
    expect(append).toHaveBeenCalledTimes(2);
    expect(f.options.fetchImpl).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    await saved.lease.release();
  });
  it.each(["source", "project", "manifest", "pending", "G2", "receipt", "consent", "crash", "old partial"])(
    "prevents execution and releases on %s drift", async mode => {
      const f = await fixture();
      if (mode === "source") f.candidate.output_sha256 = "a".repeat(64);
      if (mode === "project") f.candidate.created_at = "2026-04-01T00:00:00Z";
      if (mode === "manifest") await f.store.updateLedger("preproduction", { attempt: 4, status: "failed", finishedAt: null });
      if (mode === "pending") await f.store.writeJsonAtomic(stem + ".meta.json", { errorClass: "RECEIPT_UNVERIFIED" });
      if (mode === "G2") await writeFile(f.previous[0]!.evidence[0]!.path, "changed");
      if (mode === "receipt") {
        f.previous[0]!.dispatchEvidence.receiptUnverified = true;
        f.candidate.output_sha256 = (await f.store.writeJsonAtomic(outputRef, f.output)).sha256;
      }
      if (mode === "consent") vi.stubEnv("HR_REAL_PORTRAIT_MANIFEST_SHA256", "0".repeat(64));
      if (mode === "crash") await mkdir(f.dir);
      if (mode === "old partial") await f.store.writeJsonAtomic(stem + ".prompts.json", { partial: true });
      await expect(open()).rejects.toThrow();
      expect(release).toHaveBeenCalledTimes(1);
      expect(append).not.toHaveBeenCalled();
    });
  it.each(["lease", "input", "drift", "wrong stage"])("checks %s again before entering the callback", async mode => {
    const f = await fixture(), saved = await open();
    if (mode === "lease") query.mockResolvedValueOnce({ rowCount: 0, rows: [] });
    if (mode === "drift") await writeFile(f.g6.promptCheckpoint.path, "{}");
    if (mode === "input") f.stageInput.resumeSnapshot.request.intent = "changed";
    const fn = vi.fn(f.passed);
    await expect(saved.runner.run(mode === "wrong stage" ? "render" : "preproduction", f.stageInput, fn)).rejects.toThrow();
    expect(fn).not.toHaveBeenCalled();
    expect(await f.store.readBytes(outputRef)).toEqual(f.original);
    await saved.lease.release();
  });
  it("advances two verified rejections under the original attempt, then commits only the final handoff", async () => {
    const f = await fixture(), initial = await f.bound();
    const checkpoint = await readFile(f.g6.promptCheckpoint.path), originalDigest = initial.failure.outputSha256;
    const first = "清晨薄雾散开。", second = "Dawn above the ridge. 🌄";
    await initial.runner.run("preproduction", f.stageInput, () => f.rejected(initial, first));
    await initial.lease.release();
    const firstDigest = f.candidate.output_sha256, firstBytes = await f.store.readBytes(outputRef);
    expect(firstDigest).not.toBe(originalDigest);
    expect(firstBytes).not.toEqual(f.original);
    expect(await f.store.readBytes(stem + ".failed-" + originalDigest + ".output.json")).toEqual(f.original);
    expect(await f.store.readBytes(stem + ".prompts.json")).toBeNull();
    expect(await f.store.readBytes(stem + ".shotlist.json")).toBeNull();
    await expect(open()).rejects.toThrow("SOURCE_UNBOUND");
    await expect(f.bound(originalDigest)).rejects.toThrow("STALE");
    const next = await f.bound();
    expect(next.failure).toMatchObject({ outputSha256: firstDigest, errorMsg: "G6 " + first });
    expect(next.shots[0]!.fields.scene).toBe(first);
    expect(next.cards.originalShots).toEqual(f.drafts);
    expect(next.gates.slice(0, 3)).toEqual(f.previous);
    expect(next.continuationDir).toBe(join(f.dir, "reviews", firstDigest));
    await next.runner.run("preproduction", f.stageInput, () => f.rejected(next, second));
    await next.lease.release();
    const secondDigest = f.candidate.output_sha256, secondBytes = await f.store.readBytes(outputRef);
    expect(secondDigest).not.toBe(firstDigest);
    expect(await f.store.readBytes(stem + ".failed-" + firstDigest + ".output.json")).toEqual(firstBytes);
    await expect(f.bound(firstDigest)).rejects.toThrow("STALE");
    const last = await f.bound();
    expect(last.shots[0]!.fields.scene).toBe(second);
    expect(last.shots[0]!.prompt).toContain(second);
    expect(last.cards.checkpoint).toEqual(f.g6.promptCheckpoint);
    expect(last.cards.originalShots).toEqual(f.drafts);
    expect(last.gates[3]!.supersedesDecisionId).toBe(next.failure.decisionId);
    expect(last.continuationDir).toBe(join(f.dir, "reviews", secondDigest));
    await expect(last.runner.run("preproduction", f.stageInput, ctx => f.passed(ctx, last))).resolves.toMatchObject({ success: true });
    await last.lease.release();
    expect(await f.store.readBytes(stem + ".failed-" + secondDigest + ".output.json")).toEqual(secondBytes);
    expect(await f.store.readJson(stem + ".prompts.json")).toEqual({ shots: last.shots });
    expect(await readFile(f.g6.promptCheckpoint.path)).toEqual(checkpoint);
    expect((await f.store.readManifest())!.ledger.preproduction).toMatchObject({ status: "done", attempt: 3 });
    expect(append).toHaveBeenCalledTimes(6);
    expect(f.options.fetchImpl).not.toHaveBeenCalled();
  });
  it("preserves all prior evidence and refuses an orphan, altered claim, result, backup or superseded proof", async () => {
    const f = await fixture(), first = await open();
    await first.runner.run("preproduction", f.stageInput, () => f.rejected(first, "薄雾散开"));
    await first.lease.release();
    const prefix = join(f.store.root, stem + ".failed-" + first.failure.outputSha256);
    const canonical = await f.store.readBytes(outputRef);
    for (const filename of [join(f.dir, "claim.json"), join(f.dir, "result.json"), join(f.dir, "failure.json"),
      prefix + ".receipt.json", f.semantic.path, join(f.dir, "prompt-quality", "semantic-quality-report.json")]) {
      const original = await readFile(filename);
      await rm(filename);
      await writeFile(filename, "{}");
      await expect(f.bound()).rejects.toThrow();
      await writeFile(filename, original);
    }
    await mkdir(join(f.dir, "reviews", "0".repeat(64)), { recursive: true });
    await expect(f.bound()).rejects.toThrow("ALREADY_CLAIMED");
    expect(await f.store.readBytes(outputRef)).toEqual(canonical);
    expect(append).toHaveBeenCalledTimes(2);
  });
  it("uses a fresh source digest even when two reviewers return the same deterministic decision", async () => {
    const f = await fixture(), first = await f.bound(), same = "窗前的雨丝";
    await first.runner.run("preproduction", f.stageInput, () => f.rejected(first, same));
    await first.lease.release();
    const second = await f.bound();
    await second.runner.run("preproduction", f.stageInput, () => f.rejected(second, same));
    await second.lease.release();
    await expect(f.bound(second.failure.outputSha256)).rejects.toThrow("STALE");
    const third = await f.bound();
    expect(third.failure.decisionId).toBe(second.failure.decisionId);
    expect(third.failure.outputSha256).not.toBe(second.failure.outputSha256);
    expect(third.continuationDir).not.toBe(second.continuationDir);
    expect(third.previousOutput.vendorConfirmations).toMatchObject({ priorPrompts: { reason: same }, prompts: { reason: same } });
    expect(append).toHaveBeenCalledTimes(4);
    await third.lease.release();
  });
  it.each(["unverified", "predecessor", "checkpoint", "source hash", "PRD", "prior prompts", "commit"])(
    "archives but never promotes a rejection with a compromised %s", async fault => {
      const f = await fixture(), saved = await f.bound();
      await expect(saved.runner.run("preproduction", f.stageInput, async () => {
        const result = await f.rejected(saved, "水面泛光");
        const { output } = result;
        if (fault === "unverified") output.modelCallOutcomes[0]!.dispatchOutcome = "unverified";
        if (fault === "predecessor") output.productionEvidence.gates[0]!.approved = false;
        if (fault === "checkpoint") Object.assign(output.productionEvidence.gates[3]!, { promptCheckpoint: {} });
        if (fault === "source hash") output.promptContinuation.sourceOutputSha256 = "0".repeat(64);
        if (fault === "PRD") output.vendorConfirmations.prd.prd.scenePlan.scenes[0]!.duration++;
        if (fault === "prior prompts") output.vendorConfirmations.priorPrompts = { approved: true, report: "stale" };
        if (fault === "commit") append.mockRejectedValueOnce(new Error("event unavailable"));
        return result;
      })).rejects.toThrow();
      await saved.lease.release();
      expect(await f.local("failure.json")).toMatchObject({ output: { success: false } });
      expect(await f.store.readBytes(outputRef)).toEqual(f.original);
      await expect(f.bound()).rejects.toThrow("ALREADY_CLAIMED");
    });
  it("recovers G6 after a G2 continuation writes the theme proof in its own directory", async () => {
    const f = await fixture();
    const workDir = f.args().workDir;
    const gateDir = join(workDir, "gates", input.projectId, "attempt-3");
    const dir = join(gateDir, "narrative-gate-continuation", "c".repeat(64));
    await mkdir(dir, { recursive: true });
    const reportPath = join(dir, "G2_THEME.md"), text = "G2 续跑通过后的新报告 fixture";
    await writeFile(reportPath, text);
    const sha = createHash("sha256").update(text).digest("hex");
    const passed = { status: "passed" as const, detail: "fixture", evidenceRef: "fixture" };
    const { receipt } = evaluateVideoSystemAutoApproval(true, {
      gateKey: "G2_THEME", action: "theme.confirm", artifactSha256: sha, factHash: sha, expectedFactHash: sha,
      deterministicChecks: [{ ...passed, id: "fixture", category: "deterministic" as const, status: "passed" as const }],
      budget: passed, qualification: passed, permission: passed, fence: passed,
      evidenceRefs: [{ id: "gate:G2_THEME", kind: "file", sha256: sha, ref: relative(workDir, reportPath) }],
    });
    const newG2 = { ...f.previous[0]!, autoApproval: receipt,
      evidence: [{ path: reportPath, sha256: sha, scope: "complete-text" as const }],
      supersedesDecisionId: (f.previous[0] as { autoApproval: { evidenceDigest: string } }).autoApproval.evidenceDigest };
    f.output.productionEvidence.gates[0] = newG2;
    f.candidate.output_sha256 = (await f.store.writeJsonAtomic(outputRef, f.output)).sha256;
    const saved = await open();
    expect((saved.gates[0]!.evidence as Array<{ path: string }>)[0]!.path).toBe(reportPath);
    expect(saved.continuationDir).toBe(join(gateDir, "g6-continuation"));
    expect(saved.failure.decisionId).toBe(f.g6.decisionId);
    await saved.lease.release();
  });
  it("recovers G6 after a G4 continuation rewrote G2–G4 proofs in its own directory", async () => {
    const f = await fixture();
    const workDir = f.args().workDir;
    const gateDir = join(workDir, "gates", input.projectId, "attempt-3");
    const dir = join(gateDir, "narrative-gate-continuation", "d".repeat(64));
    await mkdir(dir, { recursive: true });
    const specs: Array<[number, string, string]> = [[0, "G2_THEME", "theme.confirm"], [1, "G3_INSIGHT", "insight.confirm"],
      [2, "G4_PRD", "prd.confirm"]];
    for (const [i, key, action] of specs) {
      const reportPath = join(dir, key + ".md"), text = key + " 续跑通过后的新报告 fixture";
      await writeFile(reportPath, text);
      const sha = createHash("sha256").update(text).digest("hex");
      const passed = { status: "passed" as const, detail: "fixture", evidenceRef: "fixture" };
      const { receipt } = evaluateVideoSystemAutoApproval(true, {
        gateKey: key, action, artifactSha256: sha, factHash: sha, expectedFactHash: sha,
        deterministicChecks: [{ ...passed, id: "fixture", category: "deterministic" as const, status: "passed" as const }],
        budget: passed, qualification: passed, permission: passed, fence: passed,
        evidenceRefs: [{ id: "gate:" + key, kind: "file", sha256: sha, ref: relative(workDir, reportPath) }],
      });
      f.output.productionEvidence.gates[i] = { ...f.previous[i]!, autoApproval: receipt,
        evidence: [{ path: reportPath, sha256: sha, scope: "complete-text" as const }] };
    }
    f.candidate.output_sha256 = (await f.store.writeJsonAtomic(outputRef, f.output)).sha256;
    const saved = await open();
    expect(saved.gates.slice(0, 3).every(gate => (gate.evidence as Array<{ path: string }>)[0]!.path.startsWith(dir + "/"))).toBe(true);
    expect(saved.continuationDir).toBe(join(gateDir, "g6-continuation"));
    await saved.lease.release();
  });
  it("archives every failed review byte without a new stage or another try after restart", async () => {
    const f = await fixture(), saved = await open();
    const output = { success: false, feedback: "改".repeat(24000), evidence: f.output.productionEvidence };
    await expect(saved.runner.run("preproduction", f.stageInput, async ctx => {
      await ctx.writeArtifact(stem + ".prompts.json", output);
      return { output, outcome: { status: "failed", errorClass: "GATE_REJECTED", errorMsg: "review rejected" } };
    })).resolves.toEqual(output);
    expect((await f.local("failure.json")).output).toEqual(output);
    expect(await f.local("attempt-3.prompts.json")).toEqual(output);
    expect(await f.store.readBytes(stem + ".prompts.json")).toBeNull();
    expect(await f.store.readBytes(outputRef)).toEqual(f.original);
    expect(append).not.toHaveBeenCalled();
    await saved.lease.release();
    await expect(open()).rejects.toThrow("ALREADY_CLAIMED");
  });
  it.each(["throw", "scope", "truncate", "changed predecessor", "missing approval", "commit", "unknown model receipt", "changed checkpoint",
    "G4 during review", "input during review", "claim during review", "draft during review", "handoff during review"])(
    "preserves the source and prevents a second claim on %s", async mode => {
      const f = await fixture(), saved = await open();
      await expect(saved.runner.run("preproduction", f.stageInput, async ctx => {
        if (mode === "throw") throw new Error("review unavailable");
        if (mode === "scope") await ctx.writeArtifact(inputRef, { changed: true });
        if (mode === "truncate") await ctx.writeArtifact(stem + ".shotlist.json", { shot: "long" }, { maxBytes: 1 });
        const result = await f.passed(ctx);
        if (mode === "unknown model receipt") Object.assign(result.output, { modelCallOutcomes: [{ dispatchOutcome: "unverified" }] });
        if (mode === "changed checkpoint") Object.assign(result.output.productionEvidence.gates[3]!, { promptCheckpoint: {} });
        if (mode === "changed predecessor") f.previous[1]!.approved = false;
        if (mode === "missing approval") result.output.productionEvidence.gates.pop();
        if (mode === "G4 during review") await writeFile(f.previous[2]!.evidence[0]!.path, "changed");
        if (mode === "input during review") await writeFile(f.stage.path, "{}");
        if (mode === "claim during review") await writeFile(join(f.dir, "claim.json"), "{}");
        if (mode === "draft during review") await writeFile(f.g6.promptCheckpoint.path, "{}");
        if (mode === "handoff during review") await writeFile(join(f.dir, "attempt-3.prompts.json"), "{}");
        if (mode === "commit") append.mockRejectedValueOnce(new Error("event failed"));
        return result;
      })).rejects.toThrow();
      expect(await f.local("exception.json")).toMatchObject({ attempt: 3, runId: "RUN-1" });
      expect(await f.store.readBytes(outputRef)).toEqual(f.original);
      expect(saved.runner.currentContext()).toBeNull();
      await saved.lease.release();
      await expect(open()).rejects.toThrow();
    });
});
