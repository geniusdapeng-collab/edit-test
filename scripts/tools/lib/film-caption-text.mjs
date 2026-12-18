// Film receives the original Studio card. Its display field may also contain
// timing, casting and performance notes. Never rewrite a card to remove them.
const direction = /(?:旁白|画外音|画外声|配音|口播|独白|narrator|voice[ -]?over)\s*[：:（(，,]|[（(【][^（）()【】]*?(?:旁白|画外音|口播|英文配音|voice[ -]?over)|逐字(?:读出|发声|念出)|【台词】|\|LIP_SYNC:|\[\d+(?:\.\d+)?s-\d+(?:\.\d+)?s\]/iu;
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const controlPrefix = /^(?:仅画外旁白|同期对白)：「/u;

function mismatch() {
  // Neither script nor prompt contents belong in job error logs.
  throw new Error("FILM_CAPTION_SOURCE_MISMATCH");
}

function directionsOnly(value, row, english) {
  if (/[“「『"][^”」』"]*[\p{L}\p{N}][^”」』"]*[”」』"]/u.test(value)) return false;
  let rest = value;
  for (const tag of [row.speaker, row.trigger, row.emotion, row.manner, row.type]) {
    if (typeof tag === "string" && tag.trim()) rest = rest.replace(tag, "");
  }
  // Recognize only production notation. Extra words, additional quotes or
  // changed numeric claims must not be discarded as if they were directions.
  rest = rest.replace(/T\d{2}[:,]\d{2}(?:\.\d+)?/gu, "")
    .replace(/\d+(?:\.\d+)?(?:s|秒)?\s*[-~～–—至]\s*\d+(?:\.\d+)?(?:s|秒)/gu, "")
    .replace(/\d+(?:\.\d+)?秒/gu, "")
    .replace(/\b(?:english|narrator|narration|voice[ -]?over|off[ -]?screen|v\.?o)\b/giu, "");
  // English narration cards can include free-form Chinese production notes.
  // For Chinese dialogue, speech and directions use the same script.
  if (english) rest = rest.replace(/\p{Script=Han}/gu, "");
  else rest = rest.replace(/画外旁白|画外音|画外声|画外|旁白|配音|口播|独白|英文|英语|中文|普通话|台词|普通合成音色|非仿声|无口型|不对口型|不出镜|无人出镜|无人物对白|角色不开口|声源在画外|时机|逐字|念出|读出|发声|说出|说|秒|保持停顿|保留停顿|不添词|不补句|不跨镜重复/gu, "");
  return !/[\p{L}\p{N}]/u.test(rest);
}

function matchesDisplay(value, blocks) {
  if (Array.isArray(value)) {
    return value.length === blocks.length && value.every((row, i) => {
      const block = blocks[i];
      if (typeof row === "string") return row === block.line;
      return row?.text === block.line && (row.speaker == null || block.speaker == null || row.speaker === block.speaker);
    });
  }
  if (typeof value !== "string" || !value.trim()) return false;
  // The compact workbench emits exactly one quoted line. Do not strip arbitrary
  // phrases from the surrounding text or accept a second utterance as direction.
  const prefix = value.match(controlPrefix)?.[0];
  if (prefix) return blocks.length === 1 && value === prefix + blocks[0].line + "」";
  if (value.includes("|")) {
    return value === blocks.map(row => [
      row.speaker || "角色", row.type || row.manner || "独白", row.emotion || "平静", row.line, "LIP_SYNC:YES",
    ].join("|")).join(" || ");
  }
  const english = /旁白|画外音|配音|口播|逐字|英语|英文/u.test(value)
    && blocks.every(block => /[A-Za-z]/u.test(block.line) && !cjk.test(block.line));
  let rest = value;
  for (const block of blocks) {
    const offset = rest.indexOf(block.line);
    if (offset < 0 || !directionsOnly(rest.slice(0, offset), block, english)) return false;
    rest = rest.slice(offset + block.line.length);
  }
  return directionsOnly(rest, {}, english);
}

/** Extract speech only when the independent forms on this shot agree. */
export function filmCaptionText(shot, fallback) {
  const { dialogue, dialogueText, dialogueBlocks: blocks } = shot;
  if ((blocks === undefined || (Array.isArray(blocks) && !blocks.length))
    && (dialogueText === undefined || dialogueText === "")) {
    const text = typeof fallback === "function" ? fallback(shot) : fallback;
    if (typeof text !== "string" || direction.test(text) || controlPrefix.test(text)
      || (typeof dialogue === "string" && (direction.test(dialogue) || controlPrefix.test(dialogue)))) mismatch();
    return text;
  }
  if (!Array.isArray(blocks) || !blocks.length || shot.dialogueFree === true) mismatch();
  const lines = blocks.map(block => {
    if (typeof block?.line !== "string" || !block.line.trim() || /[\r\n【】|]/u.test(block.line)
      || direction.test(block.line) || controlPrefix.test(block.line) || (block.text != null && block.text !== block.line)) mismatch();
    return block.line;
  });
  if (dialogueText !== lines.join(";") || !matchesDisplay(dialogue, blocks)
    || (shot.fields?.dialogue !== undefined && !matchesDisplay(shot.fields.dialogue, blocks))) mismatch();
  return lines.join(" ");
}

// The processor strips punctuation from CJK captions. Preserve numeric
// separators and English contractions before measuring the visible lines.
function cleanCaption(text) {
  const mixed = cjk.test(text);
  return text.replace(/[，。、；：！？…—～·「」『』《》〈〉【】〔〕（）［］｛｝“”‘’.,!?;:"'()[\]{}<>~]/gu, (mark, index) => {
    const left = text[index - 1] ?? "", right = text[index + 1] ?? "";
    if (/[.:、，]/u.test(mark) && /\d/u.test(left) && /\d/u.test(right)) return mark;
    if (mark === "," && /\d/u.test(left) && /\d/u.test(right)) return mixed ? "" : mark;
    if (!mixed && /['’]/u.test(mark) && /\p{L}/u.test(left) && /\p{L}/u.test(right)) return mark;
    return /[A-Za-z0-9]/u.test(left) && /[A-Za-z0-9]/u.test(right) ? " " : "";
  }).replace(/\s+/gu, " ").trim();
}

/** Minimize line count, then balance line lengths without cutting words or
 * dropping overflow. The subtitle processor retains its own final checks. */
export function wrapFilmCaption(text, maxPerLine = 18) {
  if (!Number.isFinite(maxPerLine) || maxPerLine <= 0) throw new Error("FILM_CAPTION_WIDTH_INVALID");
  const clean = cleanCaption(text);
  const words = clean.match(/ ?(?:[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+)/gu) ?? [];
  const best = new Array(words.length + 1);
  best[words.length] = { count: 0, cost: 0 };
  for (let i = words.length - 1; i >= 0; i--) {
    let width = 0;
    for (let j = i; j < words.length; j++) {
      const word = j === i ? words[j].trimStart() : words[j];
      width += cjk.test(word) ? (word.startsWith(" ") ? 3 : 2) : word.length;
      if (j > i && width > maxPerLine * 2) break;
      const count = 1 + best[j + 1].count, cost = width ** 2 + best[j + 1].cost;
      if (!best[i] || count < best[i].count || (count === best[i].count && cost < best[i].cost)) {
        best[i] = { count, cost, next: j + 1 };
      }
    }
  }
  const result = [];
  for (let i = 0; i < words.length; i = best[i].next) {
    result.push(words.slice(i, best[i].next).join("").trim());
  }
  return result.join("\n");
}
