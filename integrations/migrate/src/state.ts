/**
 * What an import has written, so the same command can be run again. Version 2 is an append-only JSON Lines log:
 * a header that ties the log to one destination, then one record per item written. A later record for the same key
 * replaces the earlier one. Records are appended one at a time, so an interrupted run loses nothing it wrote. A record
 * cut short by a full disk or a power loss is dropped before the next one is written: its item is sent again, with the
 * same idempotency key.
 *
 * Version 1 (`{ version: 1, done: [...] }`, written by 0.11.7) is still read, and upgraded on the first `--apply`:
 * the old file is kept beside it as `<file>.v1.bak`.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fsyncSync, linkSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { isObject, type PlanItem } from "./plan.js";

export const STATE_VERSION = 2;

/** The log's default name is the first input's with this added: no export glob (`*.json`, `*.jsonl`) matches it. */
export const STATE_SUFFIX = ".mirabase-import.state";
/** The name earlier builds gave the log; still found and used when it is the one that exists. */
export const LEGACY_STATE_SUFFIX = ".mirabase-import.json";

function isDirectoryPath(targetPath: string): boolean {
  try {
    return statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

/** The log of an import whose first input is `firstPath`: the existing one, else a new one with {@link STATE_SUFFIX}. */
export function defaultStateFile(firstPath: string): string {
  const abs = resolve(firstPath);
  const formatStatePath = (target: string): string =>
    isAbsolute(firstPath) ? target : relative(process.cwd(), target);

  const current = `${abs}${STATE_SUFFIX}`;
  const legacy = `${abs}${LEGACY_STATE_SUFFIX}`;
  if (existsSync(current)) return formatStatePath(current);
  if (existsSync(legacy)) return formatStatePath(legacy);

  if (isDirectoryPath(abs)) {
    const insideState = join(abs, `.${STATE_SUFFIX}`);
    if (existsSync(insideState)) return formatStatePath(insideState);
    const insideLegacy = join(abs, `.${LEGACY_STATE_SUFFIX}`);
    if (existsSync(insideLegacy)) return formatStatePath(insideLegacy);
  }

  return formatStatePath(current);
}

/** True for an import log (by its name, or by its header line), which a glob of export files can pick up. */
export function isStateFile(path: string): boolean {
  if (path.endsWith(STATE_SUFFIX) || path.endsWith(LEGACY_STATE_SUFFIX) || path.endsWith(`${LEGACY_STATE_SUFFIX}.v1.bak`)) return true;
  let head = "";
  try {
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(512);
      head = buffer.subarray(0, readSync(fd, buffer, 0, 512, 0)).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  return /^\s*\{\s*"mirabase_migrate_state"\s*:/u.test(head);
}

export interface Destination {
  /** The API's origin and path, normalised. */
  readonly api: string;
  /** `default`, `space:<id>` or `per-owner:<prefix>`. */
  readonly placement: string;
}

export interface StateHeader {
  readonly mirabase_migrate_state: 2;
  readonly source: string;
  readonly destination: Destination;
  readonly created_at: string;
}

export interface StateRecord {
  /** The item's key. */
  readonly k: string;
  /** The first 16 hex digits of the content digest. Absent: written, content unknown (upgraded from version 1). */
  readonly d?: string;
  readonly t?: PlanItem["type"];
  /** The Space written to (`""` for the default Space). */
  readonly sp?: string;
  /** The memory's id. */
  readonly id?: string;
  /** The Entry's id. */
  readonly e?: string;
  /** Messages written, for a conversation batch. */
  readonly n?: number;
  /** 0 while the provenance update is still owed. */
  readonly p?: 0 | 1;
  /** 1 when the memory (a deduplicated write) or the file already existed before this import: undo leaves it alone. */
  readonly pre?: 1;
  readonly sid?: string;
  /** The owner the item was filed under. Absent: it named none, or the record is from before owners were kept. */
  readonly o?: string;
  /** Set by undo: the item is no longer in Mirabase. */
  readonly undone?: true;
  /** The run that wrote it, when the import keeps its runs apart. */
  readonly r?: string;
  /** The record this one replaced: what was in Mirabase before the run changed it. Undo puts it back. */
  readonly pv?: StateRecord;
  /** The version a file write made. */
  readonly v?: string;
}

export type ItemState = "done" | "changed" | "new";

export class DestinationMismatchError extends Error {
  constructor(recorded: Destination, current: Destination) {
    super(
      `This import was recorded for ${recorded.api} (${recorded.placement}). You are now importing into ${current.api} (${current.placement}). Use --state <another file> to import the same export somewhere else.`,
    );
    this.name = "DestinationMismatchError";
  }
}

/** `https://API.example.com:443/` and `https://api.example.com` are one destination. */
export function normaliseApi(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${trimTrailingSlashes(parsed.pathname)}`;
  } catch {
    return trimTrailingSlashes(url);
  }
}

/** Drops trailing `/` in one linear pass (a `/\/+$/` regex backtracks on long runs of `/`). */
function trimTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 47) end -= 1;
  return text.slice(0, end);
}

export function digestMark(digest: string): string {
  return digest.slice(0, 16);
}

function decode(file: string, bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${file}: expected valid UTF-8 JSON for import state.`);
  }
}

/** Where the next record goes: after the whole lines of the file, which end at `end`. */
interface Tail {
  /** The file's size when it was read. */
  readonly size: number;
  /** The bytes before a last line cut short; `size` when there is none. */
  readonly end: number;
  /** The last whole line has no line break yet. */
  readonly open: boolean;
}

type Parsed = { version: 1; done: string[] } | { version: 2; header: StateHeader; records: Map<string, StateRecord>; counts: Map<string, number>; tail: Tail };

const HEADER_START = `{"mirabase_migrate_state":${String(STATE_VERSION)},`;

/** A log whose header was cut short, which is the first thing written: nothing was recorded in it. */
function isUnstarted(body: string): boolean {
  return /^\0*$/u.test(body) || (!body.includes("\n") && (HEADER_START.startsWith(body) || body.startsWith(HEADER_START)));
}

/** Writes `file` whole or not at all: beside it first, then put into place by `place`. */
function writeWhole(file: string, text: string | Buffer, place: (temporary: string) => void = (temporary) => renameSync(temporary, file)): void {
  const temporary = join(dirname(file), `.mirabase-${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    place(temporary);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Gives a new state file its name. Another import that started at the same moment may have it, with records in it. */
function placeNew(temporary: string, file: string): void {
  try {
    linkSync(temporary, file);
  } catch {
    // The name is taken, by a file that is empty or cut off within its header or by another import's, or the file
    // system has no hard links.
    whileLocked(file, () => {
      if (parse(file) !== undefined) throw startedTogether(file);
      renameSync(temporary, file);
    });
  }
}

/**
 * Looks at a state file and replaces it as one step among imports: the second of two that start together stops. The
 * lock is there for a few file operations, so one that stays was left by an import killed within them.
 */
function whileLocked(file: string, replace: () => void): void {
  const lock = `${file}.lock`;
  try {
    closeSync(openSync(lock, "wx", 0o600));
  } catch (error) {
    if (!isTaken(error)) throw error;
    throw new Error(`${file}: Another import is using the same progress file, so this import stopped before sending anything. If no other import is running, delete ${lock} and run the command again.`);
  }
  try {
    replace();
  } finally {
    rmSync(lock, { force: true });
  }
}

function startedTogether(file: string): Error {
  return new Error(`${file}: Another import started at the same time and just created this progress file, so this import stopped before sending anything.`);
}

function isTaken(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

function isHeader(value: unknown): value is StateHeader {
  return (
    isObject(value) &&
    value.mirabase_migrate_state === STATE_VERSION &&
    typeof value.source === "string" &&
    isObject(value.destination) &&
    typeof value.destination.api === "string" &&
    typeof value.destination.placement === "string"
  );
}

/** What the file holds, or undefined when there is no file or nothing was recorded in it. */
function parse(file: string): Parsed | undefined {
  if (!existsSync(file)) return undefined;
  const bytes = readFileSync(file);
  let body: string;
  let read = bytes.length;
  try {
    body = decode(file, bytes);
  } catch (error) {
    // The last line can be cut short within a character.
    const lineEnd = bytes.lastIndexOf("\n") + 1;
    if (lineEnd === 0) throw error;
    body = decode(file, bytes.subarray(0, lineEnd));
    read = lineEnd;
  }
  const firstLine = body.split("\n", 1)[0] ?? "";
  let first: unknown;
  try {
    first = JSON.parse(firstLine);
  } catch {
    first = undefined;
  }
  if (isHeader(first)) {
    const records = new Map<string, StateRecord>();
    const counts = new Map<string, number>();
    const lines = body.split("\n");
    let whole = body;
    for (let index = 1; index < lines.length; index += 1) {
      const line = lines[index] as string;
      if (line.trim() === "") continue;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        // A line cut short by a crash can only be the last one.
        if (lines.slice(index + 1).every((rest) => rest.trim() === "")) {
          whole = `${lines.slice(0, index).join("\n")}\n`;
          break;
        }
        throw new Error(`${file}: line ${String(index + 1)} is not valid JSON. It is not an import state file this version can read.`);
      }
      if (!isObject(record) || typeof record.k !== "string") throw new Error(`${file}: line ${String(index + 1)} is not an import state record.`);
      records.delete(record.k);
      records.set(record.k, record as unknown as StateRecord);
      counts.set(record.k, (counts.get(record.k) ?? 0) + 1);
    }
    return { version: 2, header: first, records, counts, tail: { size: bytes.length, end: read - (Buffer.byteLength(body) - Buffer.byteLength(whole)), open: !whole.endsWith("\n") } };
  }
  if (isUnstarted(body)) return undefined;
  let whole: unknown;
  try {
    whole = JSON.parse(body);
  } catch {
    throw new Error(`${file}: expected valid UTF-8 JSON for import state.`);
  }
  if (!isObject(whole) || whole.version !== 1 || Object.keys(whole).length !== 2 || !Array.isArray(whole.done) || !whole.done.every((key) => typeof key === "string")) {
    throw new Error(`${file} is not an import state file.`);
  }
  return { version: 1, done: whole.done as string[] };
}

/** The log of one import, open for appending. */
export class StateLog {
  private readonly live = new Map<string, StateRecord>();
  private readonly order = new Map<string, number>();
  private sequence = 0;

  private constructor(
    readonly file: string,
    readonly header: StateHeader,
    records: Map<string, StateRecord>,
    private readonly counts: Map<string, number>,
    private readonly writable: boolean,
    private tail?: Tail,
  ) {
    for (const [key, record] of records) {
      if (record.undone !== true) {
        this.live.set(key, record);
        this.order.set(key, (this.sequence += 1));
      }
    }
  }

  /**
   * Opens the log of `file` for an import into `destination`, creating it, or upgrading a version 1 file, as needed.
   * Throws {@link DestinationMismatchError} when the log was written for another destination.
   */
  static open(file: string, header: { source: string; destination: Destination }, now: () => Date = () => new Date()): StateLog {
    const parsed = parse(file);
    const fresh: StateHeader = { mirabase_migrate_state: 2, source: header.source, destination: header.destination, created_at: now().toISOString() };
    if (parsed === undefined) {
      writeWhole(file, `${JSON.stringify(fresh)}\n`, (temporary) => placeNew(temporary, file));
      return new StateLog(file, fresh, new Map(), new Map(), true);
    }
    if (parsed.version === 1) {
      const records = new Map(parsed.done.map((key) => [key, { k: key } as StateRecord]));
      writeWhole(file, [fresh, ...records.values()].map((line) => `${JSON.stringify(line)}\n`).join(""), (temporary) => {
        whileLocked(file, () => {
          // A copy, so that the name is never free for another import to take.
          const backup = `${file}.v1.bak`;
          writeWhole(backup, readFileSync(file), (copy) => {
            // Version 0.11.7 and `writeState` do not take the lock: only renames follow the last look at the file.
            const last = parse(file);
            if (last?.version !== 1 || JSON.stringify(last.done) !== JSON.stringify(parsed.done)) throw startedTogether(file);
            renameSync(copy, backup);
            renameSync(temporary, file);
          });
        });
      });
      return new StateLog(file, fresh, records, new Map([...records.keys()].map((key) => [key, 1])), true);
    }
    const recorded = parsed.header.destination;
    if (normaliseApi(recorded.api) !== normaliseApi(header.destination.api) || recorded.placement !== header.destination.placement) {
      throw new DestinationMismatchError(recorded, header.destination);
    }
    // Check that we can append before anything is sent.
    appendFileSync(file, "", { mode: 0o600 });
    return new StateLog(file, parsed.header, parsed.records, parsed.counts, true, parsed.tail);
  }

  /** Reads a version 2 log without changing it (for undo and reports). */
  static read(file: string): StateLog {
    const parsed = parse(file);
    if (parsed === undefined) throw new Error(existsSync(file) ? `${file}: no import is recorded in this file.` : `${file}: no such file.`);
    if (parsed.version === 1) throw new Error(`${file} was written by version 0.11.7, which kept no ids. Run the import once with this version first.`);
    return new StateLog(file, parsed.header, parsed.records, parsed.counts, false, parsed.tail);
  }

  /** The most recent live record of an item, across its key and earlier aliases. */
  recordOf(item: Pick<PlanItem, "key" | "aliases">): StateRecord | undefined {
    let latest: StateRecord | undefined;
    let latestOrder = -1;
    for (const key of [item.key, ...(item.aliases ?? [])]) {
      const record = this.live.get(key);
      if (record === undefined) continue;
      const order = this.order.get(key) ?? 0;
      if (order > latestOrder) {
        latest = record;
        latestOrder = order;
      }
    }
    return latest;
  }

  /** All recorded lines for an item, including earlier writes and undo, across its key and aliases. */
  recordCount(item: Pick<PlanItem, "key" | "aliases">): number {
    let count = 0;
    for (const key of new Set([item.key, ...(item.aliases ?? [])])) count += this.counts.get(key) ?? 0;
    return count;
  }

  has(item: Pick<PlanItem, "key" | "aliases" | "digest">): ItemState {
    const record = this.recordOf(item);
    if (record === undefined) return "new";
    if (record.d === undefined) return "done";
    return record.d === digestMark(item.digest) ? "done" : "changed";
  }

  /** Adds one line, whole or not at all: a full disk can take the first part of it only. */
  private append(line: string): void {
    if (this.tail !== undefined) {
      const { size, end, open } = this.tail;
      // Only what was read is cut off, not what another run added since.
      if (end < size && statSync(this.file).size === size) truncateSync(this.file, end);
      if (open) this.appendWhole("\n");
      this.tail = undefined;
    }
    this.appendWhole(`${line}\n`);
  }

  private appendWhole(text: string): void {
    const size = existsSync(this.file) ? statSync(this.file).size : 0;
    try {
      appendFileSync(this.file, text, { mode: 0o600 });
    } catch (error) {
      try {
        if (statSync(this.file).size > size) truncateSync(this.file, size);
      } catch {
        // The next run drops the part of a line.
      }
      throw error;
    }
  }

  record(record: StateRecord): void {
    if (!this.writable) throw new Error("The state file is open for reading only.");
    this.append(JSON.stringify(record));
    this.counts.set(record.k, (this.counts.get(record.k) ?? 0) + 1);
    if (record.undone === true) {
      this.live.delete(record.k);
      this.order.delete(record.k);
    } else {
      this.live.delete(record.k);
      this.live.set(record.k, record);
      this.order.set(record.k, (this.sequence += 1));
    }
  }

  /** Appends without the read-only check: undo writes its lines to a log it opened with {@link read}. */
  appendUndone(key: string): void {
    this.append(JSON.stringify({ k: key, undone: true }));
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    this.live.delete(key);
    this.order.delete(key);
  }

  records(): Iterable<StateRecord> {
    return this.live.values();
  }

  get size(): number {
    return this.live.size;
  }
}

/** {@link StateLog.read}, or undefined when the file is not there or nothing was recorded in it. */
export function findLog(file: string): StateLog | undefined {
  return parse(file) === undefined ? undefined : StateLog.read(file);
}

/** The keys an earlier run wrote (either version). */
export function readState(file: string): Set<string> {
  const parsed = parse(file);
  if (parsed === undefined) return new Set();
  if (parsed.version === 1) return new Set(parsed.done);
  return new Set([...parsed.records.values()].filter((record) => record.undone !== true).map((record) => record.k));
}

/** Writes a version 1 state file (kept for library callers of 0.11.7). */
export function writeState(file: string, done: ReadonlySet<string>): void {
  writeWhole(file, `${JSON.stringify({ version: 1, done: [...done] })}\n`);
}
