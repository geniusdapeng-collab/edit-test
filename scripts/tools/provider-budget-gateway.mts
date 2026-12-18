/** Task-local provider gateway. Provider credentials belong to this process only. */
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { startProviderBudgetGateway } from "./lib/provider-budget-gateway.js";
import { BudgetError, check } from "./lib/provider-budget-policy.js";
import type { UnallocatedOptions } from "./lib/provider-budget-unallocated.js";

function unallocatedOptions(values: Map<string, string>): UnallocatedOptions | undefined {
  const apply = values.get("--apply-unallocated");
  const decision = values.get("--assign-unallocated"), approval = values.get("--unallocated-approval");
  const task = values.get("--unallocated-task"), video = values.get("--unallocated-video");
  const decisionSha256 = process.env.WORKLOOM_BUDGET_UNALLOCATED_DECISION_SHA256;
  const approvalSha256 = process.env.WORKLOOM_BUDGET_UNALLOCATED_APPROVAL_SHA256;
  const taskSha256 = process.env.WORKLOOM_BUDGET_UNALLOCATED_TASK_SHA256;
  const videoSha256 = process.env.WORKLOOM_BUDGET_UNALLOCATED_VIDEO_SHA256;
  if ([apply, decision, approval, task, video, decisionSha256, approvalSha256, taskSha256, videoSha256]
    .every(item => item === undefined)) return;
  check((apply === undefined || apply === "1") && decision && approval && task && video
    && decisionSha256 && approvalSha256 && taskSha256 && videoSha256, "BUDGET_UNALLOCATED_INVALID", 503);
  return { apply: apply === "1", decisionPath: resolve(decision), approvalPath: resolve(approval), taskPath: resolve(task),
    videoPath: resolve(video), decisionSha256, approvalSha256, taskSha256, videoSha256 };
}

function parseArgs(args: string[]) {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const option = args[i];
    const value = args[i + 1];
    check(option && ["--port", "--task", "--journal", "--scope", "--profile", "--retain-unknown-cost",
      "--flash-weekend-cst", "--serialize-text", "--resume-narrative", "--increase-text-budget", "--increase-approval",
      "--assign-unallocated", "--unallocated-approval", "--unallocated-task", "--unallocated-video", "--apply-unallocated",
      "--allocate-task-budget", "--allocation-approval", "--rebalance-task-budget", "--rebalance-approval",
      "--final-text-window", "--final-window-approval", "--expired-prompt-review",
      "--review-original-approval", "--review-human-consent", "--camera-evidence", "--camera-consent", "--camera-failure"].includes(option)
      && value && !value.startsWith("--") && !values.has(option),
      "BUDGET_GATEWAY_ARGUMENTS_INVALID", 503);
    values.set(option, value);
  }
  const port = Number(values.get("--port"));
  const journal = values.get("--journal");
  check(Number.isInteger(port) && port >= 1024 && port <= 65535 && journal, "BUDGET_GATEWAY_ARGUMENTS_INVALID", 503);
  const scopePath = values.get("--scope");
  const scope: unknown = scopePath ? JSON.parse(readFileSync(scopePath, "utf8")) : undefined;
  const decision = values.get("--retain-unknown-cost");
  const flashWeekendCst = values.get("--flash-weekend-cst");
  const decisionPath = values.get("--increase-text-budget");
  const approvalPath = values.get("--increase-approval");
  const sha256 = process.env.WORKLOOM_BUDGET_INCREASE_SHA256;
  const increase = decisionPath || approvalPath || sha256 !== undefined
    ? { decisionPath: decisionPath && resolve(decisionPath), approvalPath: approvalPath && resolve(approvalPath), sha256 }
    : undefined;
  const split = values.get("--allocate-task-budget"), proof = values.get("--allocation-approval");
  const pin = process.env.WORKLOOM_BUDGET_ALLOCATION_SHA256;
  const allocation = split || proof || pin !== undefined
    ? { decisionPath: split && resolve(split), approvalPath: proof && resolve(proof), sha256: pin }
    : undefined;
  const adjustment = values.get("--rebalance-task-budget"), original = values.get("--rebalance-approval");
  const rebalancePin = process.env.WORKLOOM_BUDGET_REBALANCE_SHA256;
  const rebalance = adjustment || original || rebalancePin !== undefined
    ? { decisionPath: adjustment && resolve(adjustment), approvalPath: original && resolve(original), sha256: rebalancePin }
    : undefined;
  const last = values.get("--final-text-window"), proofLast = values.get("--final-window-approval");
  const finalPin = process.env.WORKLOOM_BUDGET_FINAL_WINDOW_SHA256;
  const finalWindow = last || proofLast || finalPin !== undefined
    ? { decisionPath: last && resolve(last), approvalPath: proofLast && resolve(proofLast), sha256: finalPin }
    : undefined;
  const review = values.get("--expired-prompt-review"), previous = values.get("--review-original-approval");
  const human = values.get("--review-human-consent"), reviewPin = process.env.WORKLOOM_BUDGET_REVIEW_SHA256;
  const renewal = review || previous || human || reviewPin !== undefined
    ? { decisionPath: review && resolve(review), approvalPath: previous && resolve(previous),
      consentPath: human && resolve(human), sha256: reviewPin } : undefined;
  const camera = values.get("--camera-evidence"), consent = values.get("--camera-consent"), failure = values.get("--camera-failure");
  const cameraPin = process.env.WORKLOOM_BUDGET_CAMERA_SHA256;
  const correction = camera || consent || failure || cameraPin !== undefined
    ? { decisionPath: camera && resolve(camera), approvalPath: consent && resolve(consent),
      failurePath: failure && resolve(failure), sha256: cameraPin } : undefined;
  const projectScope = values.get("--resume-narrative");
  const key = process.env.WORKLOOM_BUDGET_NARRATIVE_KEY;
  const narrative = projectScope !== undefined || key !== undefined ? { scope: projectScope ?? "", key: key ?? "" } : undefined;
  const unallocated = unallocatedOptions(values);
  if (unallocated || narrative || decision || flashWeekendCst || increase || allocation || rebalance || finalWindow || renewal || correction) check(
    values.has("--task") && scopePath && values.get("--profile") === "workflow-v2",
    "BUDGET_GATEWAY_ARGUMENTS_INVALID", 503);
  const serial = values.get("--serialize-text");
  check(serial === undefined || serial === "1", "BUDGET_GATEWAY_ARGUMENTS_INVALID", 503);
  return { port, narrative, increase, allocation, rebalance, finalWindow, renewal, correction, unallocated, serializeText: serial === "1", flashWeekendCst, ...(decision ? { retainUnknownCostPath: resolve(decision) } : {}), task: values.get("--task") ?? "local-task", journalPath: resolve(journal), scope, profile: values.get("--profile") };
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === "--help") {
    console.log("Usage: node --import tsx scripts/tools/provider-budget-gateway.mts --port PORT --journal PATH [--task ID] [--scope FILE] [--profile case|workflow|workflow-v2]");
    console.log("Authenticated GET /budget/preflight checks provider availability separately from local reservations. No automatic retry.");
    console.log("With separate approval only: --retain-unknown-cost PRIVATE_DECISION_JSON (existing capped text-only workflow-v2 journal).");
    console.log("With new approval only: --increase-text-budget PRIVATE_DECISION --increase-approval PRIVATE_EVIDENCE");
    console.log("Pin WORKLOOM_BUDGET_INCREASE_SHA256 on increase and recovery. Keep the original 11000000 micro-CNY limit.");
    console.log("Explicit task allocation: --allocate-task-budget PRIVATE_DECISION --allocation-approval ORIGINAL_EVIDENCE");
    console.log("Keep the prior increase pin and WORKLOOM_BUDGET_ALLOCATION_SHA256 on allocation and recovery.");
    console.log("Once within the prior approved total: --rebalance-task-budget PRIVATE_DECISION --rebalance-approval ORIGINAL_EVIDENCE");
    console.log("Keep both prior pins and WORKLOOM_BUDGET_REBALANCE_SHA256 on rebalance and recovery.");
    console.log("One last native reservation within the same total: --final-text-window PRIVATE_DECISION --final-window-approval ORIGINAL_EVIDENCE");
    console.log("Keep all prior pins and WORKLOOM_BUDGET_FINAL_WINDOW_SHA256 on activation and recovery.");
    console.log("New instruction for expired shots: --expired-prompt-review DECISION --review-original-approval ORIGINAL --review-human-consent HUMAN");
    console.log("Keep the original pins and WORKLOOM_BUDGET_REVIEW_SHA256. Only the specified prompt reviews are eligible, never media.");
    console.log("Corrected camera evidence only: --camera-evidence DECISION --camera-consent HUMAN --camera-failure RECEIPT");
    console.log("Keep WORKLOOM_BUDGET_CAMERA_SHA256 and prior pins. No new credit. No automatic retry.");
    console.log("Existing eligible task: --assign-unallocated DECISION --unallocated-approval ORIGINAL --unallocated-task TASK --unallocated-video ESTIMATE");
    console.log("First activation only: --apply-unallocated 1. Keep all four independent pins and original 20000000 limit. See docs/edit-task-unallocated.md.");
    console.log("With verified weekend pricing: --flash-weekend-cst YYYY-MM-DD (allowlisted day, capped text-only workflow-v2, before 23:00 UTC+8).");
    console.log("With capped text only: --serialize-text 1 (one request at a time, up to 4 waiting for at most 90 seconds).");
    console.log("Capped serial workflow-v2 only: --resume-narrative TENANT/WORKSPACE/PROJECT with a separate WORKLOOM_BUDGET_NARRATIVE_KEY.");
    console.log("Optional: WORKLOOM_BUDGET_APPROVED_MICRO_CNY (positive integer). Omit WORKLOOM_BUDGET_ARK_API_KEY for text only.");
    return;
  }
  check(process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0" && !process.env.NODE_USE_ENV_PROXY,
    "BUDGET_GATEWAY_REQUIRES_DIRECT_VERIFIED_TLS", 503);
  const gateway = await startProviderBudgetGateway({
    ...parseArgs(process.argv.slice(2)),
    balancePreflight: true,
    clientToken: process.env.WORKLOOM_BUDGET_GATEWAY_TOKEN ?? "",
    deepSeekApiKey: process.env.WORKLOOM_BUDGET_DEEPSEEK_API_KEY ?? "",
    arkApiKey: process.env.WORKLOOM_BUDGET_ARK_API_KEY,
    approvedMicroCny: process.env.WORKLOOM_BUDGET_APPROVED_MICRO_CNY,
  });
  console.log(JSON.stringify({ ready: true, baseUrl: gateway.baseUrl }));
  const stop = () => {
    void gateway.close().catch(() => {
      console.error(JSON.stringify({ code: "BUDGET_GATEWAY_CLOSE_FAILED" }));
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

try {
  await main();
} catch (error) {
  console.error(JSON.stringify({ code: error instanceof BudgetError ? error.code : "BUDGET_GATEWAY_START_FAILED" }));
  process.exitCode = 1;
}
