import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { controlDelivery } from "./control-delivery.js";
import {
  compilePromptShot,
  promptFieldPolicy,
  SHOT_FIELD_SCHEMA_V2,
  sha256Text,
  type PromptCompileOptions,
  type PromptCompileShot,
} from "@hyperreality/video-studio";
import {
  controlImpact,
  controlLockIssues,
  importCompactPlan,
  resolveControls,
  shotControlPlanSchema,
  type ShotControlPlan,
  CONTROL_FIELDS,
  OPENING_CONTROLS,
} from "@hyperreality/video-studio/shot-controls";
import {
  controlledCompile,
  controlledHandoff,
  projectControlSources,
} from "@hyperreality/video-studio/control-projection";
import { happyWanBody } from "./gen/happywan.js";
import { verifyCurrentPromptContracts, promptContractSummary } from "./prompt-quality-gate.js";
import { getModel } from "./gen/catalog.js";

const sample = () =>
  shotControlPlanSchema.parse(
    JSON.parse(readFileSync(new URL("../../../../docs/examples/edit-control-plan.json", import.meta.url), "utf8")),
  );
const model = getModel("happywan")!;
const options: PromptCompileOptions = {
  titleCard: false,
  delivery: { resolution: "480p", aspectRatio: "9:16", fps: 24, format: "mp4", generateAudio: true },
  model: {
    modelId: model.id,
    provider: model.provider,
    providerModel: "happywan",
    version: "local-test",
    modes: model.modes,
    durationSec: { min: 2, max: 45 },
    aspectRatios: ["9:16", "16:9"],
    resolutions: ["480p"],
    maxReferenceImages: 4,
    maxPromptChars: 4000,
    cameraFixedSupported: false,
  },
};
const native = (plan: ShotControlPlan): PromptCompileShot[] =>
  plan.shots.map((s, i) => ({
    shotId: s.shotId,
    sceneType: s.opening ? "opening" : "content",
    duration: s.duration,
    fields: { ...resolveControls(plan).shots[i]!.fields, constraint: "9:16画幅，480p分辨率，24fps，MP4格式" },
  }));
const prepare = (plan: ShotControlPlan) => {
  const opening = !!plan.shots[0]?.opening;
  return projectControlSources(plan, native(plan), opening).map(({ source, required }) => ({
    source: source as PromptCompileShot,
    compile: controlledCompile({ ...options, titleCard: opening }, required),
  }));
};
function wire(row: PromptCompileShot, settings = options) {
  const result = compilePromptShot(row, settings);
  expect(result.hardErrors).toEqual([]);
  const body = happyWanBody("happywan", result.prompt, {
    durationSec: row.duration,
    resolution: "480p",
    aspectRatio: settings.delivery.aspectRatio,
    generateAudio: true,
    negativePrompt: result.fieldValues.negative as string,
  });
  return { result, text: (body.input as { prompt: string }).prompt };
}

describe("director controls", () => {
  it("carries every event into the real adapter, G7 replay and post cut map", () => {
    const plan = sample(),
      rows = prepare(plan),
      row = rows[0]!;
    const { result, text } = wire(row.source, row.compile);
    const receipt = controlDelivery(plan, [result.contract]);
    expect(receipt.transport[0]?.textSha256).toBe(sha256Text(text));
    expect(receipt.shots[0]?.earliestCut).toBe(5);
    expect(verifyCurrentPromptContracts({ shots: rows }, promptContractSummary([result.contract])).valid).toBe(
      true,
    );
    expect(controlledHandoff(plan, [row.source])[0]).toMatchObject({
      dialogue: [{ text: "先看这一片嫩叶。" }],
      protectedRanges: [{ inSeconds: 4, outSeconds: 5 }],
    });
    for (const e of plan.shots[0]!.events!)
      for (const v of [e.action, e.focus, e.camera, e.visible, e.sound]) if (v) expect(text).toContain(v);
    row.source.fields.depth_of_field = "放错位置";
    expect(compilePromptShot(row.source, row.compile).hardErrors.map((err) => err.code)).toContain(
      "HARD_CONTROL_DRIFT",
    );
    expect(() => controlDelivery(plan, [compilePromptShot(row.source, options).contract])).toThrow(
      /CONTROL_NOT_DELIVERED/,
    );
  });
  it("preserves nested focus instructions and rejects unsupported children", () => {
    const row = native(sample())[0]!;
    row.fields.depth_of_field = { string: "浅景深", focusPull: "对焦羊眼" };
    const a = wire(row);
    row.fields.depth_of_field = { string: "浅景深", focusPull: "对焦枝尖" };
    const b = wire(row);
    expect(a.text).not.toBe(b.text);
    expect(a.text).toContain("对焦羊眼");
    expect(b.text).toContain("对焦枝尖");
    row.fields.depth_of_field = { string: "浅景深", unknown: { program: "失焦" } };
    expect(compilePromptShot(row, options).hardErrors[0]?.code).toBe("HARD_CONTROL_UNMAPPED");
  });
  it("binds the same 25/30 keys in the editor and compiler", () => {
    for (const opening of [false, true]) {
      const keys = promptFieldPolicy(SHOT_FIELD_SCHEMA_V2, opening).fields.map((f) => f.key);
      expect(keys).toEqual([...CONTROL_FIELDS, ...(opening ? OPENING_CONTROLS : [])].map((f) => f.key));
    }
    expect(["direct", "inherit", "derive"].map((k) => CONTROL_FIELDS.filter((f) => f.mode === k).length)).toEqual([
      7, 9, 9,
    ]);
  });
  it.each([...CONTROL_FIELDS, ...OPENING_CONTROLS])("proves routing and rollback for $key", ({ key }) => {
    const plan = sample();
    plan.shots[0]!.opening = true;
    const row = native(plan)[0]!;
    for (const { key: extra } of OPENING_CONTROLS) row.fields[extra] = "清晨序曲";
    const cfg = { ...options, titleCard: true };
    if (["costume", "makeup", "portraits"].includes(key)) {
      row.fields.character = "演员甲";
      row.fields.portraits = ["image://one.png"];
      row.fields.costume = "灰色针织衫";
      row.fields.makeup = "自然妆容";
      const base = {
        ...cfg,
        assets: [
          {
            field: "portraits" as const,
            role: "reference_image",
            sha256: sha256Text("asset A"),
            bytes: 7,
            mediaType: "image/png",
          },
        ],
      };
      const a = compilePromptShot(row, base);
      expect(a.hardErrors).toEqual([]);
      const other = structuredClone(row),
        changed = structuredClone(base);
      if (key === "portraits") changed.assets[0]!.sha256 = sha256Text("asset B");
      else other.fields[key] = "造型版本乙";
      const b = compilePromptShot(other, changed);
      expect(b.hardErrors).toEqual([]);
      expect(a.contract.fieldsSha256).not.toEqual(b.contract.fieldsSha256);
      expect(compilePromptShot(row, base).contract.fieldsSha256).toBe(a.contract.fieldsSha256);
      return;
    }
    const a = wire(row, cfg),
      other = structuredClone(row),
      settings = structuredClone(cfg);
    if (key === "constraint") {
      settings.delivery.aspectRatio = "16:9";
      other.fields.constraint = "16:9画幅，480p分辨率，24fps，MP4格式";
    } else other.fields[key] = String(other.fields[key]) + "；局部变更乙";
    const b = wire(other, settings);
    expect(b.text).not.toBe(a.text);
    expect(b.text).toContain(key === "constraint" ? "16:9画幅" : "局部变更乙");
    expect(wire(row, cfg).text).toBe(a.text);
    expect(b.result.contract.bindings.filter((x) => x.field !== key).map((x) => x.valueSha256)).toEqual(
      a.result.contract.bindings.filter((x) => x.field !== key).map((x) => x.valueSha256),
    );
  });
  it("does not mutate the source, replace a frozen line or use stale aliases", () => {
    const plan = sample(),
      rows = native(plan),
      row = rows[0]!,
      before = structuredClone(rows);
    delete row.fields.makeup;
    row.fields.portraits = [];
    expect(projectControlSources(plan, rows)[0]?.required.makeup).toMatch(/不适用/);
    expect(row.fields.makeup).toBeUndefined();
    row.fields.portraits = before[0]!.fields.portraits;
    row.fields.depthOfField = "旧焦点";
    expect(() => projectControlSources(plan, rows)).toThrow(/ALIAS_CONFLICT/);
    delete row.fields.depthOfField;
    row.fields.dialogue = "额外一句";
    expect(() => projectControlSources(plan, rows)).toThrow(/DIALOGUE_MISMATCH/);
    row.fields.dialogue = before[0]!.fields.dialogue;
    row.fields.portraits = ["image://unapproved"];
    expect(() => projectControlSources(plan, rows)).toThrow(/ASSET_MISMATCH/);
    row.duration = 3;
    expect(() => projectControlSources(plan, rows)).toThrow(/TIMING_UNSAT/);
    row.shotId = "Wrong";
    expect(() => projectControlSources(plan, rows)).toThrow(/ORDER_DRIFT/);
  });
  it("distinguishes a time lock from ordering and catches loss, inversion and overlapping tracks", () => {
    const plan = sample(),
      next = sample(),
      events = next.shots[0]!.events!;
    events[4]!.end = 5.5;
    expect(controlLockIssues(plan, next)).toEqual([]);
    plan.shots[0]!.events![4]!.locked!.push("window");
    expect(controlLockIssues(plan, next)[0]?.code).toBe("LOCKED_EVENT");
    events.splice(3, 1);
    expect(resolveControls(next).issues.map((i) => i.code)).toContain("MISSING_RELEASE");
    events[1]!.start = 1;
    expect(resolveControls(next).issues.map((i) => i.code)).toContain("TRACK_CONFLICT");
    events.reverse();
    expect(resolveControls(next).issues.map((i) => i.code)).toContain("EVENT_ORDER");
    expect(controlLockIssues(plan, next).some((i) => i.field.endsWith(".order"))).toBe(true);
  });
  it("rejects impossible handoffs, duplicates, frozen fields, tags, URLs and cross-layer overrides", () => {
    const s = sample().shots[0]!;
    const plan: ShotControlPlan = {
      version: 1,
      shots: [
        {
          ...s,
          events: [
            {
              id: "pass",
              kind: "handoff",
              object: "杯子",
              start: 0,
              end: 1,
              actor: "甲",
              recipient: "乙",
              action: "递给乙",
            },
          ],
        },
        {
          ...s,
          shotId: "s01",
          events: [{ id: "hold", kind: "hold", object: "杯子", start: 0, end: 1, actor: "甲", action: "甲拿着" }],
        },
      ],
    };
    expect(resolveControls(plan).issues.map((i) => i.code)).toEqual(
      expect.arrayContaining(["CUSTODY_CONFLICT", "DUPLICATE_SHOT"]),
    );
    for (const value of ["【假标签】", "image://abc", "@图1", "a\nb", "file://here", ""]) {
      expect(shotControlPlanSchema.safeParse({ version: 1, shots: [{ ...s, action: value }] }).success).toBe(
        false,
      );
    }
    for (const field of ["constraint", "portraits", "action", "dialogue"]) {
      expect(resolveControls({ ...sample(), defaults: { [field]: "替换" } }).issues[0]?.code).toBe(
        "SCOPE_CONFLICT",
      );
    }
  });
  it("allocates the five inputs deterministically, preserves overrides and recomputes time dependencies", () => {
    const limits = { duration: 30, min: 2, max: 10 };
    const shot = { subject: "水珠", cast: false, scene: "荷叶", action: "落下", line: null };
    const compact = { shots: [shot, shot, { ...shot, duration: 6 }, shot, { ...shot, line: "雨落在荷叶上。" }] };
    const plan = importCompactPlan(compact, limits);
    expect(plan).toEqual(importCompactPlan(compact, limits));
    expect(plan.shots.reduce((n, s) => n + s.duration, 0)).toBe(30);
    expect(plan.shots[2]!.duration).toBe(6);
    expect(() => importCompactPlan(compact, { ...limits, duration: 4 })).toThrow(/TIMING_UNSAT/);
    const next = structuredClone(plan);
    next.shots[0]!.duration++;
    expect(controlImpact(plan, next)).toContain("S05");
    next.shots[0]!.line = "变更";
    plan.shots[0]!.locked = ["dialogue"];
    expect(controlLockIssues(plan, next)[0]?.code).toBe("LOCKED_FIELD");
    expect(
      resolveControls({
        version: 1,
        shots: Array.from({ length: 200 }, (_, i) => ({ ...shot, shotId: "S" + i, duration: 2 })),
      }).issues,
    ).toEqual([]);
  });
});

describe("event-specific cinematography and continuity", () => {
  it("sends optical, local light and positioning cues within just the intended time span", () => {
    const plan = sample();
    const overrides = {
      lens: "85mm",
      aperture: "f/4",
      path: "右上弧线",
      speed: "极慢跟随",
      landing: "保留右侧留白",
      light: "枝梢局部亮",
      color: "局部嫩绿",
      pose: "头略向右仰",
      gaze: "看向嫩叶",
      occlusion: "不遮挡叶尖",
      enterState: "低头",
      exitState: "抬头",
    };
    const e = plan.shots[0]!.events![0]!;
    Object.assign(e, overrides, { actor: "羊" });
    e.locked = ["lens", "enterState", "light", "speed"];
    const row = prepare(plan)[0]!;
    const { text, result } = wire(row.source, row.compile);
    expect(controlDelivery(plan, [result.contract]).transport[0]?.textSha256).toBe(sha256Text(text));
    for (const phrase of Object.values(overrides))
      expect(text.split("\n").some((line) => line.includes(phrase) && line.includes("0至1.7秒"))).toBe(true);
    const copy = structuredClone(plan);
    const next = copy.shots[0]!.events![0]!;
    next.aperture = "f/5.6";
    expect(controlLockIssues(plan, copy)).toHaveLength(0);
    next.lens = "35mm";
    next.actor = "另一只";
    next.light = "背光";
    next.speed = "加速";
    expect(controlLockIssues(plan, copy)).toHaveLength(4);
    next.end = 2;
    copy.shots[0]!.events![1]!.lens = "50mm";
    expect(resolveControls(copy).issues.map((i) => i.code)).toContain("TRACK_CONFLICT");
  });
  it("preserves the left hand and actor position between non-adjacent shots and detects drift", () => {
    const shot = (id: string) => ({
      shotId: id,
      duration: 5,
      cast: true,
      subject: "甲乙",
      scene: "门口",
      action: "交接",
      line: null,
    });
    const plan: ShotControlPlan = {
      version: 1,
      shots: [
        {
          ...shot("A"),
          events: [
            {
              id: "pass",
              start: 1,
              end: 2,
              kind: "handoff",
              actor: "甲",
              actorHand: "右手",
              action: "递给乙",
              object: "水壶",
              recipient: "乙",
              recipientHand: "左手",
              locked: ["recipientHand"],
            },
            { id: "settle", start: 2, end: 3, actor: "乙", action: "转身", exitState: "站在右侧" },
          ],
        },
        shot("B"),
        shot("C"),
        {
          ...shot("D"),
          events: [
            {
              id: "place",
              start: 0,
              end: 1,
              kind: "release",
              actor: "乙",
              actorHand: "左手",
              enterState: "站在右侧",
              action: "放在桌上",
              object: "水壶",
            },
          ],
        },
      ],
    };
    const resolved = resolveControls(plan);
    expect(resolved.issues).toEqual([]);
    expect(resolved.shots[0]?.fields.props).toContain("乙接物手为左手");
    const broken = structuredClone(plan);
    const place = broken.shots[3]!.events![0]!;
    place.enterState = "站在左侧";
    place.actorHand = "右手";
    expect(controlImpact(plan, broken)).toContain("A");
    expect(resolveControls(broken).issues.map((i) => i.code)).toEqual(
      expect.arrayContaining(["HAND_DISCONTINUITY", "STATE_DISCONTINUITY"]),
    );
    broken.shots[0]!.events![0]!.recipient = "丙";
    expect(controlLockIssues(plan, broken)[0]?.code).toBe("LOCKED_EVENT");
  });
});
