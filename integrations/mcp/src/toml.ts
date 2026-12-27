/**
 * Codex's `config.toml`, edited as text: only the lines of one `[mcp_servers.<name>]` table change. The file is read
 * statement by statement, so a `[` inside a multi-line string or list is not taken for a table, and a server written in
 * a form this code does not edit (an inline table, dotted keys) is reported instead of being defined twice.
 */

import type { Token } from "./jsonc.js";

interface Statement {
  readonly kind: "header" | "key" | "blank";
  /** The first line, and the line after the last. */
  readonly start: number;
  readonly end: number;
  /** The table a header opens, or the full path of a key; undefined when the name could not be read. */
  readonly path?: readonly string[] | undefined;
  /** `[[name]]`. */
  readonly list?: boolean;
  /** What stands after the `=`. */
  readonly value?: string;
}

const PART = /\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*/uy;

/** A dotted key at the start of `text`, and what follows it. */
function dotted(text: string): { path: string[]; rest: string } | undefined {
  const path: string[] = [];
  let at = 0;
  for (;;) {
    PART.lastIndex = at;
    const match = PART.exec(text);
    if (match === null) return undefined;
    at += match[0].length;
    if (match[1] !== undefined) {
      try {
        path.push(JSON.parse(`"${match[1]}"`) as string);
      } catch {
        return undefined;
      }
    } else path.push(match[2] ?? match[3] ?? "");
    if (text[at] !== ".") return { path, rest: text.slice(at) };
    at += 1;
  }
}

/** Follows strings, lists and inline tables over line breaks. */
class Nesting {
  private quote = "";
  private depth = 0;

  get open(): boolean {
    return this.quote !== "" || this.depth > 0;
  }

  line(text: string): void {
    let at = 0;
    while (at < text.length) {
      const character = text[at] as string;
      if (this.quote !== "") {
        if (character === "\\" && this.quote === '"""') at += 2;
        else if (text.startsWith(this.quote, at)) {
          at += 3;
          // Up to two more quotes belong to the text: """a""""".
          for (let more = 0; more < 2 && text[at] === this.quote[0]; more += 1) at += 1;
          this.quote = "";
        } else at += 1;
      } else if (character === "#") return;
      else if (text.startsWith('"""', at) || text.startsWith("'''", at)) {
        this.quote = text.slice(at, at + 3);
        at += 3;
      } else if (character === '"' || character === "'") {
        at += 1;
        while (at < text.length && text[at] !== character) at += character === '"' && text[at] === "\\" ? 2 : 1;
        at += 1;
      } else {
        if (character === "[" || character === "{") this.depth += 1;
        else if (character === "]" || character === "}") this.depth = Math.max(0, this.depth - 1);
        at += 1;
      }
    }
  }
}

const bare = (line: string) => line.replace(/\r$/u, "");

/** The statements of the file, or undefined when it ends inside a string or a list. */
function statements(lines: readonly string[]): Statement[] | undefined {
  const out: Statement[] = [];
  let table: readonly string[] | undefined = [];
  for (let start = 0; start < lines.length; ) {
    const nesting = new Nesting();
    let end = start;
    do {
      nesting.line(bare(lines[end] as string));
      end += 1;
    } while (nesting.open && end < lines.length);
    if (nesting.open) return undefined;
    const text = lines.slice(start, end).map(bare).join("\n");
    const trimmed = text.trim();
    if (trimmed === "" || trimmed.startsWith("#")) out.push({ kind: "blank", start, end });
    else if (trimmed.startsWith("[")) {
      const list = trimmed.startsWith("[[");
      const key = dotted(trimmed.slice(list ? 2 : 1));
      const closed = key !== undefined && (list ? /^\]\]\s*(?:#.*)?$/u : /^\]\s*(?:#.*)?$/u).test(key.rest);
      table = closed ? key.path : undefined;
      out.push({ kind: "header", start, end, path: table, list });
    } else {
      const key = dotted(trimmed);
      const read = key?.rest.startsWith("=") === true;
      out.push({ kind: "key", start, end, path: read && table !== undefined ? [...table, ...key.path] : undefined, value: read ? key.rest.slice(1).trim() : trimmed });
    }
    start = end;
  }
  return out;
}

interface Range {
  readonly start: number;
  readonly end: number;
}

interface Server {
  readonly lines: string[];
  /** The statements of the server's own tables, headers included. */
  readonly own: readonly Statement[];
  /** The lines of its tables. Blank lines and comments before the next table belong to that one. */
  readonly ranges: readonly Range[];
  /** The `[mcp_servers.<name>]` header itself. */
  readonly header: Statement | undefined;
}

const SECTION = "mcp_servers";

/** The server's tables, or undefined when the file is not complete or defines the server in a form this code does not edit. */
function find(text: string, name: string): Server | undefined {
  const lines = text.split("\n");
  const all = statements(lines);
  if (all === undefined) return undefined;
  const ours = (path: readonly string[] | undefined) => path !== undefined && path[0] === SECTION && path[1] === name;
  const own: Statement[] = [];
  const ranges: Range[] = [];
  let header: Statement | undefined;
  let inside = false;
  for (const statement of all) {
    if (statement.kind === "header") {
      inside = ours(statement.path);
      // A header or key that could not be read may be the server under another spelling.
      if (statement.path === undefined && bare(lines[statement.start] as string).includes(SECTION)) return undefined;
      if (inside) {
        if (statement.list === true || (statement.path?.length === 2 && header !== undefined)) return undefined;
        if (statement.path?.length === 2) header = statement;
        ranges.push({ start: statement.start, end: statement.end });
      } else if (statement.path?.length === 1 && statement.path[0] === SECTION && statement.list === true) return undefined;
    } else if (statement.kind === "key" && !inside) {
      if (ours(statement.path) || (statement.path?.length === 1 && statement.path[0] === SECTION)) return undefined;
    }
    if (!inside || statement.kind === "blank") continue;
    own.push(statement);
    ranges[ranges.length - 1] = { start: (ranges.at(-1) as Range).start, end: statement.end };
  }
  return { lines, own, ranges, header };
}

const eolOf = (text: string) => (text.includes("\r\n") ? "\r\n" : "\n");

function append(text: string, table: string): string {
  const eol = eolOf(text);
  let body = text;
  while (body.endsWith("\n") || body.endsWith("\r")) body = body.slice(0, -1);
  const own = table.replace(/\r?\n/gu, eol);
  return body === "" ? own : `${body}${eol}${eol}${own}`;
}

const last = (statement: Statement) => statement.path?.at(-1) ?? "";
const plainUrl = (value: string | undefined) => /^"([^"\\]*)"\s*(?:#.*)?$|^'([^']*)'\s*(?:#.*)?$/u.exec(value ?? "")?.slice(1).find((item) => item !== undefined);

function origin(url: string | undefined): string | undefined {
  try {
    return url === undefined ? undefined : new URL(url).origin;
  } catch {
    return undefined;
  }
}

/** The settings of a table that say where the server is and how to sign in: these are the installer's to change. */
const MANAGED = new Set(["url", "bearer_token_env_var", "oauth_resource"]);
const HEADERS = new Set(["http_headers", "env_http_headers"]);

/** The items of an inline table as they are written, or undefined for any other value. */
function inlineItems(value: string | undefined): string[] | undefined {
  if (value?.startsWith("{") !== true) return undefined;
  const items: string[] = [];
  let depth = 0;
  let from = 1;
  for (const { 0: mark, index } of value.matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'|[[\]{},]/gu)) {
    if (mark === "{" || mark === "[") depth += 1;
    else if (mark === "}" || mark === "]") depth -= 1;
    if ((mark === "," && depth === 1) || depth === 0) {
      items.push(value.slice(from, index).trim());
      from = index + 1;
    }
    if (depth === 0) return items.filter((item) => item !== "");
  }
  return undefined;
}

const signsIn = (name: string | undefined) => name?.toLowerCase() === "authorization";
/** Lines taken from a file with Windows line endings may leave half of one at the end, which TOML does not allow. */
const wellEnded = (lines: readonly string[]) => lines.join("\n").replace(/\r$/u, "");

export interface TomlEdit {
  readonly text: string;
  /** The server was there already. */
  readonly existing: boolean;
  /** The only change is that `oauth_resource` goes. */
  readonly repair: boolean;
}

/**
 * The file with the server set to `table`, or undefined when that cannot be done safely. A table that is there for the
 * same host keeps the person's other settings (time limits, approvals, comments); one for another host, or one that
 * starts a program, is replaced where it stands. With none, the table is added at the end.
 */
export function editToml(text: string | undefined, name: string, table: string): TomlEdit | undefined {
  if (text === undefined || text.trim() === "") return { text: table, existing: false, repair: false };
  const server = find(text, name);
  const wanted = find(table, name);
  if (server === undefined || wanted?.header === undefined) return undefined;
  const { lines, own, ranges, header } = server;
  if (header === undefined) return { text: append(text, table), existing: ranges.length > 0, repair: false };
  const cr = eolOf(text) === "\r\n" ? "\r" : "";
  const settings = own.filter((statement) => statement.kind === "key" && statement.path?.length === 3);
  const url = plainUrl(settings.find((statement) => last(statement) === "url")?.value);
  const next = wanted.own.filter((statement) => statement.kind === "key");
  const line = (statement: Statement) => `${wanted.lines[statement.start] as string}${cr}`;
  const sameHost = origin(url) !== undefined && origin(url) === origin(plainUrl(next.find((statement) => last(statement) === "url")?.value));
  if (!sameHost || settings.some((statement) => last(statement) === "command")) {
    const out = [...lines];
    ranges.slice(1).reverse().forEach((range) => cut(out, range));
    const first = ranges[0] as Range;
    out.splice(first.start, first.end - first.start, ...wanted.lines.slice(0, wanted.lines.length - 1).map((item) => `${item}${cr}`));
    return { text: wellEnded(out), existing: true, repair: false };
  }
  const drop = new Set<number>();
  const change = new Map<number, string>();
  const add: string[] = [];
  const removed: string[] = [];
  // Written as `http_headers.Name = …`: a second `http_headers` beside it would not be valid.
  const main = ranges.find((range) => range.start === header.start) as Range;
  if (own.some(({ kind, path, start }) => kind === "key" && start < main.end && start > main.start && (path?.length ?? 0) > 3 && HEADERS.has(path?.[2] as string))) return undefined;
  for (const statement of settings) {
    const key = last(statement);
    const same = next.find((item) => last(item) === key);
    if (HEADERS.has(key)) {
      // The headers the person added stay; the one that signs in is the installer's.
      const items = inlineItems(statement.value);
      if (items === undefined) return undefined;
      const all = [...items.filter((item) => !signsIn(dotted(item)?.path[0])), ...(inlineItems(same?.value) ?? [])];
      if (all.length === items.length && all.every((item) => items.includes(item))) continue;
      for (let index = statement.start + (all.length > 0 ? 1 : 0); index < statement.end; index += 1) drop.add(index);
      if (all.length > 0) change.set(statement.start, `${key} = { ${all.join(", ")} }${cr}`);
      else removed.push(key);
    } else if (same !== undefined) {
      // The value is compared without the comment after it, so a line that is right already stays as it is.
      const value = same.value ?? "";
      const rest = statement.value?.startsWith(value) === true ? statement.value.slice(value.length).trim() : "x";
      if (rest !== "" && !rest.startsWith("#")) change.set(statement.start, line(same));
      if (change.has(statement.start)) for (let index = statement.start + 1; index < statement.end; index += 1) drop.add(index);
    } else if (MANAGED.has(key)) {
      for (let index = statement.start; index < statement.end; index += 1) drop.add(index);
      removed.push(key);
    }
  }
  const cuts: Range[] = [];
  const tables = new Set<string>();
  // New lines, by the line they come after.
  const added = new Map([[(settings.find((statement) => last(statement) === "url") as Statement).start, add]]);
  for (const range of ranges) {
    const path = own.find((statement) => statement.start === range.start)?.path;
    const key = path?.[2];
    if (key === undefined || path?.length !== 3 || !HEADERS.has(key)) continue;
    tables.add(key);
    const body = own.filter((statement) => statement.start > range.start && statement.end <= range.end);
    const [wantedItem] = inlineItems(next.find((statement) => last(statement) === key)?.value) ?? [];
    const current = body.filter((statement) => signsIn(last(statement)));
    if (wantedItem === undefined) {
      if (current.length === 0) continue;
      removed.push(key);
      if (current.length === body.length) cuts.push(range);
      else for (const { start, end } of current) for (let index = start; index < end; index += 1) drop.add(index);
    } else if (current[0] === undefined) added.set(range.end - 1, [`${wantedItem}${cr}`]);
    else if (bare(lines[current[0].start] as string).trim() !== wantedItem) change.set(current[0].start, `${wantedItem}${cr}`);
  }
  for (const statement of next) if (!tables.has(last(statement)) && !settings.some((item) => last(item) === last(statement))) add.push(line(statement));
  const out = lines.flatMap((item, index) => [...(drop.has(index) ? [] : [change.get(index) ?? item]), ...(added.get(index) ?? [])]);
  // Where a line of the file is now.
  const shift = (index: number) => index - [...drop].filter((item) => item < index).length + [...added].reduce((sum, [after, items]) => sum + (after < index ? items.length : 0), 0);
  cuts.reverse().forEach((range) => cut(out, { start: shift(range.start), end: shift(range.end) }));
  return { text: wellEnded(out), existing: true, repair: change.size === 0 && add.length === 0 && removed.length === 1 && removed[0] === "oauth_resource" };
}

/** Takes the lines out, with one of the blank lines around them. */
function cut(lines: string[], { start, end }: Range): void {
  const blank = (line: string | undefined) => line !== undefined && line.trim() === "";
  const before = start > 0 && blank(lines[start - 1]) && (end >= lines.length || blank(lines[end]));
  lines.splice(before ? start - 1 : start, end - start + (before ? 1 : 0));
}

/** What the file says about the server, without comments between its lines; "" when it has none; undefined when it cannot be read. */
export function readToml(text: string, name: string): string | undefined {
  const server = find(text, name);
  if (server === undefined) return undefined;
  return server.own.map(({ start, end }) => server.lines.slice(start, end).map((line) => line.trim()).join("\n")).join("\n");
}

/** Reads the names and values of one statement. What it does not understand becomes one value without a text. */
class Tokens {
  private at = 0;
  readonly out: Token[] = [];
  constructor(
    private readonly text: string,
    private readonly from: number,
  ) {}

  /** `table` is where a key belongs: its value is at `table` and the key's own path. */
  read(kind: "header" | "key", table: readonly string[]): Token[] {
    this.space();
    if (kind === "header") while (this.text[this.at] === "[") this.at += 1;
    const path = this.name(table);
    if (kind === "key") {
      if (path !== undefined && this.text[this.at] === "=") this.value(path);
    } else while (this.text[this.at] === "]") this.at += 1;
    this.space();
    if (this.at < this.text.length) this.push("value", this.text.length, undefined, "", table);
    return this.out;
  }

  private push(kind: Token["kind"], end: number, text: string | undefined, quote: string, path: readonly string[], previous?: string): void {
    this.out.push({ kind, start: this.from + this.at, end: this.from + end, text, quote, path, previous });
    this.at = end;
  }

  private match(pattern: RegExp): RegExpExecArray | null {
    pattern.lastIndex = this.at;
    return pattern.exec(this.text);
  }

  private space(): void {
    this.at += this.match(/(?:\s|#[^\n]*)*/uy)?.[0].length ?? 0;
  }

  /** A dotted name. Undefined when there is none. */
  private name(table: readonly string[]): string[] | undefined {
    const path = [...table];
    for (;;) {
      this.at += this.match(/[ \t]*/uy)?.[0].length ?? 0;
      const part = this.match(/"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[\w-]+/uy)?.[0];
      if (part === undefined) return undefined;
      const quote = /^["']/u.exec(part)?.[0] ?? "";
      const text = unquoted(part, quote);
      this.push("name", this.at + part.length, text, quote, path);
      path.push(text ?? "");
      this.at += this.match(/[ \t]*/uy)?.[0].length ?? 0;
      if (this.text[this.at] !== ".") return path;
      this.at += 1;
    }
  }

  /** The value after the mark at `at`. Says what it is, for the next item of a list; undefined when it was not read. */
  private value(path: readonly string[], previous?: string): string | undefined {
    this.at += 1;
    return this.item(path, previous);
  }

  private item(path: readonly string[], previous?: string): string | undefined {
    this.space();
    const open = this.text[this.at];
    if (open === "[" || open === "{") {
      const close = open === "[" ? "]" : "}";
      this.at += 1;
      for (let before = ""; ; this.at += 1) {
        this.space();
        if (this.text[this.at] === close) break;
        if (open === "[") {
          const item = this.item(path, before);
          if (item === undefined) return undefined;
          before = item;
        } else {
          const name = this.name(path);
          if (name === undefined || this.text[this.at] !== "=" || this.value(name) === undefined) return undefined;
        }
        this.space();
        if (this.text[this.at] === close) break;
        if (this.text[this.at] !== ",") return undefined;
      }
      this.at += 1;
      return "";
    }
    const long = this.match(/"""(?:[^"\\]|\\[\s\S]|"(?!""))*"{3,5}|'''(?:[^']|'(?!''))*'{3,5}/uy)?.[0];
    const written = long ?? this.match(/"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[^\s,[\]{}#"'=]+/uy)?.[0];
    if (written === undefined) return undefined;
    const quote = long === undefined ? (/^["']/u.exec(written)?.[0] ?? "") : long.slice(0, 3);
    const text = long === undefined ? unquoted(written, quote) : undefined;
    this.push("value", this.at + written.length, text, quote, path, previous);
    return text ?? "";
  }
}

/** The text of a name or string on one line. Undefined when it has an escape that JSON does not know. */
function unquoted(written: string, quote: string): string | undefined {
  if (quote !== '"') return quote === "" ? written : written.slice(1, -1);
  try {
    return JSON.parse(written) as string;
  } catch {
    return undefined;
  }
}

/** The names and values of the file, in their order. None when it ends inside a string or a list. */
export function tomlTokens(text: string): Token[] {
  const lines = text.split("\n");
  const starts = [0];
  for (const line of lines) starts.push((starts.at(-1) as number) + line.length + 1);
  // Under a header that could not be read, everything counts as a header's or a variable's value.
  let table: readonly string[] = [];
  return (statements(lines) ?? []).flatMap(({ kind, start, end, path }) => {
    if (kind === "blank") return [];
    if (kind === "header") table = path ?? ["env"];
    const from = starts[start] as number;
    return new Tokens(text.slice(from, (starts[end] as number) - 1), from).read(kind, kind === "header" ? [] : table);
  });
}

/** The file with the server as `before` has it, where the current one stands; without it when `before` has none. */
export function restoreToml(text: string, name: string, before: string | undefined): string | undefined {
  const server = find(text, name);
  const earlier = before === undefined ? undefined : find(before, name);
  if (server === undefined || (before !== undefined && earlier === undefined)) return undefined;
  const cr = eolOf(text) === "\r\n" ? "\r" : "";
  const old = (earlier?.ranges ?? []).flatMap((range, index) => [
    ...(index > 0 ? [cr] : []),
    ...(earlier as Server).lines.slice(range.start, range.end).map((line) => `${bare(line)}${cr}`),
  ]);
  if (server.ranges.length === 0) return old.length === 0 ? text : append(text, `${old.map(bare).join("\n")}\n`);
  const out = [...server.lines];
  const [first, ...others] = server.ranges as [Range, ...Range[]];
  others.reverse().forEach((range) => cut(out, range));
  if (old.length === 0) cut(out, first);
  else out.splice(first.start, first.end - first.start, ...old);
  return wellEnded(out);
}
