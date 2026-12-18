import { narrativeShotControls } from "./narrative-shot-controls.js";

type Row = Record<string, unknown>;
type LockedUtterance = Readonly<{ line: string; cast: boolean }>;
const row = (v: unknown): v is Row => v !== null && typeof v === "object" && !Array.isArray(v);

/** Narrowed to explicitly directed narration. Match the linked screenplay,
 * the native wire representation and the resolved creative field before
 * removing the line from the model's authoring scope. */
export function fusionVoiceovers(metadata: unknown, shots: Row[], guidance: ReadonlyMap<string, Row>) {
  const plan = row(metadata) ? narrativeShotControls(metadata) : undefined;
  if (!plan?.some(s => s.speech === "voiceover")) return;
  if (plan.length !== shots.length || guidance.size !== shots.length) throw new Error("FUSION_VOICEOVER_COUNT");
  const verified = new Map<string, LockedUtterance>();
  for (const [index, control] of plan.entries()) {
    if (control.speech !== "voiceover") continue;
    const { shotId, line, cast } = control;
    const shot = shots[index]!;
    const blocks = shot.dialogueBlocks;
    const block = Array.isArray(blocks) && blocks.length === 1 ? blocks[0] : null;
    const fields = guidance.get(shotId)?.fields;
    if (!line || verified.has(shotId) || shot.shotId !== shotId || shot.duration !== control.duration
      || !row(block) || block.speaker !== "旁白" || block.type !== "narration"
      || block.line !== line || (block.text !== undefined && block.text !== line)
      || shot.dialogueText !== line || shot.dialogue !== "旁白|narration|" + (block.emotion || "平静") + "|" + line + "|LIP_SYNC:NO"
      || !row(fields) || fields.dialogue !== "仅画外旁白：「" + line + "」"
      || !Array.isArray(shot.characters) || shot.characters.length !== Number(cast)
      || (!cast && (shot.portraitBindings || shot.characterRef !== "NONE" || fields.portraits !== "NONE"))) {
      throw new Error("FUSION_VOICEOVER_SOURCE:" + shotId);
    }
    verified.set(shotId, { line, cast });
  }
  return verified;
}

export type FusionVoiceovers = ReadonlyMap<string, LockedUtterance>;

/** Neither native consistency checks nor timing adjustments may write a new utterance. */
export function checkFusedVoiceovers(locked: FusionVoiceovers | undefined, shots: Row[]) {
  if (!locked) return;
  const pending = new Set(locked.keys());
  for (const shot of shots) {
    const id = String(shot.shotId);
    const entry = locked.get(id);
    if (!entry) continue;
    const blocks = shot.dialogueBlocks;
    if (!pending.delete(id) || shot.dialogue !== entry.line || shot.dialogueText !== entry.line
      || !row(shot.fields) || shot.fields.dialogue !== entry.line
      || !Array.isArray(blocks) || blocks.length !== 1 || !row(blocks[0]) || blocks[0].line !== entry.line
      || blocks[0].speaker !== "旁白" || blocks[0].type !== "narration") {
      throw new Error("FUSION_VOICEOVER_DRIFT:" + id);
    }
  }
  if (pending.size) throw new Error("FUSION_VOICEOVER_COUNT");
}
