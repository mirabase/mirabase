/** The installer's block in a dsh patch file (`cordis.patch.yml`), edited as text between two marker comments. */
import type { Token } from "./jsonc.js";

/** The comment lines around the block the installer owns in a dsh patch file. */
export function cordisMarkers(name: string): { begin: string; end: string } {
  return { begin: `# >>> ${name}: Mirabase MCP server (written by the Mirabase installer, which replaces this block)`, end: `# <<< ${name}` };
}

/** The lines of the block, markers included: undefined when its end is missing, `start` below 0 when there is none. */
function blockOf(lines: readonly string[], name: string): { start: number; stop: number } | undefined {
  const { begin, end } = cordisMarkers(name);
  const start = lines.findIndex((line) => line.trimEnd() === begin);
  const stop = start < 0 ? -1 : lines.findIndex((line, index) => index > start && line.trimEnd() === end);
  return start >= 0 && stop < 0 ? undefined : { start, stop };
}

/**
 * A dsh patch file (`cordis.patch.yml`: a YAML list of patches) with the installer's block set to `insert`, or
 * undefined when it cannot be done safely as text. Edited as text, like `config.toml`: the block between the two
 * marker comments is replaced where it stands, or added at the end; the rest of the file, comments included, is kept.
 * Left alone: a file that is not a block list starting at the first column, a block whose end marker is missing, and
 * an entry with this id outside the block (one added by hand: a second would be a duplicate).
 */
export function editCordisPatch(text: string | undefined, name: string, insert: string): string | undefined {
  const { begin, end } = cordisMarkers(name);
  const block = `${begin}\n${insert.replace(/\n$/u, "")}\n${end}`;
  const lines = (text ?? "").split("\n");
  const own = blockOf(lines, name);
  if (own === undefined) return undefined;
  const { start, stop } = own;
  const outside = start < 0 ? lines : [...lines.slice(0, start), ...lines.slice(stop + 1)];
  // The id is read with a fixed pattern and compared as a string, so no character of the name acts as a pattern.
  if (outside.some((line) => /^\s*(?:-\s+)?id:\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$/u.exec(line)?.[1] === name)) return undefined;
  const content = outside.filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#"));
  if (content.length > 0 && !/^-(\s|$)/u.test(content[0] as string)) return undefined;
  if (start >= 0) {
    const out = [...lines.slice(0, start), block, ...lines.slice(stop + 1)].join("\n");
    return out.endsWith("\n") ? out : `${out}\n`;
  }
  let body = text ?? "";
  while (body.endsWith("\n")) body = body.slice(0, -1);
  return body.trim() === "" ? `${block}\n` : `${body}\n\n${block}\n`;
}

/** The block's text, "" when there is none, undefined when it cannot be read. */
export function readCordis(text: string, name: string): string | undefined {
  const lines = text.split("\n");
  const own = blockOf(lines, name);
  return own === undefined ? undefined : own.start < 0 ? "" : lines.slice(own.start, own.stop + 1).join("\n");
}

/** The file with the block as `before` has it, or without it when `before` has none. */
export function restoreCordis(text: string, name: string, before: string | undefined): string | undefined {
  const lines = text.split("\n");
  const own = blockOf(lines, name);
  const old = before === undefined ? "" : readCordis(before, name);
  if (own === undefined || old === undefined) return undefined;
  if (own.start < 0) return old === "" ? text : `${text.replace(/\n+$/u, "")}\n\n${old}\n`;
  // The blank line before the block came with it.
  const blank = old === "" && own.start > 0 && lines[own.start - 1]?.trim() === "" && (lines[own.stop + 1] ?? "").trim() === "";
  return [...lines.slice(0, own.start - (blank ? 1 : 0)), ...(old === "" ? [] : [old]), ...lines.slice(own.stop + 1)].join("\n");
}

/** Whether the line opens or closes a string with this quotation mark. */
const odd = (line: string, mark: string) => (mark === '"' ? line.replace(/\\./gu, "") : line).split(mark).length % 2 === 0;

/**
 * The names and values of a patch file, read line by line. A value that goes on over the next lines, and one in a form
 * the installer does not write, has no text here.
 */
export function cordisTokens(text: string): Token[] {
  const out: Token[] = [];
  const above: { column: number; name: string }[] = [];
  // While a value goes on: how far its lines are indented at least, or the quotation mark it ends with.
  let deeper: number | undefined;
  let until: string | undefined;
  let at = 0;
  for (const line of text.split("\n")) {
    const start = at;
    at += line.length + 1;
    const indent = /^ */u.exec(line)?.[0].length ?? 0;
    const unread = (from: number, path: readonly string[] = []) => out.push({ kind: "value", start: start + from, end: start + line.length, text: undefined, quote: "", path });
    if (line.trim() === "") continue;
    if (until !== undefined) {
      unread(indent);
      if (odd(line, until)) until = undefined;
      continue;
    }
    if (deeper !== undefined && indent >= deeper) {
      unread(indent);
      continue;
    }
    deeper = undefined;
    if (line.trimStart().startsWith("#")) continue;
    const [, lead = "", name, colon = ""] = /^((?: |- )*)(?:([\w-]+)([ \t]*:(?=\s|$)))?/u.exec(line) ?? [];
    const column = lead.length;
    while (above.length > 0 && (above.at(-1)?.column ?? 0) >= column) above.pop();
    if (name !== undefined) {
      out.push({ kind: "name", start: start + column, end: start + column + name.length, text: name, quote: "", path: [] });
      above.push({ column, name });
    }
    const path = above.map((item) => item.name);
    const further = name === undefined ? Math.max(column - 1, 0) : column + 1;
    const from = column + (name?.length ?? 0) + colon.length;
    const rest = line.slice(from);
    const own = /^\s*/u.exec(rest)?.[0].length ?? 0;
    const first = from + own;
    const value = rest.slice(own);
    if (value === "" || value.startsWith("#")) continue;
    const written = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|!!js '(?:[^']|'')*'|[^\s"'!&*|>{}[\]%@`#,?][^\s#"'{}[\]]*(?:\s+[^\s#"'{}[\]]+)*)(?=\s*(?:\s#.*)?$)/u.exec(value)?.[0];
    if (written === undefined) {
      unread(first, path);
      const mark = /^(?:[!&]\S*\s+)*(["'])/u.exec(value)?.[1];
      if (mark !== undefined && odd(value, mark)) until = mark;
      else deeper = further;
      continue;
    }
    const quote = /^["']/u.exec(written)?.[0] ?? "";
    let said: string | undefined = quote === "" ? written : written.slice(1, -1);
    // The installer writes no escapes, so a string with one is not read.
    if (quote !== "" && /[\\']/u.test(said)) said = undefined;
    out.push({ kind: "value", start: start + first, end: start + first + written.length, text: said, quote, path });
    // Text on the lines below, further in, goes on with this value.
    deeper = further;
  }
  return out;
}
