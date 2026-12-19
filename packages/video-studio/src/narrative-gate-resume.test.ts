import { describe, expect, it } from "vitest";
import { narrativeGateReplayAccepted, narrativeInsightComparable, type NarrativeGateResume } from "./narrative-gate-resume.js";

const base: NarrativeGateResume = { resumeGate: "G4_PRD", theme: {}, g2Text: "G2 summary",
  g3Text: "# 业务需求对齐清单\n\n> 系统: 超级小香宝 v2.1.8\n> 生成时间: 2026-01-01T00:00:00.000Z\nbody", requirements: {}, discovery: {} };

describe("narrative gate restore replay proof", () => {
  it("accepts only the exact G2 summary and the G3 report with its wall-clock line normalized", () => {
    expect(narrativeGateReplayAccepted(base, "G2_THEME", "G2 summary")).toBe(true);
    expect(narrativeGateReplayAccepted(base, "G2_THEME", "G2 summary ")).toBe(false);
    expect(narrativeInsightComparable(base.g3Text!)).toContain("> 生成时间: <generated-at>");
    expect(narrativeGateReplayAccepted(base, "G3_INSIGHT",
      base.g3Text!.replace("2026-01-01T00:00:00.000Z", "2027-02-03T04:05:06.789Z"))).toBe(true);
    expect(narrativeGateReplayAccepted(base, "G3_INSIGHT", base.g3Text!.replace("body", "changed"))).toBe(false);
  });

  it("never accepts a restored G3 when the resume gate is G3 itself", () => {
    expect(narrativeGateReplayAccepted({ ...base, resumeGate: "G3_INSIGHT" }, "G3_INSIGHT", base.g3Text!)).toBe(false);
  });
});
