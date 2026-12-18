import { describe, expect, it } from "vitest";
import { reviewControlWindows } from "./control-observations.js";
import type { ShotControlPlan } from "./shot-controls.js";

function fixture(count = 2) {
  const plan: ShotControlPlan = { version: 1, shots: Array.from({length:count}, (_, i) => ({
    shotId: "A" + i, subject: "闹钟", action: "指针跳动", cast: false, scene: "夜晚的书房",
    duration: 2, line: null, events: [{ id: "滴答", start: 0, end: 2, action: "秒针跳至整点",
      sound: "响起一声滴答", protectCut: true }],
  })) };
  const clock = { fps: 24, finalFrames: count*48 + 6, introFrames: 6, finalSha256: "f".repeat(64),
    shots: plan.shots.map(({shotId}, i) => ({ shotId, mediaSha256: i.toString(16).padStart(64,"0"),
      startFrame: i*48, endFrame: i*48 + 48, overlapFrames: 0, sourceSeconds: 2, hasAudio: true })) };
  const entries = { version: 1, observations: reviewControlWindows(plan,clock).windows.map(
    ({ stage, shotId, eventId, mediaSha256, start, end }) => ({ stage, shotId, eventId, mediaSha256,
      start, end, visual: "pass", audio: "pass", reviewer: "校片人甲", note: "指针到达整点时有短响" })) };
  return { plan, clock, entries };
}
describe("raw and final review windows", () => {
  it("keeps the source clock local and offsets the master by the exact prepended cover", () => {
    const { plan, clock, entries } = fixture();
    const report = reviewControlWindows(plan,clock);
    expect(report.nextAction).toBe("inspect-source");
    expect(report.cuts[1]).toMatchObject({ finalStart: 2.25, earliestCut: 2, finalExit: 4.25, lastUnblendedFrame: 101 });
    expect(report.windows.map(w=>w.start)).toEqual([0,0,0.25,0.25,0,0,2.25,2.25]);
    const reviewed = reviewControlWindows(plan,clock,entries);
    expect(reviewed).toMatchObject({ nextAction:"independent-review", automaticApproval:false, authorization:"none",
      paidCalls:0, reviewerIdentity:"unverified" });
    expect(reviewed.groups.map(g=>g.reported)).toEqual([4,4]);
  });

  it("covers the full 200 shots and rejects an extra shot", () => {
    const { plan,clock,entries } = fixture(200);
    expect(reviewControlWindows(plan,clock,entries).windows.length).toBe(800);
    plan.shots.push(plan.shots[0]!);
    expect(()=>reviewControlWindows(plan,clock,entries)).toThrow("CONTROL_PLAN_INVALID");
  });

  it("blocks a cut at the outgoing protected frame and any lost incoming event", () => {
    const { plan, clock } = fixture();
    const next=clock.shots[1]!;
    next.overlapFrames=1;
    next.startFrame--;
    next.endFrame--;
    clock.finalFrames--;
    expect(()=>reviewControlWindows(plan,clock)).toThrow("CONTROL_PROTECTED_CUT");
    plan.shots[0]!.events![0]!.end=47/24;
    expect(()=>reviewControlWindows(plan,clock)).toThrow("CONTROL_EVENT_OBSCURED");
    plan.shots[1]!.events![0]!.start=1/24;
    expect(reviewControlWindows(plan,clock).cuts[0]?.lastUnblendedFrame).toBe(52);
  });

  it.each([
    ["SHOT_ORDER",{shotId:"other"}],["SOURCE_SHORT",{sourceSeconds:1.99}],
    ["CLOCK_DISCONTINUITY",{startFrame:1}],["DURATION_DRIFT",{endFrame:49}],
    ["CLOCK_INVALID",{overlapFrames:-1}],
  ] as const)("rejects %s", (code, patch) => {
    const { plan, clock } = fixture();
    Object.assign(clock.shots[0]!,patch);
    expect(()=>reviewControlWindows(plan,clock)).toThrow("CONTROL_"+code);
  });

  it.each([
    ["OBSERVATION_UNKNOWN",{eventId:"missing"}],["OBSERVATION_STALE",{mediaSha256:"0".repeat(64)}],
    ["OBSERVATION_WINDOW",{start:0}],["AUDIO_CHECK_REQUIRED",{audio:"na"}],
    ["OBSERVATION_INVALID",{reviewer:" "}],["OBSERVATION_INVALID",{note:"伪造\n分行"}],
    ["OBSERVATION_INVALID",{approval:true}],["OBSERVATION_INVALID",{end:0.25}],
  ] as const)("rejects %s observations", (code, patch) => {
    const { plan,clock,entries } = fixture();
    Object.assign(entries.observations[3]!,patch);
    expect(()=>reviewControlWindows(plan,clock,entries)).toThrow("CONTROL_"+code);
  });

  it("rejects duplicate rows, false audio and incomplete review claims", () => {
    const { plan,clock,entries } = fixture();
    entries.observations.push(entries.observations[0]!);
    expect(()=>reviewControlWindows(plan,clock,entries)).toThrow("CONTROL_OBSERVATION_DUPLICATE");
    entries.observations.pop();
    clock.shots[0]!.hasAudio=false;
    expect(()=>reviewControlWindows(plan,clock,entries)).toThrow("CONTROL_AUDIO_TRACK_MISSING");
    clock.shots[0]!.hasAudio=true;
    const next=()=>reviewControlWindows(plan,clock,entries).nextAction;
    entries.observations.pop();
    expect(next()).toBe("inspect-master");
    entries.observations[2]!.audio="fail";
    expect(next()).toBe("review-edit");
    entries.observations[1]!.visual="unclear";
    expect(next()).toBe("inspect-source");
    entries.observations[1]!.visual="fail";
    expect(next()).toBe("review-source");
  });
});
