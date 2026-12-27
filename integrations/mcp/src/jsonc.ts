/**
 * Edits one member of a JSON file as text, so that the rest of the file keeps every byte: comments, trailing commas,
 * indentation, line endings and the order of the keys. Reads JSON with `//` and block comments and trailing commas,
 * as VS Code and OpenCode write it, and adds a comment or a trailing comma only where the file already has that style.
 */

type JsonNode =
  | { readonly type: "object" | "array"; readonly start: number; readonly end: number; readonly members: readonly Member[] }
  | { readonly type: "scalar"; readonly start: number; readonly end: number; readonly value: unknown };

interface Member {
  /** In a list, the item's position. */
  readonly key: string;
  readonly start: number;
  readonly value: JsonNode;
  /** Where the comma after the value is, or -1. */
  readonly comma: number;
}

// The patterns for strings match in one way only: with a closing quote missing, one with choices would try them all.
class Reader {
  at: number;
  constructor(readonly text: string) {
    this.at = text.startsWith("\ufeff") ? 1 : 0;
  }

  space(): void {
    for (;;) {
      const character = this.text[this.at];
      if (character === " " || character === "\t" || character === "\n" || character === "\r") this.at += 1;
      else if (this.text.startsWith("//", this.at)) {
        const end = this.text.indexOf("\n", this.at);
        this.at = end < 0 ? this.text.length : end;
      } else if (this.text.startsWith("/*", this.at)) {
        const end = this.text.indexOf("*/", this.at + 2);
        if (end < 0) throw new SyntaxError("unclosed comment");
        this.at = end + 2;
      } else return;
    }
  }

  private token(pattern: RegExp): unknown {
    pattern.lastIndex = this.at;
    const match = pattern.exec(this.text);
    if (match === null) throw new SyntaxError(`unexpected text at ${String(this.at)}`);
    this.at += match[0].length;
    return JSON.parse(match[0]);
  }

  node(): JsonNode {
    this.space();
    const start = this.at;
    const open = this.text[start];
    if (open === "{") {
      const members: Member[] = [];
      this.items("}", () => {
        const from = this.at;
        const key = this.token(/"[^"\\\n\r]*(?:\\.[^"\\\n\r]*)*"/uy) as string;
        this.space();
        if (this.text[this.at] !== ":") throw new SyntaxError("expected :");
        this.at += 1;
        const value = this.node();
        return (comma) => members.push({ key, start: from, value, comma });
      });
      return { type: "object", start, end: this.at, members };
    }
    if (open === "[") {
      const members: Member[] = [];
      this.items("]", () => {
        const from = this.at;
        const value = this.node();
        return (comma) => members.push({ key: String(members.length), start: from, value, comma });
      });
      return { type: "array", start, end: this.at, members };
    }
    const value = this.token(/"[^"\\\n\r]*(?:\\.[^"\\\n\r]*)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/uy);
    return { type: "scalar", start, end: this.at, value };
  }

  private items(close: string, item: () => (comma: number) => void): void {
    this.at += 1;
    this.space();
    while (this.text[this.at] !== close) {
      const done = item();
      this.space();
      const comma = this.text[this.at] === "," ? this.at : -1;
      done(comma);
      if (comma >= 0) {
        this.at += 1;
        this.space();
      } else if (this.text[this.at] !== close) throw new SyntaxError(`expected , or ${close}`);
    }
    this.at += 1;
  }
}

function valueOf(node: JsonNode): unknown {
  if (node.type === "scalar") return node.value;
  if (node.type === "array") return node.members.map((member) => valueOf(member.value));
  // Built without setters, so a key named __proto__ is a key like any other.
  return Object.fromEntries(node.members.map((member) => [member.key, valueOf(member.value)]));
}

/** The file's root, or undefined when it is not JSON. A file with nothing in it is an empty object. */
function parse(text: string): JsonNode | undefined {
  try {
    const reader = new Reader(text);
    const root = reader.node();
    reader.space();
    return reader.at === text.length ? root : undefined;
  } catch {
    return undefined;
  }
}

function isBlank(text: string): boolean {
  return text.replace(/^\ufeff/u, "").trim() === "";
}

/** The value of the whole file, or undefined when it cannot be read. */
export function readJson(text: string): unknown {
  if (isBlank(text)) return {};
  try {
    return JSON.parse(text);
  } catch {
    const root = parse(text);
    return root === undefined ? undefined : valueOf(root);
  }
}

/** The same value, whatever the order of the keys. */
export function sameJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** A name or a value of a configuration file, and where it stands there. */
export interface Token {
  readonly kind: "name" | "value";
  readonly start: number;
  readonly end: number;
  /** What it says; undefined when that was not read. */
  readonly text: string | undefined;
  /** The quotation marks around it, if any. */
  readonly quote: string;
  /** The names that lead to a value, its own last. */
  readonly path: readonly string[];
  /** For an item of a list, the one before it, or "". */
  readonly previous?: string | undefined;
}

/** The names and values of a JSON file, in their order. None when it cannot be read. */
export function jsonTokens(text: string): Token[] {
  const root = parse(text);
  const out: Token[] = [];
  const visit = (node: JsonNode, path: readonly string[], previous?: string): void => {
    const { start } = node;
    if (node.type === "scalar") {
      const string = typeof node.value === "string";
      out.push({ kind: "value", start, end: node.end, text: string ? (node.value as string) : text.slice(start, node.end), quote: string ? '"' : "", path, previous });
      return;
    }
    let before = "";
    for (const { key, start: from, value } of node.members) {
      if (node.type === "object") {
        const written = /^"[^"\\]*(?:\\.[^"\\]*)*"/u.exec(text.slice(from, value.start))?.[0] ?? "";
        out.push({ kind: "name", start: from, end: from + written.length, text: key, quote: '"', path });
        visit(value, [...path, key]);
      } else {
        visit(value, path, before);
        before = value.type === "scalar" ? String(value.value) : "";
      }
    }
  };
  if (root !== undefined) visit(root, []);
  return out;
}

interface Splice {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

function splice(text: string, splices: readonly Splice[]): string {
  let out = text;
  for (const { start, end, text: insert } of [...splices].sort((a, b) => b.start - a.start || b.end - a.end)) out = out.slice(0, start) + insert + out.slice(end);
  return out;
}

const eolOf = (text: string) => (text.includes("\r\n") ? "\r\n" : "\n");

/** The white space at the start of the line that `at` is on, when nothing else comes before `at` there. */
function indentAt(text: string, at: number): string | undefined {
  const line = text.slice(text.lastIndexOf("\n", at - 1) + 1, at);
  return /^[ \t]*$/u.test(line) ? line : undefined;
}

function lineIndent(text: string, at: number): string {
  return /^[ \t]*/u.exec(text.slice(text.lastIndexOf("\n", at - 1) + 1, at))?.[0] ?? "";
}

/** One level of indentation, as the file's first indented member has it. */
function unitOf(text: string, root: JsonNode): string {
  const first = root.type === "scalar" ? undefined : root.members[0];
  const indent = first === undefined ? undefined : indentAt(text, first.start);
  return indent === undefined || indent === "" ? "  " : indent;
}

interface Style {
  readonly text: string;
  readonly unit: string;
  readonly eol: string;
}

function written(value: unknown, indent: string, { unit, eol }: Style): string {
  return JSON.stringify(value, null, unit).replaceAll("\n", `${eol}${indent}`);
}

function setIn(node: JsonNode, path: readonly string[], value: unknown, style: Style): Splice[] | undefined {
  if (path.length === 0) return replace(node, value, style);
  if (node.type !== "object") return undefined;
  const [key, ...rest] = path as [string, ...string[]];
  // Of two members with one name, readers take the last.
  const member = node.members.findLast((item) => item.key === key);
  if (member !== undefined) return setIn(member.value, rest, value, style);
  return insert(node, key, rest.reduceRight<unknown>((inner, name) => ({ [name]: inner }), value), style);
}

/** A new last member of an object, or, without `key`, a new last item of a list. */
function insert(node: Exclude<JsonNode, { type: "scalar" }>, key: string | undefined, added: unknown, { text, unit, eol }: Style): Splice[] {
  const style = { text, unit, eol };
  const name = (colon: string) => (key === undefined ? "" : `${JSON.stringify(key)}${colon}`);
  const last = node.members.at(-1);
  if (last === undefined) {
    const inner = text.slice(node.start + 1, node.end - 1);
    const outer = lineIndent(text, node.start);
    const own = `${eol}${outer}${unit}${name(": ")}${written(added, outer + unit, style)}${eol}${outer}`;
    // Comments in an otherwise empty object stay above the new member.
    const kept = inner.trimEnd().length;
    return [{ start: node.start + 1 + kept, end: node.end - 1, text: own }];
  }
  const indent = indentAt(text, last.start);
  if (indent === undefined) {
    // Everything on one line: the new member goes there too.
    const before = node.members.at(-2);
    const gap = before === undefined ? /^\s*/u.exec(text.slice(node.start + 1))?.[0] ?? "" : text.slice(before.comma + 1, last.start);
    const plain = /^ *$/u.test(gap) ? gap : " ";
    const colon = /^"[^"\\]*(?:\\.[^"\\]*)*"\s*:\s/u.test(text.slice(last.start)) ? ": " : ":";
    const own = `${plain}${name(colon)}${JSON.stringify(added)}`;
    if (last.comma >= 0) return [{ start: last.comma + 1, end: last.comma + 1, text: `${own},` }];
    return [{ start: last.value.end, end: last.value.end, text: `,${own}` }];
  }
  const after = last.comma >= 0 ? last.comma + 1 : last.value.end;
  // A comment on the last member's line belongs to it: the new member goes below.
  const comment = /^[ \t]*(?:\/\/[^\r\n]*|\/\*(?:(?!\*\/)[^\r\n])*\*\/[ \t]*(?=[\r\n]))/u.exec(text.slice(after))?.[0] ?? "";
  const own = `${eol}${indent}${name(": ")}${written(added, indent, style)}`;
  const at = after + comment.length;
  if (last.comma >= 0) return [{ start: at, end: at, text: `${own},` }];
  if (comment === "") return [{ start: at, end: at, text: `,${own}` }];
  return [{ start: after, end: after, text: "," }, { start: at, end: at, text: own }];
}

/** Changes only the parts of `node` that differ from `value`, so comments and other text inside it stay. */
function replace(node: JsonNode, value: unknown, style: Style): Splice[] {
  if (sameJson(valueOf(node), value)) return [];
  // An entry on one line stays on one line.
  const inline = node.type !== "scalar" && node.members.length > 0 && !style.text.slice(node.start, node.end).includes("\n");
  const whole = [{ start: node.start, end: node.end, text: inline ? JSON.stringify(value) : written(value, lineIndent(style.text, node.start), style) }];
  if (node.type !== "object" || typeof value !== "object" || value === null || Array.isArray(value)) return whole;
  const wanted = value as Record<string, unknown>;
  const kept = node.members.filter((member) => Object.hasOwn(wanted, member.key));
  const names = new Set(node.members.map((member) => member.key));
  // Members to add, to take out, or doubled: the entry is written anew.
  if (kept.length !== node.members.length || names.size !== node.members.length || Object.keys(wanted).length !== names.size) return whole;
  return kept.flatMap((member) => replace(member.value, wanted[member.key], style));
}

/** The text with the member at `path` set to `value`, or undefined when it cannot be done: not JSON, or a part of the path is not an object. */
export function setMember(text: string | undefined, path: readonly string[], value: unknown): string | undefined {
  if (text === undefined || isBlank(text)) {
    return `${JSON.stringify(path.reduceRight<unknown>((inner, name) => ({ [name]: inner }), value), null, 2)}\n`;
  }
  const root = parse(text);
  if (root?.type !== "object") return undefined;
  const splices = setIn(root, path, value, { text, unit: unitOf(text, root), eol: eolOf(text) });
  if (splices === undefined) return undefined;
  const out = splice(text, splices);
  // The result is read back: an edit that did not do exactly this is not handed on.
  return sameJson(memberAt(readJson(out), path), value) ? out : undefined;
}

export function memberAt(root: unknown, path: readonly string[]): unknown {
  let value = root;
  for (const name of path) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, name)) return undefined;
    value = (value as Record<string, unknown>)[name];
  }
  return value;
}

/** The text without the member at `path`. Unchanged when there is none; undefined when the file is not a JSON object. */
export function removeMember(text: string, path: readonly string[]): string | undefined {
  if (isBlank(text)) return text;
  const root = parse(text);
  if (root?.type !== "object") return undefined;
  let node: JsonNode = root;
  for (const name of path.slice(0, -1)) {
    const next: Member | undefined = node.type === "scalar" ? undefined : node.members.findLast((item) => item.key === name);
    if (next === undefined) return text;
    node = next.value;
  }
  if (node.type === "scalar") return text;
  const index = node.members.findLastIndex((item) => item.key === path.at(-1));
  const member = node.members[index];
  if (member === undefined) return text;
  const previous = node.members[index - 1];
  const next = node.members[index + 1];
  const splices: Splice[] = [];
  const line = indentAt(text, member.start);
  const end = member.comma >= 0 ? member.comma + 1 : member.value.end;
  if (line !== undefined) {
    // From the line break before it, so the lines around it close up.
    const start = member.start - line.length;
    splices.push({ start: start - (text[start - 2] === "\r" ? 2 : 1), end, text: "" });
  } else if (next !== undefined) {
    splices.push({ start: member.start, end: next.start, text: "" });
  } else {
    splices.push({ start: previous === undefined ? node.start + 1 : previous.comma + 1, end, text: "" });
  }
  // The comma before it was there for this member only.
  if (next === undefined && member.comma < 0 && previous !== undefined) splices.push({ start: previous.comma, end: previous.comma + 1, text: "" });
  let out = splice(text, splices);
  if (node.members.length === 1) {
    const rest = parse(out);
    const emptied = rest === undefined ? undefined : nodeAt(rest, path.slice(0, -1));
    if (emptied !== undefined && out.slice(emptied.start + 1, emptied.end - 1).trim() === "") out = `${out.slice(0, emptied.start)}${node.type === "object" ? "{}" : "[]"}${out.slice(emptied.end)}`;
  }
  return readJson(out) === undefined ? undefined : out;
}

function nodeAt(root: JsonNode, path: readonly string[]): JsonNode | undefined {
  let node: JsonNode | undefined = root;
  for (const name of path) node = node === undefined || node.type === "scalar" ? undefined : node.members.findLast((item) => item.key === name)?.value;
  return node;
}

/** Whether the object or list at `path` holds nothing: no member and no comment. */
export function isEmptyAt(text: string, path: readonly string[]): boolean {
  const root = parse(text);
  const node = root === undefined ? undefined : nodeAt(root, path);
  if (node === undefined || node.type === "scalar" || text.slice(node.start + 1, node.end - 1).trim() !== "") return false;
  // For the file itself, a comment before or after the braces counts too.
  return path.length > 0 || isBlank(text.slice(0, node.start) + text.slice(node.end));
}

/** The text with the value `from` has at `source` put at `path`, exactly as written there, comments included. */
export function copyMember(text: string, path: readonly string[], from: string, source: readonly string[] = path): string | undefined {
  const root = parse(from);
  const node = root === undefined ? undefined : nodeAt(root, source);
  if (node === undefined) return undefined;
  const mark = "\u0001mirabase\u0001";
  const parent = parse(text);
  const list = parent === undefined ? undefined : nodeAt(parent, path.slice(0, -1));
  let marked: string | undefined;
  if (parent !== undefined && list?.type === "array") marked = splice(text, insert(list, undefined, mark, { text, unit: unitOf(text, parent), eol: eolOf(text) }));
  else marked = setMember(text, path, mark);
  if (marked === undefined) return undefined;
  const at = marked.indexOf(JSON.stringify(mark));
  const out = marked.slice(0, at) + from.slice(node.start, node.end) + marked.slice(at + JSON.stringify(mark).length);
  return sameJson(memberAt(readJson(out), path), valueOf(node)) ? out : undefined;
}
