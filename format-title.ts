const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const WIDE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\p{Script=Yi}\p{Emoji_Presentation}⺀-〾㈀-㏿︰-﹯！-｠￠-￦]/u;
const LABEL = /^(?:title|thread title|commit message|commit|message|subject|transcript)\s*:\s*/iu;
const WRAPPERS: [string, string][] = [['"', '"'], ["'", "'"], ["“", "”"], ["‘", "’"], ["«", "»"], ["「", "」"]];
const count = (text: string, mark: string) => text.split(mark).length - 1;

/** Removes labels, heading or list markers and quotes that wrap the whole title. */
function unwrap(text: string): string {
  for (;;) {
    let next = text.replace(LABEL, "").replace(/^(?:#{1,6}|[-•>])\s+/u, "");
    const pair = WRAPPERS.find(([open, close]) => next.length >= 2 && next.startsWith(open) && next.endsWith(close));
    // `"a" and "b"` is not one wrapped title: unwrap only a single pair.
    if (pair && count(next.slice(1, -1), pair[0]) === 0 && count(next.slice(1, -1), pair[1]) === 0) next = next.slice(1, -1);
    next = next.trim();
    if (next === text) return text;
    text = next;
  }
}

/** Removes stray punctuation at both ends; keeps `#12`, `@name`, `(note)`, `C#`, `C++` and a closed quote. */
function trimEdges(text: string): string {
  text = text.replace(/^(?:(?![#@(]|\.[\p{L}\p{N}])[^\p{L}\p{N}])+/u, "");
  for (;;) {
    const last = text.at(-1);
    if (last === undefined || /[\p{L}\p{M}\p{N}#+%]/u.test(last)) return text;
    if (last === ")" && count(text, "(") >= count(text, ")")) return text;
    if (last === '"' && count(text, '"') % 2 === 0) return text;
    if (last === "”" && count(text, "“") >= count(text, "”")) return text;
    text = text.slice(0, -1).trimEnd();
  }
}

// Keep the stored value identical to what BB applies: no labels, wrappers or
// markup for its line cleaner to strip, and at most 48 display columns.
// Ordinary punctuation inside the title stays, so a title that is already
// clean comes back unchanged.
export function formatTitle(text: string): string {
  const cleaned = unwrap(text
    .replace(/<\/?[a-z][^<>]*>/giu, " ")
    .replace(/\p{Extended_Pictographic}(?:\u200D\p{Extended_Pictographic}|[\u{FE0F}\u{1F3FB}-\u{1F3FF}])*/gu, " ")
    // Zero-width joiners stay: Persian and Indic scripts need them.
    .replace(/(?:(?![\u200C\u200D])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|[\u{FE0F}*`])+/gu, " ")
    .replace(/\s+/gu, " ").trim());
  let columns = 0;
  let end = 0;
  for (const { segment, index } of segmenter.segment(cleaned)) {
    columns += WIDE.test(segment) ? 2 : 1;
    if (columns > 48 || index + segment.length > 48) break;
    end = index + segment.length;
  }
  const bounded = cleaned.slice(0, end);
  return trimEdges(end === cleaned.length ? bounded : bounded.replace(/\s+\S*$/u, ""));
}
