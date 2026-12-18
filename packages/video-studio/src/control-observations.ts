/** Observations are supplied by reviewers. A matching media digest and a legal
 * time code are necessary for attribution, but confer no approval or authority. */
import { z } from "zod";
import { resolveControls, shotControlPlanSchema, type ControlShot } from "./shot-controls.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const note = (length: number) => z.string().trim().min(1).max(length).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u);
const seconds = z.number().finite().nonnegative();
const verdict = z.enum(["pass", "fail", "unclear"]);
const observation = z.object({
  stage: z.enum(["raw", "final"]), shotId: note(128), eventId: note(120).optional(),
  mediaSha256: digest, start: seconds, end: seconds,
  visual: verdict, audio: z.union([verdict, z.literal("na")]), note: note(1000), reviewer: note(120),
}).strict().refine(row => row.end > row.start);
export const observationFile = z.object({
  version: z.literal(1), observations: z.array(observation).max(2 * 200 * 65),
}).strict();

const frame = z.number().int().nonnegative();
const frames = frame.positive();
const mediaClock = z.object({
  fps: frames.max(120), finalSha256: digest, finalFrames: frames, introFrames: frame,
  shots: z.array(z.object({
    shotId: note(128), mediaSha256: digest, sourceSeconds: seconds.positive(), hasAudio: z.boolean(),
    startFrame: frame, endFrame: frames, overlapFrames: frame,
  }).strict()).min(1).max(200),
}).strict();

type Observation = z.infer<typeof observation>;
type Stage = Observation["stage"];
type Slot = Pick<Observation, "stage" | "shotId" | "eventId" | "mediaSha256" | "start" | "end">;
type ReviewState = "pending" | "obscured" | "reported" | "mismatch";
const key = ({ stage, shotId, eventId }: Pick<Slot, "shotId" | "stage" | "eventId">) =>
  JSON.stringify([stage, shotId, eventId ?? null]);
const requireMatch: (ok: unknown, code: string) => asserts ok = (ok, code) => {
  if (!ok) throw new Error("CONTROL_" + code);
};
const tolerance = 1e-7;

function observationsFor(value: unknown) {
  const rows = new Map<string, Observation>();
  if (value === undefined) return rows;
  const parsed = observationFile.safeParse(value);
  requireMatch(parsed.success, "OBSERVATION_INVALID");
  for (const row of parsed.data.observations) {
    requireMatch(!rows.has(key(row)), "OBSERVATION_DUPLICATE");
    rows.set(key(row), row);
  }
  return rows;
}

function verifyObservation(slot: Slot, row: Observation | undefined, sound: boolean, hasAudio: boolean): ReviewState {
  if (!row) return "pending";
  requireMatch(slot.mediaSha256 === row.mediaSha256, "OBSERVATION_STALE");
  requireMatch(row.start + tolerance >= slot.start && row.end <= slot.end + tolerance, "OBSERVATION_WINDOW");
  requireMatch(!sound || row.audio !== "na", "AUDIO_CHECK_REQUIRED");
  requireMatch(hasAudio || row.audio !== "pass", "AUDIO_TRACK_MISSING");
  if (row.visual === "fail" || row.audio === "fail") return "mismatch";
  if (row.visual === "unclear" || row.audio === "unclear") return "obscured";
  return "reported";
}

function hasSound(shot: ControlShot, field: string | undefined) {
  return !!(shot.line || shot.voice || shot.sound || field || shot.events?.some(event => event.sound));
}

/** Local intervals are half-open. Overlap consumes visible frames on BOTH
 * sides. A protected exit is the first frame after the protected action. */
export function reviewControlWindows(planValue: unknown, measured: unknown, entries?: unknown) {
  const parsed = shotControlPlanSchema.safeParse(planValue);
  requireMatch(parsed.success, "PLAN_INVALID");
  const plan = parsed.data;
  const resolved = resolveControls(plan);
  requireMatch(!resolved.issues.length, "PLAN_CONFLICT");
  const timing = mediaClock.safeParse(measured);
  requireMatch(timing.success, "CLOCK_INVALID");
  const clock = timing.data;
  const { fps, shots, introFrames } = clock;
  const supplied = observationsFor(entries);
  const stages: Stage[] = ["raw", "final"];
  const results: Array<Slot & { state: ReviewState; soundRequired: boolean }> = [];
  const known = new Set<string>();
  requireMatch(shots.length === plan.shots.length && shots.at(-1)!.endFrame + introFrames === clock.finalFrames,
    "CLOCK_COUNT");
  let cursor = 0;
  const cuts = plan.shots.map((shot, i) => {
    const { shotId } = shot;
    const measured = shots[i]!, control = resolved.shots[i]!;
    const { startFrame, endFrame, overlapFrames } = measured;
    const incoming = shots[i + 1]?.overlapFrames ?? 0;
    const visibleFrames = endFrame - startFrame - incoming;
    requireMatch(measured.shotId === shotId, "SHOT_ORDER");
    requireMatch(startFrame === cursor - overlapFrames && endFrame > startFrame && overlapFrames < visibleFrames,
      "CLOCK_DISCONTINUITY");
    cursor = endFrame;
    requireMatch(visibleFrames >= Math.ceil(control.earliestCut * fps - tolerance), "PROTECTED_CUT");
    requireMatch(endFrame - startFrame === shot.duration * fps, "DURATION_DRIFT");
    requireMatch(measured.sourceSeconds + 1e-6 >= shot.duration, "SOURCE_SHORT");
    const offset = (startFrame + introFrames) / fps;
    const exit = visibleFrames / fps;
    for (const stage of stages) {
      const raw = stage === "raw";
      const add = (start: number, end: number, soundRequired: boolean, eventId?: string) => {
        const slot: Slot = { shotId, ...(eventId ? { eventId } : {}), stage,
          start: raw ? start : start + offset, end: raw ? end : end + offset,
          mediaSha256: raw ? measured.mediaSha256 : clock.finalSha256 };
        const id = key(slot);
        known.add(id);
        const state = verifyObservation(slot, supplied.get(id), soundRequired, !raw || measured.hasAudio);
        results.push({ ...slot, soundRequired, state });
      };
      add(raw ? 0 : overlapFrames / fps, raw ? shot.duration : exit, hasSound(shot, control.fields.audio));
      for (const event of shot.events ?? []) {
        // Even an unlocked event cannot silently disappear into a transition.
        requireMatch(event.start + tolerance >= overlapFrames / fps && event.end <= exit + tolerance,
          "EVENT_OBSCURED");
        add(event.start, event.end, !!event.sound, event.id);
      }
    }
    return { shotId, finalStart: offset, earliestCut: control.earliestCut, finalExit: offset + exit,
      lastUnblendedFrame: endFrame + introFrames - incoming - 1 };
  });
  requireMatch([...supplied.keys()].every(id => known.has(id)), "OBSERVATION_UNKNOWN");
  const groups = stages.map(stage => {
    const rows = results.filter(row => row.stage === stage);
    const count = (state: ReviewState) => rows.filter(row => row.state === state).length;
    return { stage, expected: rows.length, pending: count("pending"), unclear: count("obscured"),
      mismatches: count("mismatch"), reported: count("reported") };
  });
  const raw = groups[0]!, final = groups[1]!;
  const nextAction = raw.mismatches ? "review-source"
    : raw.pending || raw.unclear ? "inspect-source"
      : final.mismatches ? "review-edit"
        : final.pending || final.unclear ? "inspect-master" : "independent-review";
  return { version: 1, nextAction, groups, cuts, windows: results, authorization: "none",
    reviewerIdentity: "unverified", automaticApproval: false, paidCalls: 0 };
}
