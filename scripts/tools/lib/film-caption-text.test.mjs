import assert from "node:assert/strict";
import test from "node:test";
import { filmCaptionText, wrapFilmCaption } from "./film-caption-text.mjs";

const line = "Watch the snow settle on the mountain trails.";
function shot(dialogue, text = line) {
  return {
    dialogue, dialogueText: text, fields: { dialogue },
    dialogueBlocks: [{ speaker: "旁白", type: "narration", line: text, emotion: "warmly", timing: "0.4–2.6s" }],
  };
}
const never = () => assert.fail("Structured cards must not consult the display fallback");

test("controlled speech keeps only the exact line and rejects additional claims", () => {
  for (const text of ["第二片叶子出来了。", "Just one line."]) {
    for (const prefix of ["同期对白：「", "仅画外旁白：「"]) {
      const card = shot([{ text }], text);
      const display = prefix + text + "」";
      card.fields.dialogue = display;
      assert.equal(filmCaptionText(card, never), text);
      for (const extra of [display + "另有一句。", display + " 2", prefix + "不同原文」", display + display]) {
        assert.throws(() => filmCaptionText({ ...card, fields: { dialogue: extra } }, never), /SOURCE_MISMATCH/u);
      }
      assert.throws(() => filmCaptionText({ dialogue: display }, display), /SOURCE_MISMATCH/u);
    }
  }
});

test("narration retains only the matching original speech, leaving the card unchanged", () => {
  for (const dialogue of [
    "画外旁白（普通合成英语音色，0.4–2.6秒逐字发声）," + line + " 角色不开口，2.6秒后至镜尾留白。",
    "普通英语旁白逐字发声“" + line + "”,停顿留白。",
    "片外旁白逐字读出「" + line + "」,无人物对白。",
    "画外旁白逐字发声 ," + line + ",,不补句。",
    "说话人,画外英语旁白（非真人仿声）,声源,画外前方声场,时机,0.8–2.8秒,原句," + line + " 无人物口型。",
    "逐字读出「" + line + "」。留白。",
    "旁白|narration|warmly|" + line + "|LIP_SYNC:YES",
    [{ speaker: "旁白", text: line }],
    line,
  ]) {
    const card = shot(dialogue), before = structuredClone(card);
    assert.equal(filmCaptionText(card, never), line);
    assert.deepEqual(card, before);
  }
});

test("ordered native dialogue blocks and the semicolon transcript must match", () => {
  const blocks = [
    { speaker: "甲", line: "Still here?", type: "dialogue", emotion: "softly" },
    { speaker: "乙", line: "Of course.", type: "dialogue", emotion: "warmly" },
  ];
  const card = { dialogueBlocks: blocks, dialogueText: "Still here?;Of course.",
    dialogue: "甲|dialogue|softly|Still here?|LIP_SYNC:YES || 乙|dialogue|warmly|Of course.|LIP_SYNC:YES" };
  assert.equal(filmCaptionText(card, never), "Still here? Of course.");
  assert.throws(() => filmCaptionText({ ...card, dialogueBlocks: [...blocks].reverse() }, never), /SOURCE_MISMATCH/u);
  assert.throws(() => filmCaptionText({ ...card, dialogue: card.dialogue.replace("乙", "甲") }, never), /SOURCE_MISMATCH/u);
  assert.throws(() => filmCaptionText({ ...card, dialogue: ["Of course.", "Still here?"] }, never), /SOURCE_MISMATCH/u);
});

test("ordinary text, legacy arrays and silent shots preserve the existing fallback", () => {
  const legacy = { dialogue: [{ speaker: "甲", text: "The word is (hello)." }] };
  assert.equal(filmCaptionText(legacy, row => row.dialogue[0].text), "The word is (hello).");
  assert.equal(filmCaptionText({ dialogue: "普通中文" }, "普通中文"), "普通中文");
  assert.equal(filmCaptionText({ dialogue: "无对白", dialogueBlocks: [], dialogueText: "" }, ""), "");
  assert.equal(filmCaptionText({ dialogueFree: true }, ""), "");
  assert.throws(() => filmCaptionText({ dialogue: "逐字读出「Hello.」" }, "Hello."), /SOURCE_MISMATCH/u);
});

test("incomplete, extra, conflicting and inaccessible speech fails without logging private text", () => {
  const valid = shot("（英语旁白）“" + line + "”");
  for (const patch of [
    { dialogue: "A different line." }, { dialogueText: "A different line." }, { fields: { dialogue: "Other." } },
    { dialogue: valid.dialogue + " More." }, { dialogue: valid.dialogue + " 42" }, { dialogue: valid.dialogue + line },
    { dialogue: valid.dialogue + " 另说“再见”" }, { dialogue: undefined }, { dialogueText: undefined },
    { dialogueBlocks: [] }, { dialogueBlocks: null }, { dialogueBlocks: [{}] },
    { dialogueBlocks: [{ line, text: "Other." }] }, { dialogueBlocks: [{ line: line.toLowerCase() }] },
    { dialogue: [{ text: line, speaker: "他人" }] }, { dialogueFree: true },
    { dialogueText: undefined, dialogueBlocks: undefined },
  ]) {
    assert.throws(() => filmCaptionText({ ...valid, ...patch }, valid.dialogue),
      { message: "FILM_CAPTION_SOURCE_MISMATCH" });
  }
});

test("known Chinese production notes are not part of the line, unknown additions stop processing", () => {
  const text = "山谷亮了。";
  const display = "画外旁白（普通合成音色，非仿声，无人出镜）：0.4–2.6秒逐字念出 “" + text
    + "”；保持停顿，不添词、不补句、不跨镜重复。";
  assert.equal(filmCaptionText(shot(display, text), never), text);
  assert.throws(() => filmCaptionText(shot(display + "另一句话。", text), never), /SOURCE_MISMATCH/u);
});

test("English word wrapping is balanced, complete and deterministic even without punctuation", () => {
  assert.equal(wrapFilmCaption(line), "Watch the snow settle\non the mountain trails");
  const long = "Snow gathers on the mountain trail as the morning light moves slowly across the valley floor";
  const rows = wrapFilmCaption(long).split("\n");
  assert.ok(rows.length >= 3);
  assert.ok(rows.every(row => row.length <= 36 && row.trim() === row));
  assert.equal(rows.join(" "), long);
  assert.equal(wrapFilmCaption("one two three four", 5), "one two\nthree four");
  assert.equal(wrapFilmCaption("Uninterrupted", 3), "Uninterrupted");
});

test("preserve numeric separators, apostrophes and words separated only by punctuation", () => {
  assert.equal(wrapFilmCaption("It's 3.5 hours, isn't it?"), "It's 3.5 hours isn't it");
  assert.equal(wrapFilmCaption("That’s 9:16, on 2026-11-17."), "That’s 9:16 on 2026-11-17");
  assert.equal(wrapFilmCaption("That's 1,000.50 today."), "That's 1,000.50 today");
  assert.equal(wrapFilmCaption("One,two!Three."), "One two Three");
  assert.equal(wrapFilmCaption("比例是 9:16，重量是3.5公斤。"), "比例是 9:16重量是3.5公斤");
  assert.equal(wrapFilmCaption("Meet at 9:30.\nBring a coat."), "Meet at 9:30 Bring a coat");
});

test("long Chinese and mixed scripts never truncate after two lines", () => {
  const text = "山间的清风吹过清晨的山林，露珠从树叶边缘慢慢滑落。雪地上的脚印一直向山下延伸。";
  const rows = wrapFilmCaption(text, 8).split("\n");
  assert.ok(rows.length > 2 && rows.every(row => row.length <= 8));
  assert.equal(rows.join(""), text.replace(/[，。]/gu, ""));
  assert.equal(wrapFilmCaption("中文English混排", 4), "中文\nEnglish\n混排");
  assert.equal(wrapFilmCaption("  "), "");
  assert.throws(() => wrapFilmCaption(line, 0), /WIDTH_INVALID/u);
});
