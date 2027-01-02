// Work on text: one-line fields, pieces of a long text, and finding a quote again in the text it comes from.

/** One line, without control characters or marks that change the reading direction. */
export const oneLine = (text) => String(text ?? "").replace(/[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu, " ").replace(/\s+/gu, " ").trim();

/** Cuts a text into pieces of at most `size` characters, at a paragraph, line or sentence end where there is one. */
export function windowsOf(text, size) {
  const pieces = [];
  for (let from = 0; text.slice(from).trim() !== ""; ) {
    let to = text.length;
    if (to - from > size) {
      const head = text.slice(from, from + size);
      const ends = [...head.matchAll(/\n\s*\n|\n|[.!?]\s|[。！？]/gu)].map((match) => ({ at: match.index + match[0].length, blank: /\n\s*\n/u.test(match[0]) }));
      const late = ends.filter((end) => end.at > size / 2);
      to = from + ((late.findLast((end) => end.blank) ?? late.at(-1))?.at ?? size);
      // Not between the two halves of one character.
      if (/[\ud800-\udbff]/u.test(text[to - 1])) to -= 1;
    }
    pieces.push({ from, text: text.slice(from, to) });
    from = to;
  }
  return pieces;
}

const LINK = /!?\[[^\]\n]*\]\([^)\n]*\)/gu;
// Markdown that a reader does not see: around the words of a link, strikethrough, a backslash before a mark.
const HIDDEN = /!?\[(?=[^\]\n]*\]\([^)\n]*\))|(?<=\[[^\]\n]*)\]\([^)\n]*\)|~~|\\(?=[!-/:-@[-`{-~])/gu;

/** The text without what a copy often changes: spaces, case, Markdown marks, the kind of quotation marks. `at` leads back. */
function plain(text) {
  let bare = "";
  const at = [];
  let lineStart = true;
  const hidden = new Set([...text.matchAll(HIDDEN)].flatMap(({ index, 0: mark }) => Array.from(mark, (_, unit) => index + unit)));
  let from = 0;
  for (const char of text) {
    const to = from + char.length;
    if (char === "\n") lineStart = true;
    if (!hidden.has(from) && !/[\s*_`]/u.test(char) && !(lineStart && /[>#]/u.test(char))) {
      lineStart = false;
      const kept = char.normalize("NFKD").toLowerCase().replace(/[‘’]/gu, "'").replace(/[“”„«»「」『』]/gu, '"').replace(/\s/gu, "");
      bare += kept;
      for (let unit = 0; unit < kept.length; unit++) at.push({ from, to });
    }
    from = to;
  }
  return { bare, at };
}

/** Finds quotes in one text: where a quote is and how the text itself writes it, or undefined. */
export function quotesIn(text) {
  const source = plain(text);
  return (quote) => {
    const { bare } = plain(quote);
    const found = bare === "" ? -1 : source.bare.indexOf(bare);
    if (found < 0) return undefined;
    let { from } = source.at[found];
    let { to } = source.at[found + bare.length - 1];
    // A link is shown whole, also when the quote starts or ends in it.
    for (const { index, 0: link } of text.matchAll(LINK)) {
      if (index < to && index + link.length > from) [from, to] = [Math.min(from, index), Math.max(to, index + link.length)];
    }
    // A > or # at the start of the quote can be part of the sentence: it stays when it is there in the text.
    const mark = /^\s*([>#]+)/u.exec(quote)?.[1];
    const before = text.slice(0, from).trimEnd();
    if (mark && before.endsWith(mark)) from = before.length - mark.length;
    return { from, quote: text.slice(from, to) };
  };
}

/** The text around a quote that starts at `from`. */
export function around(text, from, length, margin = 500) {
  const start = Math.max(0, from - margin);
  const end = from + length + margin;
  return `${start > 0 ? "…" : ""}${text.slice(start, end).toWellFormed()}${end < text.length ? "…" : ""}`;
}
