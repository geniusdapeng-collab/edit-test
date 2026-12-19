import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { invokeCapability, loadCatalog, mcpTools } from "./agent-capabilities.mjs";
import { GUIDE_CAPABILITY_ID, GUIDE_PATH, MAX_GUIDE_BYTES, workbenchGuide } from "../bundles/geo-growth/capabilities/workbench-guide.mjs";
import { productionPlan } from "../bundles/geo-growth/capabilities/video.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const TOOL = "workloom_growth_video_workbench_guide";
const GUIDE_BYTES = readFileSync(join(ROOT, GUIDE_PATH));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const CLI_ASSETS = [
  "scripts/workloom-agent.mjs", "scripts/workloom-agent-mcp.mjs",
  "scripts/agent-capabilities.mjs", "scripts/agent-capabilities.core.json",
];
const CATALOG_ASSETS = [
  "product.manifest.json", "bundles/geo-growth/agent-capabilities.json",
  "bundles/geo-growth/capabilities/workbench-guide.mjs",
];

function temp(t, prefix = "workloom 视频指南 中文 空格-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function copyAssets(root, dest, sourcePaths) {
  for (const path of sourcePaths) {
    const target = join(dest, path);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(root, path), target);
  }
}
function fixture(t) {
  const root = temp(t);
  copyAssets(ROOT, root, [...CLI_ASSETS, ...CATALOG_ASSETS, GUIDE_PATH]);
  return root;
}

function cli(root, args, options = {}) {
  return spawnSync(process.execPath, [join(root, "scripts/workloom-agent.mjs"), ...args], {
    cwd: tmpdir(), encoding: "utf8", ...options,
  });
}

function mcp(root, calls) {
  const result = spawnSync(process.execPath, [join(root, "scripts/workloom-agent-mcp.mjs")], {
    cwd: tmpdir(), encoding: "utf8",
    env: { ...process.env, WORKLOOM_PRODUCT_ROOT: root, WORKLOOM_VIDEO_ARTIFACT_ROOT: tmpdir() },
    input: calls.map((call, index) => JSON.stringify({ jsonrpc: "2.0", id: index + 1, ...call })).join("\n") + "\n",
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  return new Map(replies.map((reply) => [reply.id, reply]));
}

function guideCalls() {
  return [
    { method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "video-guide-test", version: "1" } } },
    { method: "tools/list", params: {} },
    { method: "tools/call", params: { name: TOOL, arguments: {} } },
  ];
}

function assertBody(output) {
  assert.equal(output.schemaVersion, "workloom.capability-result/v1");
  assert.equal(output.capabilityId, GUIDE_CAPABILITY_ID);
  assert.equal(output.operation, "read");
  assert.equal(output.dataMode, "unverified");
  assert.equal(output.status, "succeeded");
  assert.equal(output.result.path, GUIDE_PATH);
  assert.equal(output.result.repository, "workloom-ai/WorkLoom-video-edit");
  assert.equal(output.result.markdown, GUIDE_BYTES.toString("utf8"));
  assert.equal(output.result.byteCount, GUIDE_BYTES.length);
  assert.equal(output.result.sha256, hash(GUIDE_BYTES));
}

test("本仓固定指南返回全文、版本、产品身份及原始字节摘要", () => {
  const result = workbenchGuide({});
  assert.equal(result.markdown, GUIDE_BYTES.toString("utf8"));
  assert.equal(result.sha256, hash(GUIDE_BYTES));
  assert.equal(result.byteCount, GUIDE_BYTES.length);
  assert.equal(result.guideVersion, "2026-12-18.1");
  for (const text of ["HR_SCENE_IPE_AUTO=1", "ipe-batch.json", "invoke-imagegen", "scene-ipe.md", "ipe-intake.md",
    "HR_SCENE_ARCHIVE_INBOX", "sceneArchiveSha256", "sceneReference", "happyWanReferenceImages",
    "scene-archive.md", "scene-board.md", "video-task-authorization.md", "SCENE_ARCHIVE_SERVICE_REQUIRED",
    "空镜不挂人物图，可以单独使用获准的场景图"]) {
    assert.ok(result.markdown.includes(text), text);
  }
  assert.ok(!result.markdown.includes("空镜明确不挂图"));
  for (const text of ["DELIVERY_COVER_DRAFT", "--cover-plan", "--cover-title-layer", "titleLayerSha256",
    "coverProof.mode", "publish.completeVideo", "delivery.coverVerified:true", "cover-plan.json", "cover-title-layer.png"]) {
    assert.ok(result.markdown.includes(text), text);
  }
  assert.match(result.markdown, /RENDER_PROJECT_MODEL_HAPPYWAN_REQUIRED/u);
  assert.match(result.markdown, /从失败处接着修/u);
  assert.match(result.markdown, /video\.studio\.promptRepairPlan/u);
  assert.match(result.markdown, /video\.studio\.repairPrompts/u);
  assert.equal(result.repository, "workloom-ai/WorkLoom-video-edit");
  assert.match(result.markdown, /rawIntent/u);
  assert.match(result.markdown, /没有 Growthtest 的 nativeaudio 专用契约/u);
  assert.ok(result.limitations.some((item) => item.includes("TTS")));
  assert.match(result.markdown, /qualityReviewed=false/u);
  assert.match(result.markdown, /原节目音频默认保留/u);
  assert.match(result.markdown, /弹幕没有默认 20 字\/8 并发抽稀/u);
  assert.match(result.markdown, /有失败时 CLI 非零退出/u);
  assert.match(result.markdown, /真实加工、来源\/权限、版本和请求导出/u);
  assert.match(result.markdown, /高完成度\/时长策略属于后续独立阶段/u);
  assert.match(result.markdown, /事实可核实不等于获准在本片使用/u);
  assert.match(result.markdown, /权威上下文追加在最终模型输入的原故事之后/u);
  assert.match(result.markdown, /G2 已批准的原文、裁决及建议作为非阻断上下文/u);
  assert.match(result.markdown, /当前营销权威作用域禁用未绑定本次输入的缓存/u);
  assert.match(result.markdown, /--subtitle-persistent-text/u);
  assert.match(result.markdown, /--subtitle-persistent-text[\s\S]*--no-title-card/u);
  assert.match(result.markdown, /持续文字作用于正片时间线，可与独立静音封面片头共存/u);
  assert.match(result.markdown, /coverIntroSeconds/u);
  assert.match(result.markdown, /publish\.recommended/u);
  assert.match(result.markdown, /dialogue-only/u);
  assert.match(result.markdown, /服务端 worker 作业没有新增这几个参数的自动透传/u);
  assert.match(result.markdown, /workloom\.production-intent-contract\/v1/u);
  assert.match(result.markdown, /G-INT1/u);
  assert.match(result.markdown, /--frame-interp auto/u);
  assert.match(result.markdown, /速度只是其中一个可机检类别/u);
});

test("指南锚定模块所在产品根，不被cwd或产物根替换", (t) => {
  const external = temp(t);
  mkdirSync(join(external, "docs"));
  writeFileSync(join(external, GUIDE_PATH), "external decoy, must not be read");
  const cwd = process.cwd();
  const artifactRoot = process.env.WORKLOOM_VIDEO_ARTIFACT_ROOT;
  try {
    process.chdir(external);
    process.env.WORKLOOM_VIDEO_ARTIFACT_ROOT = external;
    assert.equal(workbenchGuide({}).sha256, hash(GUIDE_BYTES));
    assert.equal(workbenchGuide({}).markdown, GUIDE_BYTES.toString("utf8"));
  } finally {
    process.chdir(cwd);
    if (artifactRoot === undefined) delete process.env.WORKLOOM_VIDEO_ARTIFACT_ROOT;
    else process.env.WORKLOOM_VIDEO_ARTIFACT_ROOT = artifactRoot;
  }
});

test("指南拒绝调用方路径和非法对象；catalog保留既有null归一化", async () => {
  for (const input of [null, [], "", { path: "../private" }, { root: tmpdir() }, { title: "生成一片" }]) {
    assert.throws(() => workbenchGuide(input), (error) => error.code === "INVALID_INPUT");
  }
  const catalog = await loadCatalog(ROOT);
  for (const input of [[], "", { path: "../private" }]) {
    await assert.rejects(invokeCapability(catalog, GUIDE_CAPABILITY_ID, input), (error) => error.code === "INVALID_INPUT");
  }
  // The shared transport has always normalized a missing/null input to {}.
  // Keep that compatibility without changing the common transport for a guide.
  assertBody(await invokeCapability(catalog, GUIDE_CAPABILITY_ID, null));
});

test("清单只读低风险，invoke无需网络或供应商凭据", async () => {
  const catalog = await loadCatalog(ROOT);
  const descriptor = catalog.entries.get(GUIDE_CAPABILITY_ID);
  assert.equal(descriptor.operation, "read");
  assert.equal(descriptor.risk, "low");
  assert.equal(descriptor.dataMode, "unverified");
  assert.deepEqual(descriptor.inputSchema, { type: "object", properties: {}, additionalProperties: false });
  const tool = mcpTools(catalog).find((entry) => entry.name === TOOL);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.openWorldHint, false);
  const output = await invokeCapability(catalog, GUIDE_CAPABILITY_ID, {}, {
    fetcher: () => { throw new Error("unexpected network"); }, env: {},
  });
  assertBody(output);
});

test("实际CLI异cwd list/describe/invoke读取同一全文；非法输入非零退出", (t) => {
  const root = fixture(t);
  const listed = cli(root, ["list", "--root", root]);
  assert.equal(listed.status, 0, listed.stderr);
  assert.ok(JSON.parse(listed.stdout).capabilities.some((entry) => entry.id === GUIDE_CAPABILITY_ID));
  const described = cli(root, ["describe", GUIDE_CAPABILITY_ID, "--root", root]);
  assert.equal(described.status, 0, described.stderr);
  assert.equal(JSON.parse(described.stdout).transport.export, "workbenchGuide");
  const invoked = cli(root, ["invoke", GUIDE_CAPABILITY_ID, "--root", root]);
  assert.equal(invoked.status, 0, invoked.stderr);
  assertBody(JSON.parse(invoked.stdout));
  const bad = cli(root, ["invoke", GUIDE_CAPABILITY_ID, "--input-file", "-"], { input: '{"path":"../private"}' });
  assert.notEqual(bad.status, 0);
  assert.equal(bad.stdout, "");
  assert.equal(JSON.parse(bad.stderr).error.code, "INVALID_INPUT");
});

test("实际MCP发现工具并回读相同正文，非法参数保留isError", (t) => {
  const root = fixture(t);
  const calls = [...guideCalls(), { method: "tools/call", params: { name: TOOL, arguments: { path: "../private" } } }];
  const replies = mcp(root, calls);
  assert.equal(replies.get(1).result.serverInfo.name, "workloom-agent");
  assert.ok(replies.get(2).result.tools.some((entry) => entry.name === TOOL));
  assert.equal(replies.get(3).result.isError, false);
  assertBody(JSON.parse(replies.get(3).result.content[0].text));
  assert.equal(replies.get(4).result.isError, true);
  assert.equal(JSON.parse(replies.get(4).result.content[0].text).error.code, "INVALID_INPUT");
});

test("缺件、空文档、超上限、无版本、UTF8损坏及身份冲突都失败关闭", async (t) => {
  const root = fixture(t);
  const imported = await import(pathToFileURL(join(root, "bundles/geo-growth/capabilities/workbench-guide.mjs")).href);
  const path = join(root, GUIDE_PATH);
  rmSync(path);
  assert.throws(() => imported.workbenchGuide({}), (error) => error.code === "GUIDE_UNAVAILABLE");
  for (const bytes of [Buffer.alloc(0), Buffer.alloc(MAX_GUIDE_BYTES + 1, "x"), Buffer.from("missing version"), Buffer.from([0xc3, 0x28])]) {
    writeFileSync(path, bytes);
    assert.throws(() => imported.workbenchGuide({}), (error) => error.code === "GUIDE_UNAVAILABLE");
  }
  writeFileSync(path, GUIDE_BYTES);
  const product = JSON.parse(readFileSync(join(root, "product.manifest.json"), "utf8"));
  product.repository = "workloom-ai/workloom-growthtest";
  writeFileSync(join(root, "product.manifest.json"), JSON.stringify(product));
  assert.throws(() => imported.workbenchGuide({}), (error) => error.code === "GUIDE_UNAVAILABLE");
});

test("指南文件和docs父目录符号链接均不能读取仓外文件", async (t) => {
  const root = fixture(t);
  const external = temp(t, "workloom external-");
  writeFileSync(join(external, "guide.md"), GUIDE_BYTES);
  const imported = await import(pathToFileURL(join(root, "bundles/geo-growth/capabilities/workbench-guide.mjs")).href);
  rmSync(join(root, GUIDE_PATH));
  symlinkSync(join(external, "guide.md"), join(root, GUIDE_PATH));
  assert.throws(() => imported.workbenchGuide({}), (error) => error.code === "GUIDE_UNAVAILABLE");
  rmSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(external, "ai-video-workbench-guide.md"), GUIDE_BYTES);
  symlinkSync(external, join(root, "docs"), "dir");
  assert.throws(() => imported.workbenchGuide({}), (error) => error.code === "GUIDE_UNAVAILABLE");
});

test("缺指南的真实CLI与MCP均保留失败事实", (t) => {
  const root = fixture(t);
  rmSync(join(root, GUIDE_PATH));
  const output = cli(root, ["invoke", GUIDE_CAPABILITY_ID]);
  assert.notEqual(output.status, 0);
  assert.equal(output.stdout, "");
  assert.equal(JSON.parse(output.stderr).error.code, "GUIDE_UNAVAILABLE");
  const replies = mcp(root, guideCalls());
  assert.equal(replies.get(3).result.isError, true);
  assert.equal(JSON.parse(replies.get(3).result.content[0].text).error.code, "GUIDE_UNAVAILABLE");
});

test("未就绪计划指向指南，省略可运行命令并保持无生产资格", () => {
  const keyFile = process.env.WORKLOOM_KEYS_FILE;
  try {
    process.env.WORKLOOM_KEYS_FILE = "/dev/null";
    const output = productionPlan({ title: "用户原话", projectId: "GUIDE-TEST" });
    assert.equal(output.previewOnly, true);
    assert.deepEqual(output.workbenchGuide, { capabilityId: GUIDE_CAPABILITY_ID, path: GUIDE_PATH, mustReadBeforeProduction: true });
    assert.ok(output.beforeRun[0].includes(GUIDE_CAPABILITY_ID));
    assert.equal(output.ready, false);
    assert.equal(output.productionAuthorized, false);
    assert.equal(output.execution, null);
    assert.equal(output.recommendedCommand, null);
    assert.equal(output.recommendedPowerShellCommand, null);
  } finally {
    if (keyFile === undefined) delete process.env.WORKLOOM_KEYS_FILE;
    else process.env.WORKLOOM_KEYS_FILE = keyFile;
  }
});

import './tools/full-chain-failure.test.mjs';
import './tools/full-chain-persistent-subtitle.test.mjs';
import './tools/codex-video-preflight.test.mjs';
import './tools/codex-video-workflow.test.mjs';
