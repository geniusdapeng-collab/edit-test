import { describe, expect, it } from "vitest";
import { projectDeclaredFields, validateRequirementSchema } from "./requirement-contract.js";

describe("strict model response projection", () => {
  it("drops only undeclared top-level fields while preserving every declared value", () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["technicalRisks", "businessConstraints", "mitigationSuggestions"],
      properties: {
        technicalRisks: { type: "array" },
        businessConstraints: { type: "array" },
        mitigationSuggestions: { type: "array" },
      },
    };
    const response = {
      technicalRisks: [{ risk: "真实风险" }],
      businessConstraints: ["真实限制"],
      mitigationSuggestions: ["真实建议"],
      confidence: 0.9,
      notes: "未声明",
    };
    expect(projectDeclaredFields(response, schema)).toEqual({
      technicalRisks: [{ risk: "真实风险" }],
      businessConstraints: ["真实限制"],
      mitigationSuggestions: ["真实建议"],
    });
    expect(projectDeclaredFields({ technicalRisks: [] }, schema)).toEqual({ technicalRisks: [] });
    expect(projectDeclaredFields("not-object", schema)).toBe("not-object");
  });
  it("preserves all string constraints while compacting an array over its schema cap", () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["businessConstraints", "technicalRisks"],
      properties: {
        businessConstraints: { type: "array", maxItems: 2, items: { type: "string" } },
        technicalRisks: {
          type: "array",
          maxItems: 2,
          items: { type: "object", additionalProperties: false, properties: { risk: { type: "string" } } },
        },
      },
    };
    const projected = projectDeclaredFields({
      businessConstraints: ["A", "B", "C", "D"],
      technicalRisks: [{ risk: "R1" }, { risk: "R2" }, { risk: "R3" }],
      extra: true,
    }, schema);
    expect(projected).toEqual({
      businessConstraints: ["A", "B；C；D"],
      technicalRisks: [{ risk: "R1" }, { risk: "R2" }, { risk: "R3" }],
    });
    expect(() => validateRequirementSchema(projected, schema, "RiskAssessor response")).toThrow(/technicalRisks.*maxItems/u);
    for (const value of [["A", "", "B"], ["A", { risk: "keep" }, "B"]]) {
      expect(projectDeclaredFields(value, schema.properties.businessConstraints)).toEqual(value);
    }
    expect(projectDeclaredFields(["A"], { type: "array", maxItems: 0, items: { type: "string" } })).toEqual(["A"]);
  });
  it("keeps every risk when only equal-impact and equal-severity pairs can fit", () => {
    const risks = ["R1", "R2", "R3"].map(risk => ({ risk, level: "high", impact: "delay" }));
    const schema = { type: "array", maxItems: 2, items: { type: "object" } };
    expect(projectDeclaredFields(risks, schema)).toEqual([{ ...risks[0], risk: "R1；R2" }, risks[2]]);
    expect(risks[0]!.risk).toBe("R1");
    for (const change of [{ level: "low" }, { impact: "overrun" }, { risk: "" }]) {
      const mixed = [risks[0], { ...risks[1], ...change }, risks[2]];
      expect(projectDeclaredFields(mixed, schema)).toEqual(mixed);
    }
  });
});
