/**
 * The lines a change takes out of a file and puts in, for the plan and for undo. A configuration file may hold a secret
 * anywhere, so what is shown is chosen, not what is hidden: the names of entries and fields, and values that cannot be a
 * secret. Everything else, comments and texts of several lines included, stands as `<hidden>`.
 */
import { cordisMarkers, cordisTokens } from "./cordis.js";
import { claudeDesktopConfig, copilotConfig, deepseekHarnessInsert, opencodeConfig, VSCODE_KEY_INPUT, windsurfServer } from "./index.js";
import type { Place } from "./journal.js";
import { jsonTokens, type Token } from "./jsonc.js";
import { tomlTokens } from "./toml.js";

type Format = Place["format"];

const HIDDEN = "<hidden>";
const TOKENS: Record<Format, (text: string) => Token[]> = { json: jsonTokens, toml: tomlTokens, cordis: cordisTokens };

/** Whether this reads as a name: words with at most a short number, where a key mixes letters and digits. */
export function looksLikeName(name: string): boolean {
  const digits = name.replace(/\D/gu, "").length;
  return name.length <= 64 && digits <= 4 && name.split(/[-_. ]/u).every((part) => /^(?:\$?\p{L}{0,24}\d{0,4}|[\p{L}\d]{1,3})$/u.test(part));
}

const values = (format: Format, text: string) => TOKENS[format](text).flatMap((token) => (token.text === undefined ? [] : [token.text]));

/** What the installer itself writes with its default settings, so that undo can show it too. */
const WRITTEN = new Set([
  ...[claudeDesktopConfig(), copilotConfig(), opencodeConfig(), windsurfServer(), VSCODE_KEY_INPUT].flatMap((value) => values("json", JSON.stringify(value))),
  ...values("cordis", deepseekHarnessInsert()),
]);
const PLACEHOLDER = claudeDesktopConfig().mcpServers.mirabase?.env.AUTH_HEADER;

/** The settings whose values are often secrets under a name of their own. */
const SECRET_SECTION = /^(?:http_)?headers$|^env(?:ironment)?$/iu;
const SECRET_FIELD = /key|token|secret|pass|pwd|(?<!o)auth|cred|cookie|bearer|^pat$|^pin$/iu;
const VARIABLE_FIELD = /^env_http_headers$|_env_vars?$/iu;
const BEARER = /^bearer +/iu;
const REFERENCE = /^(?:\$\{(?:(?:env|input):)?([\w.-]+)\}|\{env:([\w.-]+)\}|!!js '`Bearer \$\{process\.env\.(\w+) \?\? ""\}`')$/u;
const KINDS = new Set(["http", "https", "sse", "stdio", "remote", "local", "streamable-http", "streamableHttp", "*"]);
const PROGRAMS = new Set(["npx", "npm", "node", "pnpm", "bun", "bunx", "deno", "uv", "uvx", "python", "python3", "docker"]);
const SEGMENT = /^(?:|mcp|lean|full|sse|api|http|stream|v\d|config\.json)$/u;
/** Options without a value of their own. */
const SWITCH = /^(?:-y|--yes|--allow-http)$/u;
const OPTION = /^(?:-[A-Za-z]|--[a-z]+(?:-[a-z]+)*)$/u;

/** An address without its user, the parts of its host and path that may be a key, and what follows the path. */
function address(value: string): string | undefined {
  const match = /^(https?:\/\/)([^\s/?#@]*@)?([a-z\d.-]+|\[[\da-f:]+\])(:\d{1,5})?(\/[^?#@]*)?(\?[^#]*)?(#.*)?$/iu.exec(value);
  if (match === null) return undefined;
  const [, scheme = "", user, host = "", port = "", path = "", query, fragment] = match;
  return [
    scheme,
    user === undefined ? "" : `${HIDDEN}@`,
    host.startsWith("[") ? host : host.split(".").map((part) => (looksLikeName(part) ? part : HIDDEN)).join("."),
    port,
    path.split("/").map((part) => (SEGMENT.test(part) ? part : HIDDEN)).join("/"),
    query === undefined ? "" : `?${HIDDEN}`,
    fragment === undefined ? "" : `#${HIDDEN}`,
  ].join("");
}

/** What is shown of a value. `known` has the values and names this run writes. */
function shownValue(value: string, { path, previous, quote }: Token, known: ReadonlySet<string>): string {
  const field = path.at(-1) ?? "";
  if (value === "" || (quote === "" && /^(?:true|false|null)$/u.test(value))) return value;
  if (path.some((part) => VARIABLE_FIELD.test(part))) return known.has(value) || (/^[A-Z_][A-Z0-9_]*$/u.test(value) && looksLikeName(value)) ? value : HIDDEN;
  // The name of a variable in place of the secret, alone or as `Bearer ${NAME}`, or in an argument as `Header:${NAME}`.
  const [, header = "", rest = ""] = (previous === undefined ? undefined : /^([\w-]+: *)(.*)$/su.exec(value)) ?? [undefined, "", value];
  const bearer = BEARER.exec(rest)?.[0] ?? "";
  const reference = REFERENCE.exec(rest.slice(bearer.length));
  const name = reference?.[1] ?? reference?.[2] ?? reference?.[3];
  if (name !== undefined && (known.has(value) || (looksLikeName(name) && looksLikeName(header.replace(/: *$/u, ""))))) return value;
  if (value === PLACEHOLDER) return value;
  if (bearer !== "" && header === "") return `${bearer}${HIDDEN}`;
  if (path.some((part) => SECRET_SECTION.test(part)) || SECRET_FIELD.test(field)) return HIDDEN;
  if (previous !== undefined && OPTION.test(value)) return value;
  // What follows an option may be its secret.
  if (previous?.startsWith("-") === true && !SWITCH.test(previous)) return HIDDEN;
  if (known.has(value) || WRITTEN.has(value) || KINDS.has(value) || PROGRAMS.has(value)) return value;
  if (/^mcp-remote(?:@(?:latest|\d{1,3}(?:\.\d{1,3}){0,2}))?$/u.test(value)) return value;
  if (quote === "" && /^\d{1,9}(?:\.\d{1,3})?$/u.test(value) && /time_?out/iu.test(field)) return value;
  return address(value) ?? HIDDEN;
}

/** A part of a line: `raw` as it stands in the file, `shown` in its place. */
interface Piece {
  readonly raw: string;
  readonly shown: string;
}

const BREAK: Piece = { raw: "\n", shown: "\n" };

/** The pieces of a text that may go over several lines. */
function perLine(raw: string, show: (line: string, first: boolean, last: boolean) => string): Piece[] {
  return raw.split("\n").flatMap((line, index, all) => [...(index > 0 ? [BREAK] : []), { raw: line, shown: show(line, index === 0, index === all.length - 1) }]);
}

/** A comment or a string without its text: `open` and `close`, the marks around it, stay. */
function hide(raw: string, open: string, close: string): Piece[] {
  return perLine(raw, (line, first, last) => {
    const start = first ? open : "";
    const end = last ? close : "";
    const text = line.slice(start.length, line.length - end.length);
    const blank = (index: number) => text[index] === " " || text[index] === "\t";
    let from = 0;
    let to = text.length;
    while (blank(from)) from += 1;
    while (to > from && blank(to - 1)) to -= 1;
    return start + text.slice(0, from) + (from === to ? "" : HIDDEN) + text.slice(to) + end;
  });
}

/** Between the values and names there are comments and the marks of the format. Anything else was not understood. */
const BETWEEN: Record<Format, RegExp> = {
  json: /(?<block>\/\*[\s\S]*?\*\/)|(?<comment>\/\/[^\n]*)|(?<marks>[ \t\n{}[\],:]+)|\/|[^ \t\n{}[\],:/]+/gu,
  toml: /(?<comment>#[^\n]*)|(?<marks>[ \t\n{}[\],=.]+)|[^ \t\n{}[\],=.#]+/gu,
  cordis: /(?<comment>#[^\n]*)|(?<marks>[ \t\n:-]+)|[^ \t\n:#-]+/gu,
};

function between(text: string, format: Format, own: ReadonlySet<string>): Piece[] {
  return [...text.matchAll(BETWEEN[format])].flatMap(({ 0: raw, groups }) => {
    if (groups?.marks !== undefined || own.has(raw)) return perLine(raw, (line) => line);
    if (groups?.block !== undefined) return hide(raw, "/*", "*/");
    return hide(raw, groups?.comment === undefined ? "" : format === "json" ? "//" : "#", "");
  });
}

/** The lines of the file, each as its pieces. */
function linesOf(text: string | undefined, format: Format, known: ReadonlySet<string>): Piece[][] {
  const source = (text ?? "").replace(/^\ufeff/u, "").replaceAll("\r\n", "\n");
  const markers = new Set(format === "cordis" ? [...known].flatMap((name) => Object.values(cordisMarkers(name))) : []);
  const pieces: Piece[] = [];
  let at = 0;
  for (const token of TOKENS[format](source)) {
    pieces.push(...between(source.slice(at, token.start), format, markers));
    const raw = source.slice(token.start, token.end);
    const { kind, quote, text: value } = token;
    if (value === undefined) pieces.push(...hide(raw, quote, raw.length >= 2 * quote.length && raw.endsWith(quote) ? quote : ""));
    else {
      const shown = kind === "value" ? shownValue(value, token, known) : known.has(value) || looksLikeName(value) ? value : HIDDEN;
      pieces.push({ raw, shown: shown === value ? raw : `${quote}${shown}${quote}` });
    }
    at = token.end;
  }
  pieces.push(...between(source.slice(at), format, markers));
  const lines: Piece[][] = [[]];
  for (const piece of pieces) {
    if (piece === BREAK) lines.push([]);
    else lines.at(-1)?.push(piece);
  }
  if (rawOf(lines.at(-1) ?? []) === "") lines.pop();
  return lines;
}

const rawOf = (line: readonly Piece[]) => line.map((piece) => piece.raw).join("");

const LIMIT = 160;

/** What is shown of a line. A long one, such as a file on one line, is cut to the part that differs. */
function around(line: readonly Piece[], other: readonly Piece[] | undefined): string {
  const shown = line.map((piece) => piece.shown).join("");
  if (shown.length <= LIMIT) return shown;
  const own = rawOf(line);
  const theirs = other === undefined ? "" : rawOf(other);
  let start = 0;
  let end = 0;
  if (other !== undefined) {
    while (start < own.length && own[start] === theirs[start]) start += 1;
    while (end < own.length - start && end < theirs.length - start && own.at(-1 - end) === theirs.at(-1 - end)) end += 1;
  }
  // Where a place in the file's line is in the one shown: for one inside a hidden part, where that starts or ends.
  const place = (target: number, after: boolean): number => {
    let raw = 0;
    let out = 0;
    for (const piece of line) {
      if (target < raw + piece.raw.length) return out + (piece.raw === piece.shown ? target - raw : after && target > raw ? piece.shown.length : 0);
      raw += piece.raw.length;
      out += piece.shown.length;
    }
    return out;
  };
  const from = Math.max(0, place(start, false) - 20);
  const to = Math.min(shown.length, Math.max(place(own.length - end, true) + 20, from + 40));
  return `${from > 0 ? "…" : ""}${shown.slice(from, to)}${to < shown.length ? "…" : ""}`;
}

/** Which lines of `left` and `right` stand in both, as the longest run of pairs. */
function common(left: readonly string[], right: readonly string[]): [number, number][] {
  if (left.length * right.length > 1_000_000) return [];
  const width = right.length + 1;
  const best = new Uint32Array((left.length + 1) * width);
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      best[i * width + j] = left[i] === right[j] ? 1 + (best[(i + 1) * width + j + 1] ?? 0) : Math.max(best[(i + 1) * width + j] ?? 0, best[i * width + j + 1] ?? 0);
    }
  }
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < left.length && j < right.length; ) {
    if (left[i] === right[j]) pairs.push([i++, j++]);
    else if ((best[(i + 1) * width + j] ?? 0) >= (best[i * width + j + 1] ?? 0)) i += 1;
    else j += 1;
  }
  return pairs;
}

/** What the caller knows of a file: its format, the names of the entries in question, and what is added, without the key. */
export interface About {
  readonly format: Format;
  readonly names?: readonly string[] | undefined;
  readonly added?: string | undefined;
}

/** `line 12:`, then each line that goes as `- …` and each that comes as `+ …`. */
export function changedLines(before: string | undefined, after: string | undefined, { format, names = [], added = "" }: About): string[] {
  const known = new Set([...names, ...values(format, added)]);
  const left = linesOf(before, format, known);
  const right = linesOf(after, format, known);
  const old = left.map(rawOf);
  const fresh = right.map(rawOf);
  let head = 0;
  while (head < old.length && head < fresh.length && old[head] === fresh[head]) head += 1;
  let tail = 0;
  while (tail < old.length - head && tail < fresh.length - head && old.at(-1 - tail) === fresh.at(-1 - tail)) tail += 1;
  const pairs = common(old.slice(head, old.length - tail), fresh.slice(head, fresh.length - tail));
  const out: string[] = [];
  let i = head;
  let j = head;
  for (const [a, b] of [...pairs.map(([x, y]) => [x + head, y + head] as const), [old.length - tail, fresh.length - tail] as const]) {
    if (a > i || b > j) {
      const gone = left.slice(i, a);
      const come = right.slice(j, b);
      out.push(`line ${String((come.length > 0 ? j : i) + 1)}:`);
      out.push(...gone.map((line, index) => `- ${around(line, come[index])}`), ...come.map((line, index) => `+ ${around(line, gone[index])}`));
    }
    i = a + 1;
    j = b + 1;
  }
  return out;
}
