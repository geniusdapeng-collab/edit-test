import { isDeepStrictEqual } from "node:util";
import { currentRequirementMetadata } from "./requirement-contract-bridge.js";
import { narrativeShotControls } from "./narrative-shot-controls.js";
import { parseStrictSceneJsonObject } from "./scene-json-comma-recovery.js";

type Row = Record<string, unknown>;
const row = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
function check(ok: unknown, shotId: string): asserts ok {
  if (!ok) throw new Error("CONTROL_VOICEOVER_CONFLICT: " + shotId + " 无法核对本镜画外旁白、原句或来源");
}

/** Only the host's selected plan supplies the voice mode. An actor's presence
 * or a model-authored phrase about off-screen audio cannot opt a shot in. */
export function screenplayVoiceovers() {
  const metadata = currentRequirementMetadata();
  const plan = metadata && narrativeShotControls(metadata);
  if (!plan?.some(s => s.speech === "voiceover")) return;
  const contract = metadata?._workloomRequirementContract;
  const selection = row(contract) && row(contract.cast) ? contract.cast.characters : undefined;
  // An explicit empty list is authoritative, not a reason to look elsewhere.
  const cast = metadata?.characters === undefined ? selection : metadata.characters;
  const actor = Array.isArray(cast) && cast.length === 1 && row(cast[0]) ? cast[0] : undefined;
  return { plan, actor };
}
type Binding = NonNullable<ReturnType<typeof screenplayVoiceovers>>;

export function voiceoverPrompt(binding: Binding) {
  const lines = binding.plan.filter(shot => shot.speech === "voiceover").map(({ shotId, line }) => ({ shotId, line }));
  return "\n\n## 已审画外旁白\n按下表 shotId 对应 scene_id。每镜的 line 只念一次，逐字保留原标点，不增删、不拆句。"
    + "该镜 dialogue.has_dialogue=true，lines 和 blocks 各一项。lines[0].text 和 blocks[0].line 均逐字复制本镜 line。"
    + '两项均填写 speaker="旁白"、type="narration"，使用相同的 emotion。blocks[0].trigger 填本镜画面动作。'
    + "人物不开口、不对口型。空镜保持无人，不把旁白写入 characters，不使用人物姓名或编号充当旁白标签。"
    + "使用普通合成音色，不模仿本人。不要在其他字段另写台词。下表只用于核对，禁止复制成额外输出字段。\n"
    + JSON.stringify(lines);
}

function scenesOf(blueprint: unknown, count: number): Row[] {
  const scenes = row(blueprint) && row(blueprint.structure) && blueprint.structure.scenes;
  check(Array.isArray(scenes) && scenes.length === count && scenes.every(row), "structure.scenes");
  return scenes;
}

function single(value: unknown, line: string, id: string): Row | undefined {
  if (value === undefined || Array.isArray(value) && !value.length) return;
  check(Array.isArray(value) && value.length === 1 && row(value[0]), id);
  const item = value[0];
  check((item.text === line || item.line === line) && (item.text === undefined || item.text === line)
    && (item.line === undefined || item.line === line), id);
  return item;
}

/** The vendor overwrites a narrator in lines with its first cast member,
 * but may leave blocks unchanged. Verify both original representations
 * before that loss, then project only the role onto the linked screenplay. */
export function parseVoiceoverScript(binding: Binding, raw: string, parse: () => unknown) {
  const { plan, actor } = binding;
  const original = scenesOf(parseStrictSceneJsonObject(raw), plan.length);
  const selected = plan.flatMap((control, index) => {
    if (control.speech !== "voiceover") return [];
    const { shotId: id, line } = control;
    const scene = original[index]!, dialogue = scene.dialogue;
    check(line && !line.includes("|") && scene.scene_id === id && row(dialogue)
      && dialogue.has_dialogue !== false && dialogue.hasDialogue !== false
      && [dialogue.line, dialogue.text].every(text => text === undefined || text === line), id);
    for (const key of ["lines", "blocks", "narration", "voice_over", "voiceover", "voiceOver",
      "monologue", "dialogueText", "dialogueBlocks", "spoken_dialogue"]) {
      const value = scene[key];
      check(value == null || value === "" || Array.isArray(value) && !value.length, id);
    }
    const utterance = single(dialogue.lines, line, id), block = single(dialogue.blocks, line, id);
    check(utterance || block, id);
    for (const item of [utterance, block]) {
      if (!item) continue;
      const speaker = item.speaker;
      check(typeof speaker === "string" && speaker.trim() &&
        (/^(?:旁白|画外音|画外旁白|narrator|narration|voice[ -]?over)$/iu.test(speaker)
          || speaker === actor?.id || speaker === actor?.name), id);
    }
    const emotion = block?.emotion || utterance?.emotion || "平静";
    check(typeof emotion === "string" && emotion.trim() && !/[|\r\n]/u.test(emotion), id);
    return [{ index, id, line, emotion, action: control.action, block }];
  });
  // The original parser performs the scene/cut and portrait checks.
  const result = parse();
  const scenes = scenesOf(result, plan.length);
  for (const { index, id, line, emotion, action, block } of selected) {
    const scene = scenes[index]!, dialogue = scene.dialogue;
    check(scene.scene_id === id && row(dialogue) && dialogue.has_dialogue === true, id);
    const spoken = single(dialogue.lines, line, id), segment = single(dialogue.blocks, line, id);
    check(spoken && segment, id);
    const role = { speaker: "旁白", type: "narration", emotion };
    dialogue.lines = [{ ...spoken, ...role, text: line }];
    // Native lines-only conversion inserts "looks at camera", including on
    // an empty landscape. Use the corresponding approved action in that case.
    dialogue.blocks = [{ ...segment, ...role, line, trigger: block?.trigger || action, manner: "画外旁白，不对口型" }];
  }
  return result;
}

/** _extractScenes always emits YES. Check the complete adapted source and
 * native wire string before changing the tag, including on a repeated pass. */
export function extractedVoiceovers(binding: Binding, shots: Row[]) {
  const verified = new Map<string, { spoken: Row; wire: string }>();
  check(shots.length === binding.plan.length, "shots");
  for (const [index, control] of binding.plan.entries()) {
    if (control.speech !== "voiceover") continue;
    const { shotId: id, line } = control, shot = shots[index]!;
    const source = row(shot._blueprint) && shot._blueprint.scenes;
    const scene = Array.isArray(source) && source[index];
    check(line && shot.shotId === id && shot.duration === control.duration && shot.dialogueText === line
      && row(scene) && scene.scene_id === id && row(scene.dialogue) && scene.dialogue.has_dialogue === true
      && isDeepStrictEqual(scene.dialogue.blocks, shot.dialogueBlocks), id);
    const dialogue = scene.dialogue;
    const spoken = single(dialogue.lines, line, id), block = single(dialogue.blocks, line, id);
    check(spoken && block && spoken.speaker === "旁白" && spoken.type === "narration" && spoken.text === line
      && block.speaker === "旁白" && block.type === "narration" && block.line === line
      && typeof block.emotion === "string" && block.emotion === spoken.emotion && !/[|\r\n]/u.test(block.emotion), id);
    const prefix = "旁白|narration|" + block.emotion + "|" + line + "|LIP_SYNC:";
    check(shot.dialogue === prefix + "YES" || shot.dialogue === prefix + "NO", id);
    verified.set(id, { spoken: dialogue, wire: prefix + "NO" });
  }
  return verified;
}
