/**
 * render-scripts.ts —— 渲染脚本生成与版本化（融合设计 §6 的引擎侧）
 *
 * 预生产产物（镜头提示词包）→ 逐镜渲染脚本（Markdown），交给 asset-cms 落库做
 * 版本管理/工作台展示/本地编辑，再由 render-operator 按 G8 围栏提交 Seedance。
 *
 * 规范字面值（25/30 字段、2470-3000 字符口径）一律从 vendor config 读取，
 * 本文件不复制任何规范常量。
 */

import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface RenderScriptShot {
  shotId: string;
  sceneType: string;
  durationSec: number;
  /** 逐镜完整提示词（组装后） */
  promptText: string;
  /** 结构化字段（25/30 字段原样保留） */
  fields: Record<string, string>;
  /** 定妆照/商品锚点绑定（heroImageId 等） */
  bindings?: Record<string, string>;
}

export interface RenderScript {
  projectId: string;
  shotId: string;
  version: number;
  markdown: string;
  charCount: number;
  /** Historical API: compares the input prompt only to the hard limit. */
  withinSpec: boolean;
  lengths: { prompt: number; markdown: number; hardMax: number; refinedMin: number; legacyRefined: boolean };
}

/** 仅用于旧脚本的字符快照，不授予生成资格。 */
export function loadPromptLengthSpec() {
  const require = createRequire(import.meta.url);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const config = require(path.resolve(
    here,
    "../../../vendor/supermickey/hyperreality-system/config/prompt-length.js"
  )) as Record<"HARD_MAX" | "TARGET_MIN" | "TARGET_MAX" | "REFINED_MIN", number>;
  const { HARD_MAX: hardMax, TARGET_MIN: idealMin, TARGET_MAX: idealMax, REFINED_MIN: refinedMin } = config;
  if (![refinedMin, idealMin, idealMax, hardMax].every(n => Number.isSafeInteger(n) && n > 0)
    || !(refinedMin <= idealMin && idealMin <= idealMax && idealMax <= hardMax)) {
    throw new Error("PROMPT_LENGTH_CONFIG_INVALID");
  }
  return { hardMax, idealMin, idealMax, refinedMin };
}

/** 把单个镜头的提示词包渲染成 MD 脚本正文 */
export function buildRenderScriptMarkdown(shot: RenderScriptShot): string {
  const lines: string[] = [
    `# 渲染脚本 · ${shot.shotId}`,
    "",
    `- 场景类型: ${shot.sceneType}`,
    `- 时长: ${shot.durationSec}s`,
    ""
  ];
  if (shot.bindings && Object.keys(shot.bindings).length > 0) {
    lines.push("## 资产绑定", "");
    for (const [k, v] of Object.entries(shot.bindings)) lines.push(`- ${k}: ${v}`);
    lines.push("");
  }
  lines.push("## 镜头提示词", "");
  // 序号+独立行排版（vendor 交付排版纪律）
  const entries = Object.entries(shot.fields);
  if (entries.length > 0) {
    entries.forEach(([k, v], i) => {
      lines.push(`${String(i + 1).padStart(2, "0")}.【${k}】${v}`);
    });
  } else {
    lines.push(shot.promptText);
  }
  lines.push("");
  return lines.join("\n");
}

/** 生成渲染脚本（含口径校验快照） */
export function buildRenderScript(
  projectId: string,
  shot: RenderScriptShot,
  version: number
): RenderScript {
  const markdown = buildRenderScriptMarkdown(shot);
  const spec = loadPromptLengthSpec();
  const charCount = shot.promptText.length;
  const legacyCount = shot.promptText.replace(/^\s*\d{1,2}\.\s*(?=【)/gm, "").length;
  return {
    projectId,
    shotId: shot.shotId,
    version,
    markdown,
    charCount,
    withinSpec: charCount <= spec.hardMax,
    lengths: { prompt: charCount, markdown: markdown.length, hardMax: spec.hardMax, refinedMin: spec.refinedMin,
      legacyRefined: legacyCount >= spec.refinedMin && legacyCount <= spec.hardMax }
  };
}
