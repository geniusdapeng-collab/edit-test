import { describe, expect, it } from "vitest";
import { normalizeCreativeThemeContract } from "./creative-theme-contract.js";

function marketing(override = {}) {
  return {
    pipelineRoute: { kind: "marketing" },
    customerOriginalIntent: "全片无人出镜，保留女声旁白。",
    builtinCharacterSelection: { mode: "none" },
    brief: { product: "样例", character: "none", duration: 30, ...override },
    _dataDossier: { identity: { official_selling_points: ["甲", "乙", "丙", "丁", "戊"].map(point => ({ point })) } },
  };
}
const proposal = (theme: string, tone = "克制肃穆") => ({ theme, tone, duration_sec: 20, description: "花瓣落在雪地。" });
const normalize = (theme: string, override = {}) =>
  (normalizeCreativeThemeContract({ tasks: [proposal(theme)] }, marketing(override)).result.tasks as Record<string, unknown>[])[0]!;

describe("G2 retains creative choices inside the evidence boundary", () => {
  it.each(["乙", "戊"])("uses the exact supported choice %s and retains a custom tone", choice => {
    const original = { tasks: [proposal(choice)] };
    const source = structuredClone(original);
    const { result } = normalizeCreativeThemeContract(original, marketing());
    const task = (result.tasks as Record<string, unknown>[])[0]!;
    expect(task).toMatchObject({ theme: "样例｜官方自述：" + choice, tone: "克制肃穆", duration_sec: 30 });
    expect(task.dialogue_requirement).toContain("女声旁白");
    expect(task.special_notes).toContain(choice);
    expect(task._workloomThemeContractNormalization).toMatchObject({
      edits: expect.arrayContaining([expect.objectContaining({ field: "duration_sec", before: 20, after: 30 })]),
    });
    expect(original).toEqual(source);
    const again = normalizeCreativeThemeContract(result, marketing());
    expect(again.changes).toEqual([]);
    expect(again.result).toEqual(result);
  });

  it("gives an exact brief choice priority, never upgrades speculative text to evidence", () => {
    expect(normalize("甲", { sellingPoints: ["乙"], tone: "冷峻而宁静" })).toMatchObject({
      theme: "样例｜官方自述：乙", tone: "冷峻而宁静",
    });
    expect(normalize("乙全球第一", { sellingPoints: ["未证实"] }).theme).not.toMatch(/全球第一|未证实/);
    expect(normalize("乙", { sellingPoints: ["甲", "戊"] }).theme).not.toContain("自述：乙");
  });

  it("preserves mood qualifiers and traces changes per task independently", () => {
    const { result } = normalizeCreativeThemeContract({ tasks: [
      proposal("甲", "冷酷精密、暗藏温度"), proposal("乙", "庄严"),
    ] }, marketing());
    const [a, b] = result.tasks as Record<string, unknown>[];
    expect(a?.special_notes).toContain("冷酷精密、暗藏温度");
    expect(a?.tone).toBe("冷酷精密");
    expect(b?._workloomThemeContractNormalization).toMatchObject({
      changes: expect.not.arrayContaining(["marketing-tone-normalized"]),
    });
  });
});
