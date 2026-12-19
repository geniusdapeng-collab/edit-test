/** Offline fixture: a narrative attempt whose G6 passed and whose G7 was rejected. */
import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect } from "vitest";
import { evaluateVideoSystemAutoApproval } from "@hyperreality/video-pipeline";
import { compilePromptShot } from "@hyperreality/video-studio";
import { sha256Json } from "@workloom/pipeline-control";
import { rejectedG6Fixture } from "./g6-resume.test-support.js";
import { recoverCurrentCards } from "./recover-current-cards.js";
import { saveG6ReviewedCheckpoint } from "./g6-checkpoint.js";
import { evaluatePromptPackage, promptContractSummary, writePromptQualityEvidence } from "./prompt-quality-gate.js";

const hash = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

export async function rejectedG7Fixture(root: string, withScene = false) {
  const f = await rejectedG6Fixture(root, withScene);
  const args = f.args();
  const { tenantId, workspaceId, projectId, runId, attempt, workDir, manifest } = args;
  const gateDir = join(workDir, "gates", projectId, "attempt-" + attempt);
  // The G6-reviewed cards come from the verified rejection proof before the
  // proof is replaced with a passed decision; any field repair is retained.
  const recovered = recoverCurrentCards(args);
  // Reproduce the compiler options the worker will use for its G7 check:
  // the two fixed production clauses precede the recovered no-speech/tail
  // clauses. Everything else is the same canonical contract/compile path.
  const workerClauses = [
    "声音须遵守本镜台词和音频字段；禁止镜头外 BGM 与配乐。",
    "人物与场景必须服从镜头卡；不得用参考图背景、光线或色调替换本镜场景。",
  ];
  const compileOptions = recovered.compileOptions.map(options => ({
    ...options, requiredClauses: [...workerClauses, ...(options.requiredClauses ?? [])],
  }));
  const shots = recovered.shots.map((shot, i) => {
    const scene = "晨光落在湖面，水波随风轻晃。";
    const costume = "身穿藏青色亚麻长袖外套，衣着与角色相符。";
    for (const target of [shot, shot.fields]) Object.assign(target, { scene, costume });
    const compiled = compilePromptShot(shot, compileOptions[i]!);
    return { ...shot, prompt: compiled.contract.prompt, promptCharCount: compiled.contract.prompt.length };
  });
  const qualityResult = await evaluatePromptPackage({ projectId, runId, stageRunId: runId + ":g6",
    revision: attempt, mode: "enforce", shots: shots.map((source, i) => ({ source, compile: compileOptions[i]! })),
    reviewer: null, maxFinalPromptChars: 3000 });
  const proof = writePromptQualityEvidence(join(gateDir, "prompt-quality"), qualityResult) as Record<string, any>;
  const decision = JSON.parse(readFileSync(proof.decisionPath, "utf8")) as Record<string, any>;
  decision.status = "passed";
  decision.findings = [];
  const decisionText = JSON.stringify(decision);
  writeFileSync(proof.decisionPath, decisionText);
  proof.status = "passed";
  proof.sha256 = { ...proof.sha256, decision: hash(decisionText) };
  const quality = { schemaVersion: qualityResult.schemaVersion, mode: "enforce", status: "passed",
    checkedAt: qualityResult.checkedAt, decisionId: qualityResult.decision.id, g6Eligible: true,
    renderEligible: false, evidence: proof };

  // Rebuild the G6 gate as passed (its report bytes changed, so the receipt is new).
  rmSync(join(gateDir, "G6_PROMPT.md"), { force: true });
  const g6 = f.gate("G6_PROMPT", true, gateDir) as Record<string, any>;
  g6.promptCheckpoint = f.g6.promptCheckpoint;
  g6.decisionId = qualityResult.decision.id;
  g6.promptContract = promptContractSummary(proof.contracts.map((item: any) => item.contract));
  g6.promptQuality = quality;
  g6.evidence = [
    ...proof.contracts.map((item: any) => ({ path: item.path, sha256: item.sha256, scope: "complete-text" })),
    { path: proof.decisionPath, sha256: proof.sha256.decision, scope: "complete-text" },
    { path: proof.semanticReportPath, sha256: proof.sha256.semanticReport, scope: "complete-text" },
    ...(proof.repairPlanPath ? [{ path: proof.repairPlanPath, sha256: proof.sha256.repairPlan, scope: "complete-text" }] : []),
    ...(proof.repairAttemptPath ? [{ path: proof.repairAttemptPath, sha256: proof.sha256.repairAttempt, scope: "complete-text" }] : []),
  ];
  g6.promptReviewedCheckpoint = saveG6ReviewedCheckpoint({
    tenantId, workspaceId, projectId, runId, attempt, workDir, manifest,
    shots, g6DecisionId: g6.decisionId,
    promptContractSha256: sha256Json(g6.promptContract),
    autoApprovalEvidenceDigest: g6.autoApproval.evidenceDigest,
    g6ReportSha256: g6.autoApproval.artifactSha256,
  });

  const report = "G7 终审拒：fixture";
  const reportPath = join(gateDir, "G7_FINAL.md");
  writeFileSync(reportPath, report);
  const reportSha = hash(report);
  const passed = { status: "passed" as const, detail: "fixture", evidenceRef: "fixture" };
  const { receipt } = evaluateVideoSystemAutoApproval(true, {
    gateKey: "G7_FINAL", action: "preproduction.finalize",
    artifactSha256: reportSha, factHash: reportSha, expectedFactHash: reportSha,
    deterministicChecks: [{ ...passed, id: "fixture", category: "deterministic" as const,
      status: "failed" as const, detail: "fixture G7 rejection" }],
    budget: passed, qualification: passed, permission: passed, fence: passed,
    evidenceRefs: [{ id: "gate:G7_FINAL", kind: "file", sha256: reportSha, ref: relative(workDir, reportPath) }],
  });
  const eligibilityPath = join(gateDir, "render-eligibility.json");
  const eligibility = { schemaVersion: "workloom.video-render-eligibility/v2", projectId, runId, attempt,
    g6DecisionId: g6.decisionId, promptContracts: g6.promptContract, current: false, eligible: false,
    reasons: ["G7_FIXTURE_REJECT"] };
  const eligibilityText = JSON.stringify(eligibility);
  writeFileSync(eligibilityPath, eligibilityText);
  const eligibilitySha = hash(eligibilityText);
  const g7 = { gate: "G7_FINAL", approved: false, status: "failed", via: "deterministic", degraded: false, model: null,
    autoApproval: receipt, evidence: [{ path: eligibilityPath, sha256: eligibilitySha, scope: "complete-text" }],
    promptContract: g6.promptContract,
    renderEligibility: { schemaVersion: "workloom.video-render-eligibility/v2", eligible: false,
      path: eligibilityPath, sha256: eligibilitySha, reasons: ["G7_FIXTURE_REJECT"] } };

  const output = { success: false, degraded: false, modelCallOutcomes: [{ dispatchOutcome: "verified-complete" }],
    productionEvidence: { ...f.output.productionEvidence, gates: [...f.previous, g6, g7] },
    vendorConfirmations: { ...f.output.vendorConfirmations } };
  expect((output.productionEvidence.gates as Array<{ gate: string }>).map(gate => gate.gate))
    .toEqual(["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"]);
  return { ...f, workDir, gateDir, g6, g7, shots, output, reviewedQuality: quality };
}
