import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { promptFieldPolicy, sha256Json, type PromptCompileOptions } from "@hyperreality/video-studio";
import { controlledCompile, controlledHandoff, projectControlSources } from "@hyperreality/video-studio/control-projection";
import type { ShotControlPlan } from "@hyperreality/video-studio/shot-controls";
import { controlDelivery } from "./control-delivery.js";
import { renderSha256 } from "./gen/compiled-request.js";
import type { AppPool } from "./gen/db.js";
import { contractFileNames } from "./g6-contract-order.js";
import { listProductionShots, openProductionShotList, productionSourceRevision } from "./production-authority.js";
import { bindPriorPromptReview, evaluatePromptPackage, legacyPromptOrder, promptContractSummary, SEMANTIC_QUALITY_CHECK_IDS,
  verifyCurrentPromptContracts, writePromptQualityEvidence, type SemanticQualityReviewer } from "./prompt-quality-gate.js";

const directories: string[] = [];
const temp = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "edit-ordered-")));
  directories.push(dir);
  return dir;
};
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { force: true, recursive: true }); });

const compile: PromptCompileOptions = {
  delivery: { aspectRatio: "16:9", resolution: "480p", fps: 24, format: "mp4", generateAudio: true },
  model: { modelId: "happywan", provider: "happywan", providerModel: "happywan", version: "test",
    modes: ["t2v"], durationSec: { min: 2, max: 45 }, aspectRatios: ["16:9"], resolutions: ["480p"],
    maxReferenceImages: 50, maxPromptChars: 25000, cameraFixedSupported: false }, assets: [],
};
const shot = (shotId: string) => ({ source: { shotId, sceneType: "content", duration: 5, fields: {
  ...Object.fromEntries(promptFieldPolicy("workloom.video-shot-card/v2", false).fields.map(field => [field.key, field.label + "具体内容"])),
  scene: "清晨临水回廊，薄雾贴着水面。", lighting: "清晨侧光", action: "落叶随波起伏。", character: "无人", portraits: "NONE",
  constraint: "16:9画幅，480p分辨率，24fps，MP4格式", timeline: "T00:00至T00:05",
  camera_movement: "缓慢侧移", dialogue: "无台词", negative: "无水印",
} }, compile });

const base = { mode: "enforce" as const, projectId: "P1", runId: "RUN1", stageRunId: "RUN1:g6", revision: 1,
  upstreamContext: { pipelineKind: "narrative" } };
const reviewer: SemanticQualityReviewer = {
  model: "offline-test",
  review: async ({ shot, contract }) => {
    const fields = shot.fields as Record<string, string>;
    return { shotId: contract.shotId, commonSense: [{ field: "scene", evidence: "薄雾贴着水面",
      expectation: "清晨临水处可有雾层。", verdict: "plausible" }],
    checks: SEMANTIC_QUALITY_CHECK_IDS.map(id => {
      const field = id === "SQ3_CAMERA_FEASIBLE" ? "camera_movement" : id === "SQ4_LIGHT_COLOR" ? "lighting" : "scene";
      return { id, field, pass: true, evidence: field + "：" + fields[field] };
    }) };
  },
};

const prefix = "A".repeat(120);
const ids = ["S10", "S1", prefix, prefix + "1", prefix + "23456789"];
async function quality(ids: string[]) {
  const result = await evaluatePromptPackage({ ...base, shots: ids.map(shot), reviewer });
  expect(result.g6Eligible, JSON.stringify(result.findings)).toBe(true);
  return result;
}

describe("G6 and G7 ordered archive", () => {
  it("keeps legacy sorted manifest bytes distinct from approved shot order", async () => {
    const result = await quality(ids);
    const evidence = writePromptQualityEvidence(temp(), result);
    expect(evidence.contracts.map(item => basename(item.path))).toEqual(ids.map(id => "prompt-contract-" + id + ".json"));
    const summary = promptContractSummary(result.shotContracts.map(s => s.contract));
    expect(summary.map(s => s.shotId)).toEqual([...ids].sort((a, b) => a.localeCompare(b)));
    const old = structuredClone(summary);
    const verify = (sequence: string[], order?: string[]) => verifyCurrentPromptContracts({ shots: sequence.map(shot) }, old, order);
    expect(verifyCurrentPromptContracts({ shots: ids.map(shot) }, summary).valid).toBe(true);
    expect(verifyCurrentPromptContracts({ shots: [...ids].reverse().map(shot) }, summary).reasons).toContain("SHOT_ORDER_DRIFT");
    expect(verify(ids).reasons).toContain("G6_ORDER_UNVERIFIED");
    const read = () => legacyPromptOrder({ promptQuality: { evidence } });
    expect(verify(ids, read()).valid).toBe(true);
    expect(verify([ids[0]!, ...ids.slice(0, -1)], read()).reasons).toContain("SHOT_ID_DUPLICATE:S10");
    expect(verify(ids.slice(1), read()).reasons).toContain("SHOT_COUNT_MISMATCH");
    expect(verify([...ids].reverse(), read()).reasons).toContain("SHOT_ORDER_DRIFT");
    evidence.orderedShotIds!.reverse();
    expect(verify(ids, read()).reasons).toContain("G6_ORDER_UNVERIFIED");
    delete evidence.orderedShotIds;
    expect(read()).toEqual([]);
    delete evidence.sha256.order;
    expect(verify(ids, read()).valid).toBe(true);
    evidence.contracts.reverse();
    expect(read()).toEqual([]);
    old[0] = old[1]!;
    expect(verify(ids, ids).reasons).toContain("G6_SHOT_ID_DUPLICATE:" + old[1]!.shotId);
  });

  it.each([[], [""], ["../S1"], ["A".repeat(129)], ["S1", "S1"], ["S1", "s1"]].map(sequence => ({ sequence })))(
    "rejects empty, invalid and colliding IDs before any dispatch $sequence", async ({ sequence }) => {
      const review = vi.fn(reviewer.review);
      await expect(evaluatePromptPackage({ ...base, shots: sequence.map(shot), reviewer: { review } })).rejects.toThrow("G6_SHOT_");
      expect(review).not.toHaveBeenCalled();
    });

  it("never removes a failed middle shot from neighboring rechecks", async () => {
    const seen: string[][] = [];
    const shots = ["S1", "S2", "S3"].map(shot);
    shots[1]!.source.fields.lighting = "";
    const result = await evaluatePromptPackage({ ...base, shots, reviewer: {
      ...reviewer,
      review: async context => {
        const { previous, next } = context.upstreamContext!.adjacentShots as Record<string, { shotId: string; unavailable?: boolean }>;
        const id = context.contract.shotId;
        seen.push([previous?.shotId ?? "", id, next?.shotId ?? ""]);
        expect((previous ?? next)?.unavailable).toBe(true);
        const review = await reviewer.review(context) as { checks: Array<{ field: string }> };
        if (id === "S1" && (context.shot.fields as Record<string, string>).camera_movement === "缓慢侧移") {
          Object.assign(review.checks.find(item => item.field === "camera_movement")!, {
            pass: false, failureCode: "CAMERA_COMPLEXITY_EXCEEDS_DURATION", repair: "机位保持不动。",
          });
        }
        return review;
      },
      repair: async () => ({ changes: [{ field: "camera_movement", value: "全程固定机位。", reason: "明示固定机位。" }] }),
    } });
    expect(seen).toEqual([["", "S1", "S2"], ["S2", "S3", ""], ["", "S1", "S2"], ["S2", "S3", ""]]);
    expect(result.shotOutcomes.map(item => item.status)).toEqual(["repaired", "needs_upstream", "accepted"]);
    expect(result.g6Eligible).toBe(false);
    expect(result.renderEligible).toBe(false);
    const evidence = writePromptQualityEvidence(temp(), result);
    const previousReview = bindPriorPromptReview({ gate: "G6_PROMPT", approved: false, degraded: false, via: "llm",
      decisionId: result.decision.id, promptQuality: { mode: result.mode, status: result.status, decisionId: result.decision.id, evidence },
      evidence: [{ path: evidence.decisionPath, sha256: evidence.sha256.decision, scope: "complete-text" },
        { path: evidence.semanticReportPath, sha256: evidence.sha256.semanticReport, scope: "complete-text" }],
    }, base.runId);
    const review = vi.fn(reviewer.review);
    await expect(evaluatePromptPackage({ ...base, shots: shots.reverse(), previousReview, reviewer: { review } }))
      .rejects.toThrow("G6_PRIOR_ORDER_DRIFT");
    expect(review).not.toHaveBeenCalled();
  });

  it("does not retry a custom reviewer reporting an unknown outcome", async () => {
    const review = vi.fn(async () => { throw new Error("RECEIPT_UNVERIFIED"); });
    const result = await evaluatePromptPackage({ ...base, shots: [shot("S1")], reviewer: { review } });
    expect(review).toHaveBeenCalledOnce();
    expect(result.shotOutcomes[0]).toMatchObject({ status: "unknown_receipt", nextAction: "reconcile", technicalRetry: 0 });
  });
});

// Real archive, contract and policy code. Only the PG boundary is replaced.
async function archive(sequence = ids, plan?: ShotControlPlan) {
  const scope = { workspaceId: "ws", tenantId: "tenant" };
  const workDir = temp(), projectId = "P1";
  const directory = join(workDir, "workspaces/ws/gates/P1/attempt-1");
  const originals = join(workDir, "archive/ws/P1/stages/preproduction");
  mkdirSync(originals, { recursive: true });
  const projected = plan && projectControlSources(plan, sequence.map(id => {
    const source = shot(id).source;
    Object.assign(source.fields, { makeup: "无", costume: "无" });
    return source;
  }));
  const result = projected ? await evaluatePromptPackage({ ...base, reviewer, shots: projected.map(({ source, required }, i) =>
    ({ source: { ...source, shotId: sequence[i]! }, compile: controlledCompile(compile, required) })) }) : await quality(sequence);
  expect(result.g6Eligible, JSON.stringify(result.findings)).toBe(true);
  const proof = writePromptQualityEvidence(join(directory, "prompt-quality"), result);
  const promptContract = promptContractSummary(result.shotContracts.map(item => item.contract));
  const evidence = proof.contracts.map(({ path, sha256 }) => ({ path, sha256, scope: "complete-text" }));
  const gate = (name: string) => {
    const path = join(directory, name + ".md");
    writeFileSync(path, name);
    return { gate: name, status: "passed", approved: true, via: "llm", degraded: false,
      evidence: [{ path, sha256: renderSha256(name), scope: "complete-text" }] };
  };
  const g4 = gate("G4_PRD");
  const gates = [gate("G2_THEME"), gate("G3_INSIGHT"), g4,
    { gate: "G5_PORTRAIT", status: "not_applicable", approved: true, basis: "no-characters-or-products" },
    { ...gate("G6_PROMPT"), evidence, promptContract, promptQuality: { evidence: proof } },
    { ...gate("G7_FINAL"), promptContract, renderEligibility: { eligible: true } }];
  const shots = result.shotContracts.map(({ shotId, contract, source }) => ({
    shotId, prompt: contract.prompt, durationSec: 5, fields: source.fields,
  }));
  const row = { id: "SR1", status: "done", kind: "narrative", workspace_id: "ws", project_id: projectId,
    output_ref: "stages/preproduction/attempt-1.output.json", output_sha256: "", run_id: base.runId, attempt: 1 };
  const promptsFile = join(originals, "attempt-1.prompts.json");
  const receipt = plan && controlDelivery(plan, result.shotContracts.map(item => item.contract));
  const controlReceiptSha256 = receipt && sha256Json(receipt);
  const cards = plan ? controlledHandoff(plan, shots.map(s => ({ ...s, duration: s.durationSec }))) : [];
  if (plan) {
    const child = join(directory, "G4_CONTROL.md");
    const bytes = JSON.stringify(plan);
    writeFileSync(child, bytes);
    g4.evidence.push({ path: child, sha256: renderSha256(bytes), scope: "complete-text" });
    Object.assign(g4, { controlPlanSha256: sha256Json(plan) });
    for (const g of gates.slice(-2)) Object.assign(g, { controlReceiptSha256 });
  }
  const persist = () => {
    const sheet = JSON.stringify({ schemaVersion: "workloom.preproduction-cli-handoff/v1", projectId, metadata: { shotControlPlan: plan },
      source: { ...scope, projectId, issuer: "workloom.studio-worker", attempt: 1, runId: base.runId }, shots: cards });
    if (plan) writeFileSync(join(originals, "attempt-1.shotlist.json"), sheet);
    const prompts = JSON.stringify({ stageId: "preproduction", attempt: 1, pipelineKind: "narrative", shots, shotControlPlan: plan, controlReceipt: receipt });
    writeFileSync(promptsFile, prompts);
    const output = JSON.stringify({ success: true, promptsRef: "stages/preproduction/attempt-1.prompts.json", promptsSha256: renderSha256(prompts),
      ...(plan ? { controlReceiptSha256, cliShotlistRef: "stages/preproduction/attempt-1.shotlist.json",
        cliShotlistSha256: renderSha256(sheet) } : {}),
      productionEvidence: { schemaVersion: "workloom.preproduction-authority/v1", issuer: "workloom.studio-worker", ...scope,
        projectId, runId: base.runId, attempt: 1, pipelineKind: "narrative", gates } });
    writeFileSync(join(originals, "attempt-1.output.json"), output);
    row.output_sha256 = renderSha256(output);
  };
  persist();
  const counters = { heads: 0, statuses: 0 };
  let changeDuringRead = false;
  const app = { connect: async () => ({ release: vi.fn(), query: async (sql: string, params: unknown[] = []) => {
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.includes("set_config")) return { rows: [] };
    if (sql.includes("SELECT r.*,p.kind")) {
      counters.heads++;
      if (changeDuringRead && counters.heads === 2) row.id = "SR2";
      return { rows: params[0] === scope.tenantId && params[1] === scope.workspaceId && params[2] === projectId ? [{ ...row }] : [] };
    }
    if (sql.includes("video.scene_policy.selected")) return { rows: [{ after: {
      runId: base.runId, id: null, version: null, sourceSha256: null, reason: "未命中", evidence: [],
    } }] };
    if (sql.includes("JOIN approvals a")) { counters.statuses++; return { rows: [] }; }
    throw new Error("Unexpected write or SQL");
  } }) } as unknown as AppPool;
  const input = { app, scope, projectId, workDir, env: { PROMPT_CONTRACT_V2: "enforce" } };
  return { cards, gates, receipt, counters, input, shots, proof, persist, evidence, promptsFile, change: () => { changeDuringRead = true; } };
}

describe("request-scoped archive verification", () => {
  it("resolves S10 before S1 and 120–128 character IDs once per request, including G8 checks", async () => {
    const { counters, input } = await archive();
    const { production, status } = await openProductionShotList(input);
    expect(production.shots.map(item => item.shotId)).toEqual(ids);
    for (const id of ids) expect(await status(id)).toMatchObject({ contract: { modelId: "happywan" }, ticket: null });
    expect(counters).toEqual({ heads: 2, statuses: ids.length });
    await expect(status("other")).rejects.toThrow("SHOT_NOT_FOUND");
    const revision = await productionSourceRevision(input);
    expect(revision.sourceRevision).toBe(production.sourceRevision);
    expect(revision).not.toHaveProperty("shots");
    const before = counters.heads;
    const full = await listProductionShots({ ...input, env: { ...input.env, EDIT_TEST_SHARED_READS: "0" } });
    expect(full.shots).toEqual(production.shots);
    expect(full.sourceRevision).toBeUndefined();
    expect(counters.heads - before).toBe(ids.length + 1);
  });

  it("replays the real control projection and binds G4, G6, G7, handoff and policy even without a scene selection", async () => {
    const plan: ShotControlPlan = { version: 1, shots: ["S10", "S1"].map(shotId => ({
      shotId, subject: "落叶", cast: false, action: "落叶随波起伏。", scene: "清晨临水回廊，薄雾贴着水面。",
      duration: 5, line: null, events: [{ id: "波纹", action: "波纹收拢。", start: 4, end: 5, protectCut: true }],
    })) };
    const { cards, gates, input, persist, receipt } = await archive(["S10", "S1"], plan);
    expect((await listProductionShots(input)).shots.map(s => s.shotId)).toEqual(["S10", "S1"]);
    await expect(listProductionShots({ ...input, env: { PROMPT_CONTRACT_V2: "off" } })).rejects.toThrow("CONTROL_POLICY_REQUIRED");
    for (const [obj, key, replacement] of [
      [cards[0]!, "protectedRanges", []], [cards[1]!, "dialogue", [{ text: "新增台词" }]],
      [gates[2]!, "controlPlanSha256", "1".repeat(64)], [gates[4]!, "controlReceiptSha256", "2".repeat(64)],
      [gates[5]!, "controlReceiptSha256", undefined], [receipt!, "transport", []],
      [plan.shots[0]!, "scene", "变更场景"],
    ] as const) {
      const row = obj as Record<string, unknown>, saved = row[key];
      row[key] = replacement;
      persist();
      await expect(listProductionShots(input)).rejects.toThrow("CONTROL_PROOF_MISMATCH");
      row[key] = saved;
    }
    persist();
    expect((await listProductionShots(input)).shots.length).toBe(2);
  });

  it("accepts the unique legacy truncated path only when it is byte-bound", async () => {
    const id = prefix + "end";
    const { input, proof, evidence, persist } = await archive([id]);
    const original = proof.contracts[0]!, oldPath = join(original.path, "..", contractFileNames(id)[1]!);
    renameSync(original.path, oldPath);
    original.path = evidence[0]!.path = oldPath;
    persist();
    await expect(listProductionShots(input)).rejects.toThrow("PREPRODUCTION_GATES_UNVERIFIED");
    delete proof.orderedShotIds;
    delete proof.sha256.order;
    persist();
    expect((await listProductionShots(input)).shots[0]?.shotId).toBe(id);
    writeFileSync(oldPath, "{}");
    await expect(listProductionShots(input)).rejects.toThrow("SOURCE_HASH_MISMATCH");
  });

  it("checks authority, order, immutable files, duplicate evidence and races", async () => {
    const { input, shots, evidence, persist, promptsFile, change } = await archive();
    change();
    await expect(listProductionShots(input)).rejects.toThrow("SOURCE_CHANGED");
    await expect(productionSourceRevision({ ...input, scope: { ...input.scope, tenantId: "wrong" } })).rejects.toThrow("PREPRODUCTION_REQUIRED");
    const prior = await productionSourceRevision(input);
    shots.reverse();
    persist();
    expect((await productionSourceRevision(input)).sourceRevision).not.toEqual(prior.sourceRevision);
    await expect(listProductionShots(input)).rejects.toThrow("PREPRODUCTION_GATES_UNVERIFIED");
    shots.reverse();
    evidence.push(evidence[0]!);
    persist();
    await expect(listProductionShots(input)).rejects.toThrow("PREPRODUCTION_GATES_UNVERIFIED");
    writeFileSync(promptsFile, "{}");
    await expect(productionSourceRevision(input)).rejects.toThrow("SOURCE_HASH_MISMATCH");
  });
});
