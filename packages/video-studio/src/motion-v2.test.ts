import { describe, expect, it } from "vitest";
import {
  COOL_MIN_SHARE, COOL_MOTION_IDS, MOTION_BY_ID, MOTION_LIBRARY,
} from "./motion-v2/library.js";
import { applyNarrativeMotionV2, assertCoolMotionV2 } from "./motion-v2/adapter.js";
import { coolQuota, validateAdvancedMotion } from "./motion-v2/planner.js";

type Row = Record<string, unknown>;

const line = (text: string, cast: boolean) => cast
  ? `出镜者面对镜头自然说：「${text}」`
  : `仅画外旁白：「${text}」`;

/** Five-shot prompt shapes modelled on the Edit Test G6 prompt package. */
function promptPackage(): Row[] {
  const seeds = [
    { cast: true, subject: "李大鹏一人，深炭灰针织衫、黑色直筒裤和黑框眼镜", scene: "清晨热闹的南昌街口",
      action: "笑着向镜头招手，转身向前带路，脚步带起衣角", line: "我是李大鹏！今天带你冲进南昌的烟火气！",
      purpose: "用笑容和向前的脚步把观众拉进南昌的早晨" },
    { cast: false, subject: "南昌拌粉和瓦罐汤", scene: "清晨街边木桌",
      action: "筷子挑起油亮米粉，热气从瓦罐口冒出来", line: "先嗦一口拌粉，再喝一勺热汤！",
      purpose: "从热气和米粉的油亮里让观众先饿起来" },
    { cast: false, subject: "滕王阁的朱柱和飞檐", scene: "滕王阁外立面",
      action: "飞檐和朱柱在阳光里闪亮，云影掠过屋脊", line: "现在登滕王阁，把一城风光尽收眼底！",
      purpose: "从檐角打开整座城的晨光" },
    { cast: false, subject: "赣江江面与白鹭", scene: "滕王阁上看赣江日落",
      action: "江面波光跳动，白鹭从左边飞向右边", line: "看，赣江的落日正给南昌镀金！",
      purpose: "用落日和江面的运动带出城市方向" },
    { cast: true, subject: "李大鹏站在江边，深炭灰针织衫和黑框眼镜连续", scene: "灯火亮起的江边",
      action: "转身对镜头笑，向江边伸手指路", line: "别宅了，来南昌，把江风装进口袋！",
      purpose: "把江风装进口袋，邀请观众出发" },
  ];
  const seconds = [7, 6, 7, 5, 5];
  const baseline = "清晨有朝气的城市旅行短片，行动感、真实街头光";
  return seeds.map((seed, index) => ({
    shotId: "S0" + (index + 1),
    duration: seconds[index]!,
    prompt: "旧提示词 " + (index + 1),
    promptCharCount: 5,
    fields: {
      director_instruction: seed.purpose,
      constraint: "9:16画幅，480p分辨率，24fps，MP4格式",
      baseline,
      scene: seed.scene,
      lighting: "清晨暖色侧光",
      camera_movement: "旧运镜",
      composition: "旧构图",
      action: seed.action,
      character: seed.cast ? "李大鹏，" + seed.subject : "无人物出场，" + seed.subject,
      dialogue: line(seed.line, seed.cast),
      portraits: seed.cast ? ["portrait-set://li-dapeng/v2/front"] : "NONE",
      depth_of_field: "旧景深",
      timeline: "0秒至" + seconds[index] + "秒，" + seed.action,
      pacing: "旧节奏",
      transition: "旧转场",
    },
  }));
}

function briefWithMotion(): Row {
  return {
    intent: "来南昌玩，跟着我冲！",
    style: "清晨有朝气的城市旅行短片，行动感、真实街头光",
    duration: 30,
    aspectRatio: "9:16",
    language: "zh",
    motion: { version: 2, genre: "travel", intensity: "bold" },
  };
}

const assemble = (shot: Row, fields: Row) => "新提示词\n" + fields.timeline + "\n" + fields.camera_movement;

describe("motion v2 migrated into Edit Test", () => {
  it("keeps the complete 31-entry library and the 30% cool share contract", () => {
    expect(MOTION_LIBRARY.motions).toHaveLength(31);
    expect(COOL_MOTION_IDS).toHaveLength(27);
    expect(COOL_MIN_SHARE).toBe(0.3);
    for (const id of ["A1", "A2", "A3", "A8"]) expect(MOTION_BY_ID[id]?.cool).toBe(false);
    for (const id of ["A4", "A6", "B4", "B8", "D1", "D6", "D2"]) expect(MOTION_BY_ID[id]?.cool).toBe(true);
    for (const id of ["A1", "A4", "A6", "B1", "B8", "D1", "D7"]) {
      const motion = MOTION_BY_ID[id]!;
      expect(motion.trajectory).toBeTruthy();
      expect(motion.speed_profile).toBeTruthy();
      expect(motion.fallback).toBeTruthy();
      expect(motion.control.prompt).toBeTruthy();
    }
  });

  it("computes the hard quota per shot count: ceil(n*30%), never below 1", () => {
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      const shots = Array.from({ length: n }, (_, index) => ({ cool: index < Math.max(1, Math.ceil(n * .3)), motion_id: "B4" }));
      const quota = coolQuota(shots);
      expect(quota.minimum).toBe(Math.max(1, Math.ceil(n * .3)));
      expect(quota.satisfied).toBe(true);
      expect(quota.minimumShare).toBe(.3);
    }
  });

  it("rejects a configured plan when constraints cannot satisfy the cool quota", () => {
    const shots = promptPackage();
    const brief = briefWithMotion();
    brief.motion = { ...(brief.motion as Row), shots: Object.fromEntries(
      shots.map((shot, index) => ["S0" + (index + 1), { motion_id: "A1", locked: true, view: "open" }])
    ) };
    expect(() => applyNarrativeMotionV2(shots as Row[], { brief, intent: String(brief.intent), assemble }))
      .toThrow(/MOTION_COOL_QUOTA/);
  });

  it("plans auto motion, injects the eight fields, rebuilds prompt and enforces quota", () => {
    const shots = promptPackage();
    const brief = briefWithMotion();
    const before = structuredClone(shots);
    const applied = applyNarrativeMotionV2(shots, { brief, intent: String(brief.intent), assemble });
    expect(applied).not.toBeNull();
    expect(applied!.policy.total).toBe(5);
    expect(applied!.policy.minimum).toBe(2);
    expect(applied!.policy.satisfied).toBe(true);
    expect(applied!.policy.count).toBeGreaterThanOrEqual(2);
    expect(applied!.schema).toBe("edit-mini/motion-v2");
    expect(applied!.shots.some(shot => shot.cool)).toBe(true);
    for (const [index, shot] of shots.entries()) {
      const fields = shot.fields as Row;
      expect(shot._workloomMotionV2).toMatchObject({ schema: "edit-mini/motion-v2", digest: applied!.digest });
      expect(fields.camera_movement).toContain("高级运镜");
      expect(fields.composition).not.toBe((before[index]!.fields as Row).composition);
      expect(fields.timeline).not.toBe((before[index]!.fields as Row).timeline);
      expect(String(shot.prompt)).toContain("新提示词");
      expect(String(shot.prompt)).toContain(String(fields.timeline));
    }
    expect(assertCoolMotionV2(shots).count).toBe(applied!.policy.count);
    expect(() => validateAdvancedMotion({ version: 2, genre: "travel", intensity: "bold" }, 5)).not.toThrow();
  });

  it("leaves an unconfigured brief untouched", () => {
    const shots = promptPackage();
    const brief = briefWithMotion();
    delete brief.motion;
    const before = structuredClone(shots);
    expect(applyNarrativeMotionV2(shots, { brief, intent: String(brief.intent), assemble })).toBeNull();
    expect(shots).toEqual(before);
  });

  it("fails closed on bad duration, shot order, and an invalid motion version", () => {
    const shots = promptPackage();
    const brief = briefWithMotion();
    const badTotal = { ...brief, duration: 31 };
    expect(() => applyNarrativeMotionV2(shots, { brief: badTotal, intent: String(brief.intent), assemble }))
      .toThrow(/MOTION_V2_TOTAL/);
    const missingId = structuredClone(shots);
    delete missingId[1]!.shotId;
    expect(() => applyNarrativeMotionV2(missingId, { brief, intent: String(brief.intent), assemble }))
      .toThrow(/MOTION_V2_SHOT_ID/);
    const old = { ...brief, motion: { version: 1 } };
    expect(() => applyNarrativeMotionV2(shots, { brief: old, intent: String(brief.intent), assemble }))
      .toThrow(/MOTION_INVALID/);
  });

  it("maps edit-test shot ids such as opening without changing the planner's S01 order", () => {
    const shots = promptPackage();
    const ids = ["opening", "scene-2", "scene-3", "scene-4", "ending"];
    for (const [index, shot] of shots.entries()) shot.shotId = ids[index];
    const applied = applyNarrativeMotionV2(shots, { brief: briefWithMotion(), intent: "冲进南昌的早晨", assemble });
    expect(applied).not.toBeNull();
    expect(applied!.policy.satisfied).toBe(true);
    expect(applied!.shots.map(shot => shot.shotId)).toEqual(ids);
    expect(assertCoolMotionV2(shots).satisfied).toBe(true);
  });

  it("does not use the four non-cool basic moves to fake the quota", () => {
    const base = promptPackage();
    const applied = applyNarrativeMotionV2(base, { brief: briefWithMotion(), intent: "冲进南昌的早晨", assemble })!;
    const coolIds = applied.shots.filter(shot => shot.cool).map(shot => shot.motionId);
    expect(coolIds.length).toBe(applied.policy.count);
    for (const id of coolIds) expect(MOTION_BY_ID[id]?.cool).toBe(true);
    expect(applied.policy.excludedBasicIds).toEqual(["A1", "A2", "A3", "A8"]);
  });
});
