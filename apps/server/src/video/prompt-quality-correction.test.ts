import { describe, expect, it, vi } from "vitest";
import { DEEPSEEK_FLASH_MODEL_ID, OpenAiCompatibleProvider } from "@workloom/base/model-router";
import { WorkloomLLMEngine, type PromptCompileOptions } from "@hyperreality/video-studio";
import { createLlmSemanticQualityReviewer, evaluatePromptPackage, SEMANTIC_QUALITY_CHECK_IDS } from "./prompt-quality-gate.js";

const fields = {
  director_instruction: "展示水滴落入湖面后的变化。", constraint: "9:16画幅，480p分辨率，24fps，MP4格式",
  baseline: "写实风景。", scene: "清晨的湖面，远岸树影朦胧。", lighting: "晨光从右侧照入。",
  camera_movement: "固定近景，保持落点清晰。", character: "无人物，主体是水滴。",
  action: "水滴落入湖面，涟漪逐渐扩散。", portraits: "NONE", dialogue: "无台词。",
  negative: "禁止字幕和水印。", consistency: "水滴始终透明。", composition: "落点在画面中心。",
  color_palette: "灰蓝湖面。", depth_of_field: "水滴清晰，远岸虚化。",
  timeline: "T00:00至T00:05，水滴落下后波纹向外扩散。", mood: "安静。", bright_constraint: "水面高光不溢出。",
  character_constraint: "无角色。", costume: "不适用", props: "一滴清水。", pacing: "先快后慢。",
  audio: "环境水声。", makeup: "不适用", transition: "硬切。",
};
const compile: PromptCompileOptions = {
  delivery: { aspectRatio: "9:16", resolution: "480p", fps: 24, format: "mp4", generateAudio: true },
  model: { modelId: "happywan", provider: "happywan", providerModel: "happywan", version: "fixture",
    modes: ["t2v"], durationSec: { min: 2, max: 45 }, aspectRatios: ["9:16"], resolutions: ["480p"],
    maxReferenceImages: 50, maxPromptChars: 3000, cameraFixedSupported: false },
};
const shotId = "S01";
const checks = SEMANTIC_QUALITY_CHECK_IDS.map((id, index) => {
  const field = (["action", "props", "camera_movement", "lighting", "director_instruction"] as const)[index]!;
  return { id, field, pass: true, evidence: fields[field] };
});
const observation = { field: "action", evidence: "水滴落入湖面", verdict: "plausible",
  expectation: "水滴撞击湖面后产生向外传播的波纹。" };
const valid = { shotId, checks, commonSense: [observation] };
const malformed = { shotId, checks, commonSense: [
  ...(["action", "props", "timeline", "camera_movement", "lighting", "scene", "composition", "consistency"] as const)
    .map(field => ({ ...observation, field, evidence: fields[field] })),
  { ...observation, field: "depth_of_field", evidence: "水滴清晰…远岸虚化" },
  { ...observation, field: "color_palette", evidence: "invalid_first_response_only" },
] };

// Keep the real review proof and correction path. Only the HTTP transport is local.
async function evaluate(answers: unknown[], requiredControls?: Record<string, string>) {
  const prompts: string[] = [];
  const model = DEEPSEEK_FLASH_MODEL_ID;
  const fetchImpl: typeof fetch = async (_url, init) => {
    const { messages } = JSON.parse(String(init?.body));
    prompts.push(messages.at(-1).content);
    return Response.json({
      id: `review-${prompts.length}`, model, object: "chat.completion",
      choices: [{ index: 0, finish_reason: "stop",
        message: { role: "assistant", content: JSON.stringify(answers[prompts.length - 1]) } }],
      usage: { prompt_tokens: 300, completion_tokens: 100, total_tokens: 400 },
    });
  };
  const transport = { baseUrl: "https://g6.invalid/v1", apiKey: "fixture", fetchImpl };
  const engine = new WorkloomLLMEngine({ ...transport, model, router: {
    forceModel: model, providers: new Map([[model, new OpenAiCompatibleProvider(model, transport)]]),
    sink: { recordModelTrace: vi.fn(), recordDegradation: vi.fn(), recordCircuitBreak: vi.fn() },
  } });
  const result = await evaluatePromptPackage({
    mode: "enforce", projectId: "fixture", runId: "fixture", stageRunId: "fixture:g6", revision: 1,
    shots: [{ source: { shotId, duration: 5, fields }, compile: { ...compile, requiredControls } }],
    reviewer: createLlmSemanticQualityReviewer(engine),
  });
  expect(prompts).toHaveLength(answers.length);
  return { result, prompts };
}

describe("G6 常识评审纠正", () => {
  it("首答保持原样，契约纠正只增加核查指令，不回传上轮证据", async () => {
    const direct = await evaluate([valid]);
    expect(direct.result.g6Eligible).toBe(true);
    const { result, prompts } = await evaluate([malformed, valid]);
    expect(prompts[0]).toBe(direct.prompts[0]);
    expect(prompts[0]).toMatch(/^你是视频提示词语义质量门的唯一评审员/u);
    expect(prompts[1]!.endsWith(prompts[0]!)).toBe(true);
    const prefix = prompts[1]!.slice(0, -prompts[0]!.length);
    for (const rule of ["shotId", "commonSenseFields", "commonSenseExcerpts", "连续原文", "逐一报告",
      "至少一项", "plausible", "conflict", "uncertain", "五个", "failureCode"]) expect(prefix).toContain(rule);
    expect(prompts[1]).not.toContain("invalid_first_response_only");
    expect(result).toMatchObject({ g6Eligible: true, renderEligible: false,
      semanticReports: [{ valid: true, technicalRetry: 1, technicalFailure: "SEMANTIC_REVIEW_CONTRACT_INVALID" }] });
  });

  it.each([
    ["拼接证据", { commonSense: [{ ...observation, evidence: "水滴落入…逐渐扩散" }] }],
    ["跨字段引用", { commonSense: [{ ...observation, evidence: fields.scene }] }],
    ["越权常识字段", { commonSense: [{ ...observation, field: "negative", evidence: fields.negative }] }],
    ["越权五问字段", { checks: [{ ...checks[0], field: "lighting", evidence: fields.lighting }, ...checks.slice(1)] }],
    ["错误镜号", { shotId: "S02" }],
    ["缺失镜号", { shotId: undefined }],
    ["无常识记录", { commonSense: [] }],
    ["合理项附带空修复", { commonSense: [{ ...observation, repair: null }] }],
  ] as const)("纠正仍有%s时阻断，不再重问或改稿", async (_label, patch) => {
    const { result } = await evaluate([malformed, { ...valid, ...patch }]);
    expect(result.g6Eligible).toBe(false);
    expect(result.semanticReports[0]!.errors).toEqual([
      "SEMANTIC_REVIEW_COMMON_SENSE_INVALID:8", "SEMANTIC_REVIEW_COMMON_SENSE_INVALID:9",
      "SEMANTIC_REVIEW_CORRECTION_INVALID",
    ]);
    expect(result.shotOutcomes[0]).toMatchObject({ technicalRetry: 1, contentRepairAttempts: 0, status: "blocked" });
  });

  it("纠正后保留每个问题，命中锁定字段时整镜退回上游", async () => {
    const commonSense = [
      { ...observation, verdict: "conflict", repair: "核对水滴落点。" },
      { field: "timeline", evidence: "水滴落下后波纹向外扩散", verdict: "uncertain",
        expectation: "波纹应在水滴接触水面后出现。", repair: "写清接触水面的时刻。" },
    ];
    const { result } = await evaluate([malformed, { ...valid, commonSense }], { action: fields.action });
    expect(result.g6Eligible).toBe(false);
    expect(result.semanticReports[0]).toMatchObject({ valid: true, commonSense });
    expect(result.shotOutcomes[0]).toMatchObject({ status: "needs_upstream", nextAction: "fix_upstream",
      findingCodes: ["COMMON_SENSE_CONFLICT", "COMMON_SENSE_UNCERTAIN", "CONTROL_FIELD_LOCKED"], contentRepairAttempts: 0 });
    expect(result.shotContracts[0]!.source.fields).toEqual(fields);
  });
});
