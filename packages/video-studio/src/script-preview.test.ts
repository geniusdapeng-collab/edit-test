import { expect, it } from "vitest";
import { buildRenderScript, loadPromptLengthSpec } from "./render-scripts.js";
import { prepareShotPrompt, shotSpecMarkdown } from "./shot-spec.js";
import { SHOT_FIELD_SCHEMA_V2 } from "./prompt-contract.js";

it("reports each version separately and shows missing opening values even without a delivery error", () => {
  const sparse = { shotId: "SC00", sceneType: "opening", scene: "林坡", duration: 6 };
  const legacy = prepareShotPrompt(sparse);
  const current = prepareShotPrompt(sparse, { fieldSchemaVersion: SHOT_FIELD_SCHEMA_V2 });
  const mixed = shotSpecMarkdown([legacy, { ...current, shotId: "A|B", delivery: { pass: true, issues: [] }, missingSpecFields: [] }]);
  expect(mixed).toContain("| SC00 | v1 | 片头(25)");
  expect(mixed).toContain("| A\\|B | v2 | 片头(30)");
  expect(mixed).toContain("缺字段 title_content、subtitle_content、title_animation、title_font_design、opening_audio_design");
  expect(shotSpecMarkdown([current])).not.toContain("片头不再有");
});

it("measures generated markdown and the legacy numbered prompt separately", () => {
  const { refinedMin, hardMax } = loadPromptLengthSpec();
  for (const n of [refinedMin - 1, refinedMin, hardMax, hardMax + 1]) {
    const promptText = "01. " + "【动作】".padEnd(n, "文");
    const preview = buildRenderScript("offline", {shotId: "S1", sceneType: "content", durationSec: 6,
      promptText, fields: { action: "仰头" }}, 1);
    expect(preview.lengths.markdown).toBe(preview.markdown.length);
    expect(preview.lengths.prompt).toBe(n + 4);
    expect(preview.lengths.legacyRefined).toBe(n >= refinedMin && n <= hardMax);
    expect(preview.withinSpec).toBe(n + 4 <= hardMax);
  }
});
