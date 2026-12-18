import { isMarketingReportInterruption } from "./marketing-report-interruption.js";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  bindRequirementContract, frozenSegmentContract, requirementCast, requirementHash,
  requirementRecord, verifiedRequirementContract, type RequirementRecord,
} from "./requirement-contract.js";
import { captureRequirementTheme, requirementThemeApprovalPayload, type RequirementApprovedTheme } from "./requirement-authority.js";
import type { PrdAuthority } from "./prd-authority.js";
import type { ConfirmationHandler } from "./confirmation.js";
import { promptContractManifestHash, sha256Json, validatePromptContract, type PromptContract } from "./prompt-contract.js";
import { archiveReviewedMarketingPrompts } from "./marketing-resume-archive.js";
import { legacyG6DraftProjection } from "./marketing-g6-draft.js";

/** Private server input. The server verifies the source output digest before handing it to Studio. */
export interface MarketingResume {
  researchProfiles?: PrdAuthority["marketingResearchProfiles"];
  previousOutput: Record<string, unknown>;
  /** Server-verified earlier interruptions on this exact attempt, newest first. */
  fusionHistory?: Array<{ priorDirectory: string; priorFiles: Array<{ path: string; sha256: string; bytes?: number }> }>;
  resumeGate?: "G2_THEME" | "G3_INSIGHT" | "G4_PRD" | "G6_PROMPT" | "G7_FINAL";
  note: string;
  directory: string;
}

function fail(message: string): never {
  throw Object.assign(new Error("MARKETING_G3_RESUME_INVALID: " + message), { retryable: false });
}

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

function readOriginal(file: string, digest: unknown, limit = 8_000_000): string {
  if (realpathSync(file) !== file) fail("原件路径经过链接");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.nlink !== 1 || stat.size > limit) fail("原件类型或长度非法");
    const bytes = readFileSync(fd);
    if (bytes.length !== stat.size || sha(bytes) !== digest || realpathSync(file) !== file
      || statSync(file).ino !== stat.ino || !bytes.equals(Buffer.from(bytes.toString("utf8")))) fail("原件字节或引用发生变化");
    return bytes.toString("utf8");
  } finally { closeSync(fd); }
}

function gateOriginal(value: unknown, key: string, authority: PrdAuthority, passed: boolean, directory = path.dirname(authority.marketing.g1Artifact.path)) {
  const gate = requirementRecord(value, key);
  const { g1Artifact } = authority.marketing;
  const file = path.join(directory, key + ".md");
  const auto = requirementRecord(gate.autoApproval, key + " 自动审核");
  const dispatch = requirementRecord(gate.dispatchEvidence, key + " 调用证明");
  const refs = Array.isArray(gate.evidence) ? gate.evidence.map(ref => requirementRecord(ref, "审核原件")) : [];
  const own = refs.filter(ref => ref.path === file && ref.scope === "complete-text");
  const outcome = passed ? "passed" : gate.status === "blocked" ? "blocked" : "repair";
  if (gate.gate !== key || gate.status !== (passed ? "passed" : outcome === "blocked" ? "blocked" : "failed") || gate.approved !== passed
    || gate.via !== "llm" || gate.degraded !== false || !gate.model || gate.rerun !== (outcome === "repair")
    || auto.authority !== "system_auto_approval" || auto.gateKey !== key || auto.outcome !== outcome
    || own.length !== 1 || own[0]!.sha256 !== auto.artifactSha256
    || auto.factHash !== auto.artifactSha256 || auto.expectedFactHash !== auto.artifactSha256
    || refs.filter(ref => ref.path === g1Artifact.path && ref.scope === "complete-text" && ref.sha256 === g1Artifact.sha256).length !== 1
    || dispatch.receiptUnverified !== false || !Array.isArray(gate.receipts) || !gate.receipts.length
    || dispatch.invocations !== gate.receipts.length || gate.receipts.some(item => {
      const receipt = requirementRecord(item, "审核回执");
      return receipt.modelId !== gate.model || !receipt.responseId || receipt.finishReason !== "stop"
        || ![receipt.requestHash, receipt.responseHash].every(hash => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash));
    })) fail(key + " 缺少原始审核回执或证据摘要不一致");
  return { gate, content: readOriginal(file, auto.artifactSha256), verify: () => readOriginal(file, auto.artifactSha256) };
}

/** Recover the original JSON order for display only. Scope and all customer values must still agree. */
function verifiedPayload(authority: PrdAuthority, draft: string, content: string) {
  const start = content.lastIndexOf("\n```json\n");
  if (start < 0 || !content.endsWith("\n```")) fail("G2 缺少冻结附件");
  const annex = requirementRecord(JSON.parse(content.slice(start + 9, -4)), "G2 冻结附件");
  if (requirementHash(annex.brief) !== requirementHash(authority.metadata.brief)
    || requirementHash(annex.scope) !== requirementHash(authority.marketing.scope)) fail("G2 客户简报或作用域已经变化");
  const formatted = requirementThemeApprovalPayload({
    ...authority, metadata: { ...authority.metadata, brief: annex.brief },
    marketing: { ...authority.marketing, scope: annex.scope as PrdAuthority["marketing"]["scope"] },
  }, draft);
  if (formatted !== content) fail("G2 主题、原始客户需求或 G1 引用与原件不符");
}

const annexHeading = "\n\n## 同轮营销修订附录（供独立核验）\n";
const isHash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function priorDirectory(previous: RequirementRecord, authority: PrdAuthority) {
  const { scope, g1Artifact } = authority.marketing;
  const root = path.dirname(g1Artifact.path);
  if (previous.insightContinuation === undefined) return root;
  const link = requirementRecord(previous.insightContinuation, "上次续办归档");
  if (link.runId !== scope.runId || link.attempt !== scope.attempt || !isHash(link.sourceOutputSha256)) {
    fail("上次续办不属于本轮或来源摘要不完整");
  }
  return path.join(root, "g3-continuation", link.sourceOutputSha256);
}

/** A second G4 repair retains the first successful G3, possibly two or more
 * revisions back. The server authenticates that chain before calling Studio. */
function retainedDirectory(value: unknown, root: string, key: "G2_THEME" | "G3_INSIGHT" | "G4_PRD") {
  const gate = requirementRecord(value, key + " 通过证据");
  const refs = Array.isArray(gate.evidence) ? gate.evidence.map(item => requirementRecord(item, key + " 证据")) : [];
  const files = refs.filter(ref => typeof ref.path === "string" && path.basename(ref.path) === key + ".md");
  if (files.length !== 1) fail(key + " 原件必须唯一");
  const dir = path.dirname(files[0]!.path as string);
  if (dir === root) return dir;
  if (!isHash(path.basename(dir)) || path.dirname(dir) !== path.join(root, "g3-continuation")) fail(key + " 不在同轮续办目录内");
  return dir;
}

/** Read the exact hash-pinned snapshots. A sidecar alone is never an approval. */
function hasSnapshot(previous: RequirementRecord, step: string): boolean {
  return Array.isArray(previous.insightArtifacts) && previous.insightArtifacts.some(item => {
    const ref = requirementRecord(item, "原生归档");
    return typeof ref.path === "string" && path.basename(ref.path).startsWith(step + "-");
  });
}

function nativeBytes(previous: RequirementRecord, dir: string, step: string) {
  const refs = Array.isArray(previous.insightArtifacts)
    ? previous.insightArtifacts.map(item => requirementRecord(item, "原生归档")) : [];
  const file = path.join(dir, "native", step + "-1.json");
  const matches = refs.filter(item => typeof item.path === "string" && path.basename(item.path).startsWith(step + "-"));
  const ref = matches[0];
  if (!ref || matches.length !== 1 || ref.path !== file || !isHash(ref.sha256)) fail(step + " 快照缺失、重复或路径不符");
  const verify = () => {
    const text = readOriginal(file, ref.sha256, 32 * 1024 * 1024);
    if (Buffer.byteLength(text) !== ref.bytes) fail(step + " 快照长度不符");
    return text;
  };
  const text = verify();
  if (text.includes('"[redacted]"')) fail(step + " 原件含不可恢复字段");
  return { data: JSON.parse(text) as unknown, verify };
}

function nativeSnapshot(previous: RequirementRecord, dir: string, step: string) {
  const { data, verify } = nativeBytes(previous, dir, step);
  return { data: requirementRecord(data, step + " 原件"), verify };
}

function verifyInsightReport(generated: string, archived: string, sceneHash: string, initial: boolean) {
  // The native renderer owns one clock field and the bridge may have attached a
  // syntax-correction receipt after the complete contract. Neither changes the draft.
  const timestamp = /^(# 业务需求对齐清单\n\n> 系统: [^\n]+\n> 生成时间: )\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\n/;
  const comparable = (s: string) => s.replace(timestamp, "$1\n");
  const text = comparable(archived), draft = comparable(generated);
  if (!draft.trim() || !text.startsWith(draft)) fail("恢复的 G3 与原审核稿不符");
  let tail = text.slice(draft.length);
  const receipt = /^\n\n## 原生场景(?:Chat 单分隔符校正|单分隔符校正|多分隔符校正|格式重生成)证据\n([^\n]+)\n/.exec(tail);
  if (receipt) {
    if (JSON.parse(receipt[1]!).sceneHash !== sceneHash) fail("G3 场景校正来源不匹配");
    tail = tail.slice(receipt[0].length);
  }
  if (initial && !tail) return;
  if (initial || !tail.startsWith(annexHeading) && !tail.startsWith("\n\n## 同轮 G3 退修补充材料（供独立核验）\n")) {
    fail("原审 G3 修订附录缺失或未绑定");
  }
}

/** Replay data through the ordinary G3 renderer and PRD authority bridge. Never
 * invoke discovery, ProfileResolver, the host reviewer or their retries again. */
function prepareApprovedInsight(previous: RequirementRecord, directory: string, authority: PrdAuthority, content: string, initial: boolean) {
  const discovery = nativeSnapshot(previous, directory, "discovery");
  const requirements = nativeSnapshot(previous, directory, "requirements");
  const approval = nativeSnapshot(previous, directory, "G3");
  const decision = approval.data;
  const list = requirementRecord(decision.requirementList, "G3 已审需求清单");
  const confirmation = requirementRecord(previous.vendorConfirmations ?? {}, "原始确认记录").requirementList;
  if (decision.approved !== true || typeof decision.reason !== "string" || !decision.reason.trim()
    || typeof decision.reviewedAt !== "string" || !Number.isFinite(Date.parse(decision.reviewedAt))
    || !Array.isArray(decision.suggestions) || decision.suggestions.length || decision.fatal
    || decision.adjustments != null || !Array.isArray(requirements.data.keyPoints) || !requirements.data.keyPoints.length
    || discovery.data.degraded || discovery.data._degraded) fail("原生 G3 确认或合同缺失");
  if (confirmation !== undefined) {
    const old = requirementRecord(confirmation, "G3 原始通过决定");
    // The native loop adds emotionProfile to the live list after review.
    const { emotionProfile: _later, ...original } = requirementRecord(old.requirementList, "G3 原始清单");
    if (requirementHash({ ...old, requirementList: original }) !== requirementHash(decision)) fail("G3 决定与归档冲突");
  }
  const verify = () => { discovery.verify(); requirements.verify(); approval.verify(); };
  let pending: string | undefined, restored = false;
  const restoreApproval = (markdown: string) => {
    verify();
    if (!pending || markdown !== pending || restored) fail("G3 原决定只能绑定一次");
    restored = true;
    return { approved: decision.approved === true, reason: decision.reason as string, suggestions: [] };
  };
  function bind(instance: RequirementRecord, ready: () => boolean) {
    const engine = requirementRecord(instance.requirementDiscoveryEngine, "原生洞察引擎");
    const sanitize = engine._sanitizeUpstreamFields, confirm = instance._confirmRequirementList;
    if (typeof sanitize !== "function" || typeof confirm !== "function" || typeof engine.discover !== "function"
      || typeof instance._convertDiscoveryToRequirementList !== "function") fail("缺少 G3 原生入口");
    let liveDiscovery: RequirementRecord | undefined, liveList: RequirementRecord | undefined;
    let source: unknown, sceneHash: string;
    engine.discover = async function(this: unknown, upstream: unknown) {
      verify();
      if (!ready() || this !== engine || liveDiscovery
        || requirementHash(Reflect.apply(sanitize, engine, [upstream])) !== requirementHash(discovery.data.upstreamFields)) {
        fail("洞察上游输入与已审主题不一致");
      }
      source = upstream;
      return liveDiscovery = structuredClone(discovery.data);
    };
    instance._convertDiscoveryToRequirementList = async function(this: unknown, actual: unknown, upstream: unknown, metadata: unknown) {
      verify();
      if (this !== instance || !liveDiscovery || actual !== liveDiscovery || source !== upstream || liveList
        || requirementHash(actual) !== requirementHash(discovery.data)) fail("洞察归档和清单调用不一致");
      const frozen = authority.metadata;
      const brief = requirementRecord(frozen.brief ?? {}, "冻结 Brief");
      const audience = typeof brief.audience === "string" && brief.audience.trim() ? brief.audience : null;
      // Reapply the original deterministic timing and contract projection. The
      // last key point was appended by bindRequirementContract after discovery.
      const base = structuredClone(requirements.data);
      base.keyPoints = (base.keyPoints as unknown[]).slice(0, -1);
      const bound = bindRequirementContract(base, actual, upstream, metadata, requirementCast(frozen).hash,
        audience, frozenSegmentContract(brief, brief.duration));
      const contract = verifiedRequirementContract(bound, metadata, actual);
      if (requirementHash(bound) !== requirementHash(requirements.data)) fail("原生需求合同无法无损恢复");
      sceneHash = contract.sceneStructureHash;
      return liveList = bound;
    };
    instance._confirmRequirementList = async function(this: unknown, markdown: string, actual: unknown) {
      verify();
      if (this !== instance || !liveList || actual !== liveList || pending || restored
        || requirementHash(actual) !== requirementHash(list)) fail("G3 确认内容已变化或重复请求");
      verifyInsightReport(markdown, content, sceneHash, initial);
      pending = markdown;
      const result = requirementRecord(await Reflect.apply(confirm, instance, [markdown, actual]), "G3 批准绑定");
      pending = undefined;
      verify();
      if (!restored || result.approved !== true || result.requirementList !== actual || result.reason !== decision.reason
        || requirementHash(actual) !== requirementHash(list)) fail("原生 G3 批准未绑定");
      return { ...decision, requirementList: actual };
    };
  }
  return { verify, bind, restoreApproval, approved: () => restored && !pending };
}

/** G6 decisions are prompt-quality decisions, not producer dispatches. The
 * host rechecks their complete contract chain and model outcomes separately. */
function rejectedPrompts(value: unknown, dir: string, runId: string) {
  const gate = requirementRecord(value, "G6 退修证据");
  const receipt = requirementRecord(gate.autoApproval, "G6 审批证据");
  const quality = requirementRecord(gate.promptQuality, "G6 逐镜审核");
  const blocked = gate.status === "blocked";
  if (gate.gate !== "G6_PROMPT" || gate.approved !== false || (!blocked && gate.status !== "failed")
    || gate.via !== "llm" || gate.degraded !== false || quality.mode !== "enforce"
    || typeof gate.decisionId !== "string" || !gate.decisionId || quality.decisionId !== gate.decisionId
    || receipt.authority !== "system_auto_approval" || receipt.gateKey !== gate.gate
    || receipt.outcome !== (blocked ? "blocked" : "repair") || !isHash(receipt.artifactSha256)
    || receipt.artifactSha256 !== receipt.factHash || receipt.artifactSha256 !== receipt.expectedFactHash) {
    fail("缺少已核验的 G6 退修决定");
  }
  const verify = () => readOriginal(path.join(dir, "G6_PROMPT.md"), receipt.artifactSha256);
  verify();
  return { gate, quality, runId, verify };
}

function matchesContractPath(value: unknown, folder: string, id: string, proof: RequirementRecord): value is string {
  const file = (name: string) => path.join(folder, "prompt-contract-" + name + ".json");
  // Legacy files are accepted only on exact equality. The caller pins the
  // original bytes, rejects duplicate paths, and checks the full id inside.
  return value === file(id) || (proof.orderedShotIds === undefined && id.length > 120 && value === file(id.slice(0, 120)));
}

function checkOrderProof(refs: RequirementRecord[], proof: RequirementRecord, hashes: RequirementRecord) {
  const ids = refs.map(ref => ref.shotId);
  const supplied = proof.orderedShotIds;
  const current = supplied !== undefined || hashes.order !== undefined;
  if (current && (!Array.isArray(supplied) || supplied.length !== ids.length
    || ids.some((id, i) => id !== supplied[i]) || sha256Json(ids) !== hashes.order)
    || (current || hashes.contracts !== undefined)
      && sha256Json(refs.map(({ shotId, sha256 }) => ({ shotId, sha256 }))) !== hashes.contracts) {
    fail("G6 原件的镜头顺序或合同摘要不匹配");
  }
}

/** A rejected package may contain valid repairs alongside shots that did not
 * compile. Only the three fields written back by the worker may change. This
 * restores a draft for another G6 decision, never an approval. */
function repairedPrompts(dir: string, rejection: ReturnType<typeof rejectedPrompts>,
  source: RequirementRecord[], reviewed: RequirementRecord[]) {
  const { gate, quality, runId } = rejection;
  const proof = requirementRecord(quality.evidence, "G6 退修合同证据");
  const hashes = requirementRecord(proof.sha256, "G6 退修合同摘要");
  const folder = path.join(dir, "prompt-quality");
  const originals = new Map<string, string>();
  const pin = (file: string, digest: unknown) => {
    if (!isHash(digest) || originals.has(file) || !Array.isArray(gate.evidence)
      || gate.evidence.filter(ref => ref?.path === file && ref.scope === "complete-text" && ref.sha256 === digest).length !== 1) {
      fail("G6 退修原件重复或不在本轮证据内");
    }
    originals.set(file, digest);
    return JSON.parse(readOriginal(file, digest));
  };
  if (!["stalled", "rejected"].includes(String(quality.status)) || quality.g6Eligible !== false
    || quality.renderEligible !== false || proof.status !== quality.status || proof.mode !== quality.mode
    || proof.decisionPath !== path.join(folder, "prompt-quality-decision.json")
    || !Array.isArray(proof.contracts) || proof.contracts.length !== source.length) fail("G6 退修证据不匹配");
  const decision = requirementRecord(pin(proof.decisionPath, hashes.decision), "G6 退修原始决定");
  if (decision.status !== "rejected" || decision.id !== gate.decisionId || decision.runId !== runId
    || decision.stageRunId !== runId + ":g6" || decision.gateId !== gate.gate) fail("G6 退修决定不属于本轮");
  const refs = proof.contracts.map(item => requirementRecord(item, "G6 退修逐镜合同"));
  checkOrderProof(refs, proof, hashes);
  if (!isHash(hashes.contracts)) {
    fail("G6 退修合同摘要不匹配");
  }
  const contracts = refs.map((ref, i) => {
    const before = source[i]!, after = reviewed[i]!, id = before.shotId ?? before.shot_id;
    if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || id.includes("..")
      || ref.shotId !== id || !matchesContractPath(ref.path, folder, id, proof)) {
      fail("G6 退修合同镜号、顺序或路径不匹配");
    }
    const contract = pin(ref.path, ref.sha256) as PromptContract;
    if (contract?.shotId !== id || requirementHash(contract) !== requirementHash(ref.contract)) fail("G6 退修合同原件不匹配");
    // Older workers kept the original card even after an internal repair.
    // A hard compile error also leaves the original unchanged. Neither needs
    // (or grants) permission to import any text from the contract.
    if (requirementHash(before) === requirementHash(after)) return contract;
    const fields = requirementRecord(after.fields, "G6 修订字段");
    const expected = { ...requirementRecord(before.fields, "G6 送审字段") };
    if (contract.request?.shotId !== id || contract.request.parameters?.duration_sec !== before.duration
      || !Number.isSafeInteger(before.duration) || Number(before.duration) <= 0
      || !Array.isArray(contract.bindings) || !validatePromptContract(contract).valid) fail("G6 修订镜头合同不完整");
    for (const { field, valueSha256 } of contract.bindings) {
      if (!Object.hasOwn(fields, field) || sha256Json(fields[field]) !== valueSha256) fail("G6 修订字段摘要不符");
      expected[field] = fields[field];
    }
    if (requirementHash(after) !== requirementHash({ ...before, fields: expected,
      prompt: contract.prompt, promptCharCount: contract.prompt.length })) fail("G6 修订内容与合同或原镜头不符");
    return contract;
  });
  if (!Array.isArray(gate.promptContract) || promptContractManifestHash(contracts) !== decision.artifactManifestHash
    || sha256Json(gate.promptContract) !== decision.artifactManifestHash) fail("G6 退修合同清单已变化");
  return () => { for (const [file, digest] of originals) readOriginal(file, digest); };
}

/** G4's execution plan records the hash of both pre-unification policy inputs.
 * Keep that exact approved hash. Never invent the underlying threshold arrays. */
function approvedQuality(content: string) {
  const parts = content.split("\n## 本次 G4 执行与核验计划原文\n\n");
  const match = parts.length === 2 && /^[\s\S]*?\x60\x60\x60json\n([\s\S]*?)\n\x60\x60\x60\n/.exec(parts[1]!);
  if (!match) fail("缺少已审 G4 执行计划原文");
  const plan = requirementRecord(JSON.parse(match[1]!), "G4 执行计划");
  const quality = requirementRecord(plan.qualityPolicy, "G4 质量策略");
  if (plan.status !== "plan-only-not-executed" || !isHash(quality.sourceHash)
    || typeof quality.fallbackTrigger !== "string" || !quality.fallbackTrigger.trim()) fail("G4 原质量策略不完整");
  return { thresholds: quality.thresholds, fallbackTrigger: quality.fallbackTrigger, sourceHash: quality.sourceHash };
}

/** Reuse completed model work, never a prior G6 decision. The live G6 handler
 * still enforces rendering policy, repairs, equipment and review contracts. */
function completedProduction(previous: RequirementRecord, dir: string, rejection?: ReturnType<typeof rejectedPrompts>) {
  const source = hasSnapshot(previous, "g6-source") ? nativeBytes(previous, dir, "g6-source") : undefined;
  const revision = hasSnapshot(previous, "g6-reviewed") ? nativeBytes(previous, dir, "g6-reviewed") : undefined;
  if (revision && (!source || !rejection)) fail("已存 G6 退修包缺少原送审稿或退修决定");
  if (!hasSnapshot(previous, "production")) {
    if (source || previous.insightInterruption === undefined) fail("G6 已送审但缺少制作原件，禁止重做生产");
    return;
  }
  const blueprint = nativeSnapshot(previous, dir, "blueprint");
  const production = nativeSnapshot(previous, dir, "production");
  const result = production.data;
  const identity = (rows: unknown) => {
    if (!Array.isArray(rows) || !rows.length) fail("已完成制作缺少逐镜原件");
    const ids = new Set<string>();
    return rows.map(row => {
      const shot = requirementRecord(row, "制作镜头"), id = shot.shotId ?? shot.shot_id;
      if (typeof id !== "string" || !id.trim() || ids.has(id) || shot.degraded === true || shot._degraded
        || (shot.shot_id !== undefined && id !== shot.shot_id)) fail("制作镜号缺失、重复、冲突或降级");
      ids.add(id);
      return id;
    });
  };
  if (result.success !== true || result.degraded !== false || result._degraded || !result.stages
    || !Array.isArray(blueprint.data.scenes) || !blueprint.data.scenes.length) fail("制作归档未完成或已降级");
  const ids = requirementHash(identity(result.shots));
  if (requirementHash(identity(result.prompts)) !== ids
    || (source && requirementHash(identity(source.data)) !== ids)) fail("G6 镜头、提示词和送审包不一致");
  if (revision && requirementHash(identity(revision.data)) !== ids) fail("G6 退修镜头和送审包不一致");
  const verifyRepairs = revision && source && rejection && requirementHash(revision.data) !== requirementHash(source.data)
    ? repairedPrompts(dir, rejection, source.data as RequirementRecord[], revision.data as RequirementRecord[]) : undefined;
  const draft = verifyRepairs ? revision : source;
  // An approved package belongs exclusively to finalReview. No editing or
  // reusing a contradictory native approval on a rejected/interrupted G6.
  const confirmed = requirementRecord(previous.vendorConfirmations ?? {}, "原始确认记录").prompts;
  if (confirmed != null && requirementRecord(confirmed, "G6 原始决定").approved === true
    || rejection?.quality.g6Eligible === true || rejection?.quality.status === "passed") fail("不得重送已批准的 G6 镜头");
  const project = source && legacyG6DraftProjection(blueprint.data, source.data as RequirementRecord[]);
  const verify = () => { blueprint.verify(); production.verify(); source?.verify(); revision?.verify(); verifyRepairs?.(); };
  let reused = false, reviewed = false;
  const bind = (system: RequirementRecord, ready: () => unknown) => {
    const engine = requirementRecord(system.productionEngine, "原生制作引擎");
    if (typeof engine.produce !== "function") fail("原生制作入口缺失");
    engine.produce = async function(this: unknown, actual: unknown) {
      verify();
      if (this !== engine || reused || !actual || actual !== ready()
        || requirementHash(actual) !== requirementHash(blueprint.data)) fail("制作蓝图与本轮已审剧本不一致或重复进入");
      reused = true;
      const copy = structuredClone(result);
      // Native shot metadata and the prompt array travel separately to G7.
      project?.(copy.shots as RequirementRecord[]);
      project?.(copy.prompts as RequirementRecord[]);
      return copy;
    };
    // A complete source package includes the result of the title optimizer.
    // Do not re-dispatch that model to reconstruct the same input.
    if (source && typeof system._optimizeOpeningTitle === "function") {
      system._optimizeOpeningTitle = async function(this: unknown, production: unknown) {
        verify();
        if (this !== system || !reused || requirementHash(identity(requirementRecord(production, "制作结果").prompts)) !== ids) {
          fail("片头恢复与实际镜号不匹配");
        }
      };
    }
  };
  const restorePrompts = (prompts: RequirementRecord[]) => {
    verify();
    if (!reused || reviewed || requirementHash(identity(prompts)) !== ids) fail("G6 镜头顺序、数量或恢复状态不一致");
    // Keep the exact array used by the vendor through G7. Discard newly
    // derived presentation fields in favor of the hash-bound G6 input.
    if (draft) {
      const copy = structuredClone(draft.data as RequirementRecord[]);
      project?.(copy);
      prompts.splice(0, prompts.length, ...copy);
    }
    reviewed = true;
  };
  return { bind, verify, restorePrompts };
}

/** Recheck the original blueprint locally. The native validator requires a
 * protagonist even when the approved cast explicitly excludes everyone.
 * Preserve the original report and require every other check in that case. */
function revalidatedScript(script: RequirementRecord, prd: RequirementRecord, authority: PrdAuthority) {
  const validation = script.validation as RequirementRecord | undefined;
  if (typeof validation?.passed !== "boolean" || script.degraded !== false || script.degradeReason
    || typeof script.blueprint !== "string" || (validation.passed ? script.repairPlan != null : !script.repairPlan)) return false;
  const empty = (value: unknown) => Array.isArray(value) && value.length === 0;
  const cast = requirementCast(authority.metadata);
  if (!validation.passed && cast.mode !== "none") return false;
  const contract = requirementRecord(prd._workloomRequirementContract, "G4 选角合同");
  const source = requirementRecord(prd._workloomPrdAuthority, "G4 来源");
  const intent = requirementRecord(script.userIntent, "剧本需求");
  const metadata = requirementRecord(intent.metadata, "剧本选角");
  if (source.castHash !== cast.hash || requirementHash(contract.cast) !== requirementHash(cast)
    || source.requirementContractHash !== contract.hash || !isHash(contract.hash)
    || source.characterSystemHash !== requirementHash(prd.characterSystem)
    || (cast.mode === "none" && !empty(requirementRecord(prd.characterSystem, "G4 人物").characters))
    || requirementCast(metadata).hash !== cast.hash || requirementHash(metadata._prd) !== requirementHash(prd)) return false;

  const load = createRequire(import.meta.url);
  const { ScriptBlueprint } = load("../../../vendor/supermickey/hyperreality-system/engines/script-engine/core/script-blueprint.js");
  const { ScriptValidator } = load("../../../vendor/supermickey/hyperreality-system/engines/script-engine/core/script-validator.js");
  const { ScriptBlueprintAdapter } = load("../../../vendor/supermickey/hyperreality-system/engines/script-engine/core/adapter.js");
  const blueprint = ScriptBlueprint.fromJSON(script.blueprint);
  if (blueprint.toJSON() !== script.blueprint || !blueprint.blueprint_id || !intent.intent_id || blueprint.intent_ref !== intent.intent_id
    || requirementHash(blueprint.meta._metadata?._prd) !== requirementHash(prd)
    || !Array.isArray(blueprint.character_system.characters) || !Array.isArray(blueprint.structure.scenes)
    || requirementHash(blueprint.character_system.characters.map((c: RequirementRecord) => [c.character_id, c.name]))
      !== requirementHash(cast.characters.map(c => [c.id, c.name]))
    || (cast.mode === "none" && blueprint.structure.scenes.some((scene: RequirementRecord) => !empty(scene.characters)))
    || !blueprint.validate().valid) return false;

  const sameReport = (original: unknown, replayed: RequirementRecord) => {
    const { timestamp } = requirementRecord(original, "剧本核验记录");
    return typeof timestamp === "string" && Number.isFinite(Date.parse(timestamp))
      && requirementHash(original) === requirementHash({ ...replayed, timestamp });
  };
  const validator = new ScriptValidator();
  const checked = validator.validate(blueprint);
  if (!sameReport(validation, checked)) return false;
  const failed = checked.checks.filter((check: RequirementRecord) => check.passed !== true);
  if (!validation.passed && (failed.length !== 1 || failed[0].name !== "has_protagonist" || failed[0].category !== "character"
    || failed[0].severity !== "critical" || failed[0].passed !== false || checked.overall_score < 60
    || requirementHash(script.repairPlan) !== requirementHash(validator.generateRepairPlan(checked)))) {
    return false;
  }
  const adapter = new ScriptBlueprintAdapter();
  const adapted = adapter.adapt(blueprint);
  const report = adapter.generateReport(adapted);
  return report.adaptation_status === "success" && report.characters_count === cast.characters.length && empty(report.warnings)
    && requirementHash(adapted) === requirementHash(script.adapted) && sameReport(script.report, report);
}

/** Only the server can reconcile the original refused request. Its private
 * projection pins the previous draft but supplies no G4 approval. */
function interruptedPrd(previous: RequirementRecord, dir: string, resumeGate: string) {
  if (previous.insightInterruption === undefined) return;
  const interruption = requirementRecord(previous.insightInterruption, "中断记录");
  const fusion = interruption.dispatchOutcome === "fusion-invalid";
  if (!fusion && interruption.dispatchOutcome !== "provider-refused") return;
  const { reportSha256, refusalSha256 } = interruption;
  const recovery = previous.providerRecovery === undefined ? undefined : requirementRecord(previous.providerRecovery, "拒绝核账记录");
  const settled = fusion ? requirementRecord(previous.fusionRecovery, "融合异常记录") : undefined;
  const confirmations = requirementRecord(previous.vendorConfirmations ?? {}, "原生确认记录");
  if (resumeGate !== "G4_PRD" || interruption.gate !== resumeGate || Object.keys(interruption).length !== 4
    || !isHash(reportSha256)
    || (settled ? !isHash(interruption.exceptionSha256) || recovery !== undefined
      || settled.exceptionSha256 !== interruption.exceptionSha256
      || !isHash(settled.journalSha256) || !isHash(settled.diagnosticSha256)
      || !Number.isSafeInteger(settled.settlements) || Number(settled.settlements) <= 0
      : !isHash(refusalSha256) || reportSha256 === refusalSha256)
    || recovery && (recovery.requestHash !== refusalSha256 || recovery.status !== 402
      || recovery.code !== "insufficient_balance_error" || recovery.taskHoldPreserved !== true)
    || previous.insightContinuation === undefined || !hasSnapshot(previous, "script")
    || ["production", "g6-source", "g6-reviewed"].some(step => hasSnapshot(previous, step))
    || ["prd", "prompts", "preproduction"].some(key => Object.hasOwn(confirmations, key))) {
    fail("上游拒绝记录与 G4 原稿重审断点不一致");
  }
  const verify = () => readOriginal(path.join(dir, "G4_PRD.md"), reportSha256);
  return { content: verify(), verify };
}

function prepareApprovedPrd(previous: RequirementRecord, dir: string, content: string, initial: boolean,
  authority: PrdAuthority, ready: () => boolean, rejection?: ReturnType<typeof rejectedPrompts>, recheck = false) {
  const generated = nativeSnapshot(previous, dir, "prd");
  const approval = nativeSnapshot(previous, dir, "G4");
  const decision = approval.data, final = requirementRecord(decision.prd, "G4 批准稿");
  const previousDecision = requirementRecord(previous.vendorConfirmations ?? {}, "实际审批记录").prd;
  if (decision.approved !== true || typeof decision.reviewedAt !== "string" || !Number.isFinite(Date.parse(decision.reviewedAt))
    || !Array.isArray(decision.suggestions) || decision.suggestions.length || decision.adjustments != null
    || typeof decision.reason !== "string" || !decision.reason.trim() || decision.fatal
    || (previousDecision !== undefined && requirementHash(previousDecision) !== requirementHash(decision))) {
    fail("原生 G4 审批决定与归档不一致");
  }
  const quality = approvedQuality(content);
  const script = hasSnapshot(previous, "script") ? nativeSnapshot(previous, dir, "script") : undefined;
  const production = completedProduction(previous, dir, rejection);
  const scenes = (script?.data.adapted as RequirementRecord | undefined)?.scenes;
  const reusableScript = script && Array.isArray(scenes) && scenes.length && script.data.report
    && !script.data.degraded && !script.data._degraded
    && ((!recheck && (script.data.validation as RequirementRecord | undefined)?.passed === true)
      || revalidatedScript(script.data, final, authority));
  if (production && !reusableScript) fail("已完成制作缺少同轮有效剧本");
  const verify = () => { generated.verify(); approval.verify(); script?.verify(); production?.verify(); };
  let live: RequirementRecord | undefined, requested = false, confirmed = false;
  const restore = () => {
    verify();
    if (!ready() || live) fail("G4 原件只能在原 G3 绑定后恢复一次");
    live = structuredClone(generated.data);
    return { prd: live, quality };
  };
  const confirm = (markdown: unknown, actual: RequirementRecord) => {
    verify();
    if (requested || !live || live !== actual || requirementHash(actual) !== requirementHash(final)
      || typeof markdown !== "string" || !markdown.trim() || (initial ? content !== markdown : !content.startsWith(markdown + annexHeading))) {
      fail("G4 版本、原始审核稿或本轮主题不匹配");
    }
    requested = true;
    // A native snapshot alone never restores the missing independent review.
    if (recheck) return;
    return { ...decision, prd: actual };
  };
  const accept = (verdict: RequirementRecord) => {
    verify();
    if (!requested || confirmed || !live || verdict.prd !== live || verdict.approved !== true
      || verdict.fatal || verdict.adjustments != null || !Array.isArray(verdict.suggestions) || verdict.suggestions.length
      || typeof verdict.reason !== "string" || !verdict.reason.trim()
      || typeof verdict.reviewedAt !== "string" || !Number.isFinite(Date.parse(verdict.reviewedAt))
      || requirementHash(live) !== requirementHash(final)) fail("G4 审核未绑定本轮原稿");
    confirmed = true;
  };
  const bind = (system: RequirementRecord) => {
    const generator = requirementRecord(system.prdGenerator, "G4 原生生成器");
    if (approvedPrds.has(generator)) fail("重复绑定 G4 生成器");
    approvedPrds.set(generator, { authority, content: recheck ? undefined : content, restore, confirm, accept });
    // The script itself has no independent approval. Reuse only a completed
    // native script. A failure before that point still runs the real writer.
    const engine = requirementRecord(system.scriptEngine, "原生剧本引擎"), process = engine.process;
    if (typeof process !== "function") fail("原生剧本入口缺失");
    let entered = false, adapted: unknown;
    production?.bind(system, () => {
      verify();
      if (!confirmed || !entered || !adapted || requirementHash(live) !== requirementHash(final)) fail("制作缺少原 G4 或剧本");
      return adapted;
    });
    engine.process = async function(this: unknown, intent: unknown, metadata: unknown, ...args: unknown[]) {
      verify();
      const current = requirementRecord(metadata, "当前剧本输入");
      if (!confirmed || entered || this !== engine || current._prd !== live || requirementHash(live) !== requirementHash(final)) {
        fail("剧本必须使用唯一的同轮已审 PRD");
      }
      entered = true;
      if (script && reusableScript) {
        const restored = structuredClone(script.data);
        adapted = restored.adapted;
        return restored;
      }
      return Reflect.apply(process, this, [intent, metadata, ...args]);
    };
  };
  return { verify, bind, restorePrompts: production?.restorePrompts };
}

interface BoundPrd {
  authority: PrdAuthority;
  content: string | undefined;
  restore(): { prd: RequirementRecord; quality: ReturnType<typeof approvedQuality> };
  confirm(markdown: unknown, prd: RequirementRecord): RequirementRecord | undefined;
  accept(verdict: RequirementRecord): void;
}
// Not transferable through metadata or JSON. Only the exact generator and
// private authority of this verified attempt can enter the replay branch.
const approvedPrds = new WeakMap<object, BoundPrd>();
export function approvedMarketingPrd(generator: object, authority: PrdAuthority) {
  const saved = approvedPrds.get(generator);
  if (saved && saved.authority !== authority) fail("跨运行借用 G4 原件");
  return saved;
}

/** Reuse the vendor's read-only post-fusion check. A second telemetry write
 * or another selection pass would double count the original G6 review. */
function finalDirections(prompts: RequirementRecord[], production?: RequirementRecord) {
  const { routeAndEnhance } = createRequire(import.meta.url)(
    "../../../vendor/supermickey/hyperreality-system/skills/hollywood-cinematography/cinematography-skill-router.js");
  const report = requirementRecord(routeAndEnhance(structuredClone(prompts)).report, "摄影指令核验");
  const records = Array.isArray(report.details) ? report.details.map(r => requirementRecord(r, "摄影指令记录")) : [];
  const previous = production ? requirementRecord(production.stages, "制作阶段") : undefined;
  const expected = previous?.skillPrematch;
  const fusion = previous?.phase3Fusion;
  const bound = Array.isArray(expected) || (fusion && requirementRecord(fusion, "提示词融合").status === "passed");
  const byId = new Map(records.map(r => [r.shotId, r]));
  if (records.length !== prompts.length || byId.size !== records.length || records.some((r, i) =>
    r.status === "failed" || r.status === "unverified" && (bound || prompts[i]!._workloomSkillPlan || prompts[i]!._cinematicDirectives))
    || Array.isArray(expected) && (expected.length !== records.length || new Set(expected.map(p => p.shotId)).size !== records.length
      || expected.some(p => {
        const actual = byId.get(p.shotId);
        return !actual || actual.directiveHash !== p.directiveHash || actual.contextHash !== p.contextHash;
      }))) fail("摄影指令与本次已批准镜头不一致");
  return { ...report, visualReview: "unverified", status: records.some(r => r.status === "unverified")
    ? "unverified" : report.enhancedShots ? "passed" : "not_applicable" };
}

/** The server authenticates the complete decision chain. Re-bind the approved
 * G6 contract to the native, post-repair array before and after the G7 callback.
 * No vendor creation, model dispatch or G6 review is needed on this path. */
function finalReview(previous: RequirementRecord, gates: RequirementRecord[], authority: PrdAuthority,
  prior: string, directory: string) {
  const root = path.dirname(authority.marketing.g1Artifact.path), { scope } = authority.marketing;
  const g6 = requirementRecord(gates[4], "G6 逐镜审核");
  const quality = requirementRecord(g6.promptQuality, "G6 质量决定");
  const proof = requirementRecord(quality.evidence, "G6 质量证据");
  const hashes = requirementRecord(proof.sha256, "G6 原件摘要");
  const auto = requirementRecord(g6.autoApproval, "G6 批准记录");
  if (g6.gate !== "G6_PROMPT" || g6.status !== "passed" || g6.approved !== true || g6.degraded !== false
    || g6.via !== "llm" || !g6.decisionId || g6.decisionId !== quality.decisionId
    || quality.status !== "passed" || quality.mode !== "enforce" || quality.g6Eligible !== true || quality.renderEligible !== false
    || proof.mode !== quality.mode || proof.status !== quality.status || !Array.isArray(proof.contracts)
    || typeof proof.decisionPath !== "string" || auto.authority !== "system_auto_approval"
    || auto.gateKey !== g6.gate || auto.outcome !== "passed" || !isHash(auto.artifactSha256)
    || auto.artifactSha256 !== auto.expectedFactHash || auto.artifactSha256 !== auto.factHash) fail("G6 未取得同轮正式批准");
  // A second G7 repair may retain G6 from an earlier continuation. Do not
  // relocate that approval to the latest rejection's directory.
  const qualityDir = path.dirname(proof.decisionPath), g6Dir = path.dirname(qualityDir);
  if (qualityDir !== path.join(g6Dir, "prompt-quality") || proof.decisionPath !== path.join(qualityDir, "prompt-quality-decision.json")
    || (g6Dir !== root && (prior === root || !isHash(path.basename(g6Dir))
      || path.dirname(g6Dir) !== path.join(root, "g3-continuation")))) fail("G6 决定不在同轮归档内");
  const originals = new Map<string, string>();
  const pin = (file: string, digest: unknown) => {
    if (originals.has(file) || !isHash(digest)) fail("终审原件缺少摘要或重复");
    originals.set(file, digest);
    return readOriginal(file, digest);
  };
  pin(path.join(g6Dir, "G6_PROMPT.md"), auto.artifactSha256);
  const decision = requirementRecord(JSON.parse(pin(proof.decisionPath, hashes.decision)), "G6 原始决定");
  const reviewed = nativeBytes(previous, prior, "g6-reviewed");
  if (!Array.isArray(reviewed.data) || !reviewed.data.length || reviewed.data.length !== proof.contracts.length
    || decision.status !== "passed" || decision.id !== g6.decisionId || decision.runId !== scope.runId
    || decision.stageRunId !== scope.runId + ":g6" || decision.gateId !== g6.gate) fail("G6 决定或终审镜头包不匹配");
  const prompts = reviewed.data.map(item => requirementRecord(item, "G6 已审核镜头"));
  const seen = new Set<string>();
  const refs = proof.contracts.map(item => requirementRecord(item, "已审核逐镜合同"));
  checkOrderProof(refs, proof, hashes);
  const contracts = refs.map((ref, i) => {
    const source = prompts[i]!, id = source.shotId ?? source.shot_id;
    const fields = requirementRecord(source.fields, "已审核字段");
    if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || id.includes("..")
      || seen.has(id) || (source.shot_id !== undefined && source.shot_id !== id) || ref.shotId !== id
      || !matchesContractPath(ref.path, qualityDir, id, proof)
      || source.degraded || source._degraded || source.status === "degraded"
      || typeof source.duration !== "number" || !Number.isSafeInteger(source.duration) || source.duration <= 0
      || typeof source.prompt !== "string" || !source.prompt.trim()) fail("G6 镜号、顺序、时长或内容无效");
    seen.add(id);
    const contract = JSON.parse(pin(ref.path, ref.sha256)) as PromptContract;
    if (requirementHash(contract) !== requirementHash(ref.contract) || contract.shotId !== id
      || contract.request?.shotId !== id || contract.request.parameters?.duration_sec !== source.duration
      || contract.prompt !== source.prompt || !Array.isArray(contract.bindings) || !validatePromptContract(contract).valid
      || contract.bindings.some(b => !Object.hasOwn(fields, b.field) || sha256Json(fields[b.field]) !== b.valueSha256)) {
      fail("G6 最终镜头与逐镜批准合同不符");
    }
    return contract;
  });
  if (!Array.isArray(g6.promptContract) || promptContractManifestHash(contracts) !== decision.artifactManifestHash
    || sha256Json(g6.promptContract) !== decision.artifactManifestHash) fail("G6 合同清单已变化");
  const g7 = gates[5];
  const reportOnly = isMarketingReportInterruption(previous);
  if (g7) {
    const receipt = requirementRecord(g7.autoApproval, "G7 原始回执");
    const eligibility = requirementRecord(g7.renderEligibility, "G7 渲染资格");
    if (g7.gate !== "G7_FINAL" || g7.approved !== reportOnly || g7.degraded !== false || g7.via !== "deterministic"
      || !(reportOnly ? g7.status === "passed" : ["failed", "blocked"].includes(String(g7.status))) || receipt.authority !== "system_auto_approval"
      || receipt.gateKey !== g7.gate || receipt.outcome !== (reportOnly ? "passed" : g7.status === "blocked" ? "blocked" : "repair")
      || receipt.artifactSha256 !== receipt.factHash || receipt.artifactSha256 !== receipt.expectedFactHash
      || eligibility.path !== path.join(prior, "render-eligibility.json")) fail("G7 原决定不匹配");
    pin(path.join(prior, "G7_FINAL.md"), receipt.artifactSha256);
    const report = requirementRecord(JSON.parse(pin(eligibility.path, eligibility.sha256)), "G7 资格报告");
    if (report.schemaVersion !== "workloom.video-render-eligibility/v2" || report.g6DecisionId !== decision.id
      || report.runId !== scope.runId || report.attempt !== scope.attempt || report.projectId !== scope.projectId
      || reportOnly && (report.current !== true || report.eligible !== true)
      || typeof report.eligible !== "boolean" || eligibility.eligible !== report.eligible
      || sha256Json(report.promptContracts) !== decision.artifactManifestHash) fail("G7 资格报告与原 G6 不符");
  }
  const confirmations = requirementRecord(previous.vendorConfirmations ?? {}, "归档确认记录");
  if (["creativeTheme", "requirementList", "prd", "prompts"].some(key =>
    confirmations[key] != null && requirementRecord(confirmations[key], "前序确认").approved !== true)
    || confirmations.preproduction != null && (!g7 || requirementRecord(confirmations.preproduction, "G7 原决定").approved !== reportOnly)) {
    fail("原生 G6/G7 记录与断点不符");
  }
  const prd = hasSnapshot(previous, "G4") ? nativeSnapshot(previous, prior, "G4") : undefined;
  if (prd) {
    if (prd.data.approved !== true || confirmations.prd != null && requirementHash(confirmations.prd) !== requirementHash(prd.data)) {
      fail("终审的 G4 与原生归档不符");
    }
    confirmations.prd = prd.data;
  }
  // When the original native cards exist, retain their per-shot metadata.
  // The only approved prompt and fields come from the G6-reviewed package.
  const production = hasSnapshot(previous, "production") ? nativeSnapshot(previous, prior, "production") : undefined;
  const originalShots = production?.data.shots;
  if (production && (production.data.success !== true || production.data.degraded !== false || production.data._degraded
    || !Array.isArray(originalShots) || originalShots.length !== prompts.length)) fail("缺少对应的原生制作镜头");
  const shots = prompts.map((p, index) => {
    if (!Array.isArray(originalShots)) return structuredClone(p);
    const shot = requirementRecord(originalShots[index], "原生镜头");
    if ((shot.shotId ?? shot.shot_id) !== (p.shotId ?? p.shot_id) || shot.duration !== p.duration
      || shot.degraded || shot._degraded || shot.status === "degraded"
      || shot.shotId !== undefined && shot.shot_id !== undefined && shot.shotId !== shot.shot_id) fail("原生镜头与已审镜头不匹配");
    return { ...shot, fields: structuredClone(p.fields), prompt: p.prompt, promptCharCount: (p.prompt as string).length };
  });
  const directorSkills = finalDirections(prompts, production?.data);
  const verify = () => {
    reviewed.verify();
    prd?.verify();
    production?.verify();
    for (const [file, digest] of originals) readOriginal(file, digest);
  };
  let entered = false;
  const run = async (handler: ConfirmationHandler) => {
    verify();
    if (entered) fail("禁止重复进入终审");
    entered = true;
    const saved = archiveReviewedMarketingPrompts(directory, prompts, production?.data);
    const checkCopy = () => {
      if (readOriginal(saved.reviewed.file, saved.reviewed.sha256, 32 * 1024 * 1024) !== reviewed.verify()
        || saved.production && readOriginal(saved.production.file, saved.production.sha256, 32 * 1024 * 1024) !== production?.verify()) {
        fail("终审归档与 G6 已审原件不同");
      }
    };
    checkCopy();
    const report = "## 同轮已审逐镜提示词\n\nG6 决定 " + decision.id + "\n\n合同摘要 " + decision.artifactManifestHash + "\n\n"
      + prompts.map(p => "### " + (p.shotId ?? p.shot_id) + "（" + p.duration + " 秒）\n\n" + p.prompt).join("\n\n");
    const submitted = structuredClone(prompts);
    const verdict = await handler({ type: "preproduction", runId: scope.runId, content: report, structured: submitted });
    verify();
    checkCopy();
    if (requirementHash(submitted) !== requirementHash(prompts)) fail("G7 不得修改已审镜头");
    const current = { ...confirmations, preproduction: { ...verdict, report, reviewedAt: new Date().toISOString() } };
    const stages: RequirementRecord = {};
    const result = { resumed: true, degraded: false, stages, confirmations: current };
    if (verdict.approved !== true || verdict.fatal) return { ...result, success: false };
    const { RenderPipelineGuard } = createRequire(import.meta.url)(
      "../../../vendor/supermickey/hyperreality-system/engines/render-pipeline-guard.js");
    const guard = new RenderPipelineGuard({ strictMode: true, logPath: path.join(directory, "pipeline-guard.json") });
    const checked = guard.check(structuredClone(prompts));
    if (checked.pass !== true || !Array.isArray(checked.errors) || checked.errors.length) fail("原生渲染前检查未通过");
    stages.pipelineGuard = { ...checked, errorCount: checked.errors.length, warningCount: checked.warnings.length };
    stages.directorSkills = directorSkills;
    stages.productionEngine = { shots, prompts, mode: "same-attempt-g7" };
    return { ...result, success: true, shots, prompts };
  };
  return { verify, run, approvedPrd: confirmations.prd ? requirementRecord(confirmations.prd, "原 G4").prd : undefined };
}

export function prepareMarketingG3Resume(input: MarketingResume, authority: PrdAuthority) {
  const { directory, note } = input;
  const { scope, g1Artifact } = authority.marketing;
  const previous = structuredClone(input.previousOutput);
  const evidence = requirementRecord(previous.productionEvidence, "中断轮次");
  if (previous.success !== false || previous.degraded !== false || evidence.schemaVersion !== "workloom.preproduction-authority/v1"
    || evidence.issuer !== "workloom.studio-worker" || evidence.pipelineKind !== "marketing"
    || Object.entries(scope).some(([key, value]) => evidence[key] !== value)
    || !Array.isArray(evidence.gates) || previous.receiptUnverified || previous.promptContinuation
    || (previous.modelCallOutcomes !== undefined && (!Array.isArray(previous.modelCallOutcomes)
      || previous.modelCallOutcomes.some(row => requirementRecord(row, "模型回执").dispatchOutcome !== "verified-complete")))
    || typeof note !== "string" || !note.trim() || note.includes("\0")) fail("需要同一轮营销归档及修订依据");
  const resumeGate = input.resumeGate ?? "G3_INSIGHT";
  const reviseTheme = resumeGate === "G2_THEME";
  const atFinal = resumeGate === "G7_FINAL";
  const atPrompts = resumeGate === "G6_PROMPT" || atFinal;
  const atPrd = resumeGate === "G4_PRD" || atPrompts;
  const supplied = evidence.gates.map(value => requirementRecord(value, "原审核记录"));
  const portrait = supplied.filter(value => value.gate === "G5_PORTRAIT");
  if (portrait.length && (!atPrompts || portrait.length !== 1 || portrait[0]!.approved !== true
    || portrait[0]!.status !== "not_applicable" || portrait[0]!.via !== "deterministic"
    || portrait[0]!.basis !== "no-characters-or-products")) fail("G5 状态不适用本次恢复");
  const gates = supplied.filter(value => value.gate !== "G5_PORTRAIT");
  const interrupted = previous.insightInterruption !== undefined;
  const expectedGates = (atFinal ? 6 : atPrompts ? 5 : atPrd ? 4 : reviseTheme ? 2 : 3) - Number(interrupted);
  const prior = priorDirectory(previous, authority), root = path.dirname(g1Artifact.path);
  const recheck = interruptedPrd(previous, prior, resumeGate);
  if ((!atPrd && !reviseTheme && resumeGate !== "G3_INSIGHT") || gates.length !== expectedGates || directory === prior
    || (interrupted && !recheck && requirementHash(previous.insightInterruption)
      !== requirementHash({ gate: resumeGate, dispatchOutcome: "not-dispatched" }))) fail("未能识别同轮营销断点");
  const directoryStat = statSync(directory);
  if (realpathSync(directory) !== directory || !directoryStat.isDirectory()
    || !directory.startsWith(path.dirname(g1Artifact.path) + path.sep)) fail("恢复目录须在同轮证据目录内");
  const g1 = gateOriginal(gates[0], "G1_DOSSIER", authority, true);
  const retained = (gate: RequirementRecord | undefined, key: "G2_THEME" | "G3_INSIGHT" | "G4_PRD") =>
    prior === root ? root : retainedDirectory(gate, root, key);
  const g2 = reviseTheme
    ? interrupted ? undefined : gateOriginal(gates[1], "G2_THEME", authority, false, prior)
    : gateOriginal(gates[1], "G2_THEME", authority, true, retained(gates[1], "G2_THEME"));
  const g3Dir = atPrd ? retained(gates[2], "G3_INSIGHT") : prior;
  const g4Dir = atPrompts ? retained(gates[3], "G4_PRD") : prior;
  const g3 = !reviseTheme && (atPrd || !interrupted)
    ? gateOriginal(gates[2], "G3_INSIGHT", authority, atPrd, g3Dir) : undefined;
  const g4 = atPrd && (atPrompts || !interrupted)
    ? gateOriginal(gates[3], "G4_PRD", authority, atPrompts, g4Dir) : recheck;
  const final = atFinal ? finalReview(previous, gates, authority, prior, directory) : undefined;
  const g6 = atPrompts && !atFinal && !interrupted ? rejectedPrompts(gates[4], prior, scope.runId) : undefined;
  const insight = atPrd && !atFinal ? prepareApprovedInsight(previous, prior, authority, g3!.content, g3Dir === root) : undefined;
  const prd = (atPrompts || recheck) && !atFinal
    ? prepareApprovedPrd(previous, prior, g4!.content, g4Dir === root, authority, insight!.approved, g6, !!recheck) : undefined;
  const facts = requirementRecord(JSON.parse(g1.content).facts, "G1 事实");
  // The server's toJennyMarketingRaw projection binds source URLs before assembly.
  // Its separate digest is checked in Studio; it is not the original G1 raw hash.
  if (g1.content !== g1Artifact.content || requirementHash(facts.rawByAgent) !== facts.rawSha256
    || requirementHash(facts.productQuery) !== requirementHash(authority.metadata.dataMining)) fail("G1 来源回填不一致");
  const confirmations = requirementRecord(previous.vendorConfirmations ?? {}, "原始确认记录");
  const themeSnapshot = hasSnapshot(previous, "theme") ? nativeSnapshot(previous, prior, "theme") : undefined;
  // Local validation can fail before the vendor returns its confirmations.
  // The independent native copy is bound to the exact worker output digest.
  if (themeSnapshot && confirmations.creativeTheme !== undefined) {
    // A restored wait is zero. It does not change review time, content or decision.
    const { waitTimeMs: _live, ...live } = requirementRecord(confirmations.creativeTheme, "原始主题确认");
    const { waitTimeMs: _archived, ...stored } = themeSnapshot.data;
    if (requirementHash(live) !== requirementHash(stored)) fail("原生主题确认与归档不一致");
  }
  if (reviseTheme) {
    if (themeSnapshot || confirmations.requirementList != null || confirmations.prd != null
      || (interrupted ? confirmations.creativeTheme != null
        : requirementRecord(confirmations.creativeTheme, "G2 原始拒绝").approved !== false)) fail("G2 不得覆盖既有通过决定");
  } else if ((!atPrd && (interrupted ? confirmations.requirementList != null
    : requirementRecord(confirmations.requirementList, "G3 原始拒绝").approved !== false))
    || (atPrd && !atPrompts && confirmations.prd != null
      && (interrupted || requirementRecord(confirmations.prd, "G4 原始决定").approved !== false))) {
    fail("原生退修记录与断点不一致");
  }
  const approval = reviseTheme || atFinal ? undefined : requirementRecord(confirmations.creativeTheme ?? themeSnapshot?.data, "原始主题确认");
  if (approval && (approval.approved !== true || typeof approval.reviewedAt !== "string" || !Number.isFinite(Date.parse(approval.reviewedAt))
    || typeof approval.reason !== "string" || approval.adjustments != null || approval.fatal
    || !Array.isArray(approval.suggestions) || approval.suggestions.length)) fail("原生主题确认记录不完整");
  const theme = approval && requirementRecord(approval.theme, "G2 已审主题");
  if (theme && (typeof theme.description !== "string" || !theme.description.trim() || theme._degraded)) fail("G2 原生主题为空或降级");
  const supplement = annexHeading
    + (reviseTheme ? "原始 Brief 和 G1 主张限定继续生效。" : "原始 Brief、G1 主张限定和已审创意继续生效。")
    + "以下资料只供核对退修原因、背景和创作建议。"
    + "须保留出处与适用范围，不得将背景升级为商品或服务主张，不新增授权或审批。\n"
    + note + "\n";

  const verify = () => {
    if (input.directory !== directory || input.note !== note || (input.resumeGate ?? "G3_INSIGHT") !== resumeGate
      || realpathSync(directory) !== directory
      || statSync(directory).ino !== directoryStat.ino) fail("恢复目录或补充材料发生变化");
    g1.verify(); themeSnapshot?.verify(); g2?.verify(); g3?.verify(); g4?.verify(); g6?.verify(); insight?.verify(); prd?.verify();
    final?.verify();
  };
  const createDossierStore = () => {
    verify();
    const root = path.join(directory, "native-dossier");
    mkdirSync(root, { mode: 0o700 });
    return root;
  };
  const bind = (system: object, capture: (approved: RequirementApprovedTheme) => void) => {
    const instance = system as RequirementRecord;
    const generator = requirementRecord(instance.creativeThemeGenerator, "原生主题生成器");
    const summary = generator.generateConfirmationSummary, truth = instance._runProductTruthCheckGate;
    if (typeof summary !== "function" || typeof truth !== "function" || typeof instance._confirmCreativeTheme !== "function") {
      fail("原生 G2 确认或事实核查入口缺失");
    }
    if (reviseTheme) {
      // Preserve the real generator and reviewer. Never continue if the
      // native loop swallows an exception before fresh G2 approval.
      instance._runProductTruthCheckGate = function(this: object, metadata: unknown, output: unknown, ...args: unknown[]) {
        verify();
        const current = requirementRecord(metadata, "G2 主题上下文");
        const run = requirementRecord(output, "G2 原生结果");
        const stages = requirementRecord(run.stages, "G2 阶段");
        const mining = requirementRecord(stages.dataMining, "G1 本地装配");
        const verdict = requirementRecord(requirementRecord(run.confirmations, "G2 原生确认").creativeTheme, "G2 新决定");
        if (this !== instance || verdict.approved !== true || !verdict.theme || verdict.theme !== current._creativeTheme
          || verdict.adjustments != null || mining.status !== "confirmed" || requirementRecord(mining.data, "G1 原生事实").ok !== true
          || requirementRecord(stages.dossierEvidence, "G1 证据注入").degraded === true) fail("G2 新决定或 G1 注入无法核验");
        return Reflect.apply(truth, this, [metadata, output, ...args]);
      };
      return;
    }
    if (!approval || !theme || !g2) fail("缺少已审主题");
    let restored = false, checked = false;
    insight?.bind(instance, () => checked);
    prd?.bind(instance);
    // The native loop appends a dossier block *after* approval to the same task
    // reference. Both the pre-injection report and the post-injection object are checked.
    const draft = structuredClone(theme);
    draft.description = (theme.description as string).split("\n【情报证据】")[0];
    const result = { tasks: [draft], _originalStoryText: theme._originalStoryText };
    generator.generate = async () => {
      verify();
      if (restored) fail("禁止再次生成已审主题");
      return result;
    };
    instance._confirmCreativeTheme = async (actual: unknown) => {
      verify();
      if (actual !== result || restored) fail("原生主题对象不一致或重复绑定");
      verifiedPayload(authority, Reflect.apply(summary, generator, [actual]), g2.content);
      const approved = captureRequirementTheme(authority, g2.content, {
        approved: approval.approved === true, reason: approval.reason as string, suggestions: [],
        ...(Array.isArray(g2.gate.advisories) ? { advisories: g2.gate.advisories as string[] } : {}),
      });
      if (!approved) fail("无法绑定 G2 原审批");
      capture(approved);
      restored = true;
      return { ...approval, theme: draft, waitTimeMs: 0 };
    };
    // The vendor can otherwise swallow failures before discovery. Do not allow
    // a single G3 call unless the verified raw input restored this exact theme.
    instance._runProductTruthCheckGate = function(this: object, metadata: unknown, output: unknown, ...args: unknown[]) {
      verify();
      const current = requirementRecord(metadata, "恢复 metadata");
      const stages = requirementRecord(requirementRecord(output, "恢复结果").stages, "恢复阶段");
      const mining = requirementRecord(stages.dataMining, "G1 本地装配");
      if (this !== instance || !restored || current._creativeTheme !== draft || requirementHash(draft) !== requirementHash(theme)
        || mining.status !== "confirmed" || requirementRecord(mining.data, "G1 原生事实").ok !== true
        || requirementRecord(stages.dossierEvidence, "G1 证据注入").degraded === true) fail("G2 恢复或 G1 证据注入未匹配原生记录");
      const verdict = Reflect.apply(truth, this, [metadata, output, ...args]);
      checked = !verdict?.blocking;
      return verdict;
    };
  };
  // Only consider drafts when the prompt gate never opened. Completed
  // production and adjudicated prompts have their own stronger evidence.
  const fusionSource = (atPrompts || recheck) && !atFinal && interrupted && !hasSnapshot(previous, "production")
    && Array.isArray(previous.insightArtifacts) ? {
      priorDirectory: prior,
      priorGroups: structuredClone(input.fusionHistory ?? []).map(group => {
        const dir = group.priorDirectory;
        if (typeof dir !== "string" || dir === prior || dir === directory
          || (dir !== root && (!isHash(path.basename(dir)) || path.dirname(dir) !== path.join(root, "g3-continuation")))
          || realpathSync(dir) !== dir || !statSync(dir).isDirectory() || !Array.isArray(group.priorFiles)) {
          fail("历史草稿不属于本次营销轮次");
        }
        return group;
      }),
      priorFiles: previous.insightArtifacts.map(item => {
        const entry = requirementRecord(item, "上次制作原件");
        if (typeof entry.path !== "string" || !isHash(entry.sha256)) fail("上次制作原件缺少路径或摘要");
        return { path: entry.path, sha256: entry.sha256 };
      }),
    } : undefined;
  return { directory, supplement, verify, bind, reviseTheme, createDossierStore, final, fusionSource, restoreApproval: insight?.restoreApproval,
    restorePrompts: prd?.restorePrompts };
}
