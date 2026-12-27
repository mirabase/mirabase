/**
 * What the installer changed, so that `undo` can take it back. One private file, `~/.config/mirabase/connections.json`
 * (`%APPDATA%\mirabase` on Windows): for each configuration file, the places written, a digest of what was written
 * there, and the backup that has what was there before. It holds no key and no text of a configuration file.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { readCordis, restoreCordis } from "./cordis.js";
import { missingFolders, projectRoot, Refused, read, targetOf, writeBackup, writeWhole } from "./files.js";
import type { Host } from "./index.js";
import type { InstallEnvironment } from "./install.js";
import { canonicalJson, copyMember, isEmptyAt, memberAt, readJson, removeMember, setMember } from "./jsonc.js";
import { readToml, restoreToml } from "./toml.js";

/** One entry in a file: a member of a JSON file, a server's table in Codex's file, or the block in a dsh patch file. */
export interface Place {
  readonly format: "json" | "toml" | "cordis";
  /** The members from the root of a JSON file; the server's name in the others. */
  readonly path: readonly string[];
  /** In JSON, when `path` is a list: the item with this `id`. */
  readonly id?: string | undefined;
}

interface Backup {
  readonly file: string;
  readonly digest: string;
  /** Made for this record, rather than found with the same text. */
  readonly made: boolean;
}

export interface RecordedEntry {
  /** VS Code and GitHub Copilot CLI share a file, and an entry. */
  readonly hosts: readonly Host[];
  readonly place: Place;
  /** A digest of the entry as it was written, or "" when the entry was taken out. */
  readonly wrote: string;
  /** Whether there was one before, and the file that still has it. */
  readonly had: boolean;
  readonly backup?: Backup | undefined;
}

export interface RecordedFile {
  readonly file: string;
  /** With `--project`: the folder it was run in. */
  readonly project?: string | undefined;
  /** The file was not there before, nor were these folders. */
  readonly created: boolean;
  readonly folders: readonly string[];
  /** A digest of the whole file as it was left. */
  readonly after: string;
  /** Nobody else changed the file between the runs, so the first backup is the file as it was. */
  readonly whole: boolean;
  readonly backup?: Backup | undefined;
  readonly mode?: number | undefined;
  readonly entries: readonly RecordedEntry[];
}

/** An entry a program of the host keeps itself (Claude Code), added by running that program. */
export interface RecordedCommand {
  readonly host: Host;
  readonly name: string;
  /** The private file that keeps the entry which was there before. */
  readonly before?: string | undefined;
}

export interface Journal {
  readonly version: 1;
  readonly files: readonly RecordedFile[];
  readonly commands: readonly RecordedCommand[];
}

const EMPTY: Journal = { version: 1, files: [], commands: [] };

export function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function journalFile({ home, platform, env }: InstallEnvironment): string {
  const folder = platform === "win32" ? (env.APPDATA || join(home, "AppData", "Roaming")) : env.XDG_CONFIG_HOME || join(home, ".config");
  return join(folder, "mirabase", "connections.json");
}

export function loadJournal(environment: InstallEnvironment): Journal {
  const file = journalFile(environment);
  const text = read(file);
  if (text === undefined) return EMPTY;
  const value = readJson(text) as Partial<Journal> | undefined;
  if (value?.version !== 1 || !Array.isArray(value.files) || !Array.isArray(value.commands)) {
    throw new Refused(`The record of earlier changes, ${file}, cannot be read. Move it away and run this again; undo then knows only what is written after that.`);
  }
  return value as Journal;
}

export function saveJournal(environment: InstallEnvironment, journal: Journal): void {
  const file = journalFile(environment);
  if (journal.files.length === 0 && journal.commands.length === 0) {
    if (existsSync(file)) rmSync(file);
    return;
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeWhole(file, `${JSON.stringify(journal, null, 2)}\n`, 0o600);
}

const PAUSE = new Int32Array(new SharedArrayBuffer(4));
const PATIENCE_MS = 10_000;
let held: string | undefined;

/** Whether the run that made this lock is over. */
function abandoned(lock: string): boolean {
  try {
    const pid = Number(read(lock));
    // Just made, and not written to yet.
    if (!Number.isInteger(pid) || pid <= 0) return Date.now() - statSync(lock).mtimeMs > PATIENCE_MS;
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** Does `work` while no other run of this installer changes a file or the record: two at once would lose one's record. */
export function alone<T>(environment: InstallEnvironment, work: () => T): T {
  const lock = `${journalFile(environment)}.lock`;
  if (held === lock) return work();
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  for (const start = Date.now(); ; Atomics.wait(PAUSE, 0, 0, 20)) {
    try {
      writeFileSync(lock, String(process.pid), { mode: 0o600, flag: "wx" });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (abandoned(lock)) rmSync(lock, { force: true });
    else if (Date.now() - start > PATIENCE_MS) throw new Refused(`Another run of this installer is at work. If there is none, delete ${lock} and run this again`);
  }
  held = lock;
  try {
    return work();
  } finally {
    held = undefined;
    rmSync(lock, { force: true });
  }
}

/** The path of the entry in this file: for an item of a list, its position there, or the one after the last. */
function pathIn(root: unknown, { path, id }: Place): readonly string[] {
  if (id === undefined) return path;
  const list = memberAt(root, path);
  const index = Array.isArray(list) ? list.findIndex((item: unknown) => memberAt(item, ["id"]) === id) : 0;
  return [...path, String(index < 0 ? (list as unknown[]).length : index)];
}

/** The entry as text that is the same however the file is formatted: "" when there is none, undefined when the file cannot be read. */
export function entryAt(text: string | undefined, place: Place): string | undefined {
  const { format, path } = place;
  if (text === undefined) return "";
  if (format === "toml") return readToml(text, path[0] as string);
  if (format === "cordis") return readCordis(text, path[0] as string);
  const root = readJson(text);
  if (root === undefined) return undefined;
  const value = memberAt(root, pathIn(root, place));
  return value === undefined ? "" : canonicalJson(value);
}

export function entryDigest(text: string | undefined, place: Place): string | undefined {
  const entry = entryAt(text, place);
  return entry === undefined || entry === "" ? entry : digest(entry);
}

const samePlace = (a: Place, b: Place) => a.format === b.format && a.id === b.id && a.path.length === b.path.length && a.path.every((part, index) => part === b.path[index]);

/** Whether the entry is one this installer wrote and nobody changed since. */
export function isOwn(journal: Journal, file: string, text: string | undefined, place: Place): boolean {
  const entry = journal.files.find((item) => item.file === file)?.entries.find((item) => samePlace(item.place, place));
  return entry !== undefined && entry.wrote !== "" && entry.wrote === entryDigest(text, place);
}

export interface Change {
  readonly host: Host;
  readonly file: string;
  readonly before: string | undefined;
  readonly after: string;
  readonly places: readonly Place[];
  readonly project?: string | undefined;
  /** The new text holds a key: the file becomes private. */
  readonly secret: boolean;
}

/** Records the change, then makes it: a run that stops in between leaves a record that undo finds nothing to do for. */
export function makeChange(environment: InstallEnvironment, change: Change): void {
  alone(environment, () => changeFile(environment, change));
}

function changeFile(environment: InstallEnvironment, change: Change): void {
  const { host, file, before, after, places } = change;
  const root = change.project === undefined ? undefined : projectRoot(change.project);
  const target = targetOf(file, root);
  if (read(file) !== before) throw new Error("the file changed while the installer ran, so it was left as it is. Run this again");
  const journal = loadJournal(environment);
  const old = before === undefined ? undefined : journal.files.find((item) => item.file === file);
  const untouched = old !== undefined && before !== undefined && old.after === digest(before);
  let fresh: Backup | undefined;
  // A file as this installer left it is covered by the backup of the first run.
  if (before !== undefined && !(untouched && old.whole)) {
    const { backup, made } = writeBackup(file, before);
    fresh = { file: backup, digest: digest(before), made };
  }
  const entries = [...(old?.entries ?? [])];
  for (const place of places) {
    const was = entryDigest(before, place);
    const wrote = entryDigest(after, place) ?? "";
    const index = entries.findIndex((entry) => samePlace(entry.place, place));
    const known = entries[index];
    // Undo goes back to before the first run, also when the person changed the entry between two runs. One that was
    // taken out or put in by hand since then starts anew.
    if (known !== undefined && (known.wrote === was || (known.wrote !== "" && was !== ""))) entries[index] = { ...known, hosts: [...new Set([...known.hosts, host])], wrote };
    else if (was !== wrote) {
      const had = was !== "";
      const entry: RecordedEntry = { hosts: [host], place, wrote, had, ...(had ? { backup: fresh ?? old?.backup } : {}) };
      if (known === undefined) entries.push(entry);
      else entries[index] = entry;
    }
  }
  const existing = before !== undefined && existsSync(file) ? statSync(file).mode & 0o777 : undefined;
  const record: RecordedFile = {
    file,
    ...(change.project === undefined ? {} : { project: change.project }),
    created: old?.created ?? before === undefined,
    folders: old?.folders ?? (before === undefined ? missingFolders(target) : []),
    after: digest(after),
    whole: old === undefined || (untouched && old.whole),
    backup: old === undefined ? fresh : old.backup,
    mode: old === undefined ? existing : old.mode,
    entries,
  };
  let recorded = false;
  try {
    saveJournal(environment, { ...journal, files: [...journal.files.filter((item) => item.file !== file), record] });
    recorded = true;
    writeWhole(file, after, existing === undefined ? 0o600 : existing & (change.secret ? 0o600 : 0o777), root);
  } catch (error) {
    // Nothing was changed, so nothing is recorded and no backup is left.
    if (fresh?.made === true) rmSync(fresh.file, { force: true });
    if (recorded) saveJournal(environment, journal);
    throw error;
  }
}

/** A second host that uses an entry written for another one. */
export function recordHost(environment: InstallEnvironment, file: string, place: Place, host: Host): void {
  if (existsSync(journalFile(environment))) alone(environment, () => addHost(environment, file, place, host));
}

function addHost(environment: InstallEnvironment, file: string, place: Place, host: Host): void {
  const journal = loadJournal(environment);
  const isIt = (item: RecordedFile, entry: RecordedEntry) => item.file === file && samePlace(entry.place, place) && !entry.hosts.includes(host);
  if (!journal.files.some((item) => item.entries.some((entry) => isIt(item, entry)))) return;
  const files = journal.files.map((item) => ({ ...item, entries: item.entries.map((entry) => (isIt(item, entry) ? { ...entry, hosts: [...entry.hosts, host] } : entry)) }));
  saveJournal(environment, { ...journal, files });
}

/** Records that a program of the host is about to add an entry, and keeps the one it replaces. Returns where it is kept. */
export function recordCommand(environment: InstallEnvironment, host: Host, name: string, earlier: unknown): string | undefined {
  return alone(environment, () => addCommand(environment, host, name, earlier));
}

function addCommand(environment: InstallEnvironment, host: Host, name: string, earlier: unknown): string | undefined {
  const journal = loadJournal(environment);
  const known = journal.commands.find((item) => item.host === host && item.name === name);
  if (known !== undefined) return known.before;
  let before: string | undefined;
  if (earlier !== undefined) {
    const text = `${JSON.stringify(earlier)}\n`;
    const folder = dirname(journalFile(environment));
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    before = writeBackup(join(folder, `${host}-${name.replace(/[^\w-]/gu, "_")}.json`), text).backup;
  }
  saveJournal(environment, { ...journal, commands: [...journal.commands, { host, name, ...(before === undefined ? {} : { before }) }] });
  return before;
}

export function backupText(backup: Backup | undefined): string | undefined {
  if (backup === undefined) return undefined;
  const text = read(backup.file);
  return text !== undefined && digest(text) === backup.digest ? text : undefined;
}

/** The text with one entry as it was in `before`; without it when it was not there. The rest of the file stays. */
export function restoreEntry(text: string, place: Place, before: string | undefined): string | undefined {
  const { format, path, id } = place;
  if (format === "toml") return restoreToml(text, path[0] as string, before);
  if (format === "cordis") return restoreCordis(text, path[0] as string, before);
  const own = pathIn(readJson(text), place);
  const source = before === undefined ? undefined : pathIn(readJson(before), place);
  if (before === undefined || source === undefined || memberAt(readJson(before), source) === undefined) return removeMember(text, own);
  // The list itself went when its last item did.
  const base = id !== undefined && memberAt(readJson(text), path) === undefined ? setMember(text, path, []) : text;
  return base === undefined ? undefined : copyMember(base, own, before, source);
}

/** Takes out the objects around the entry that are empty now and were not there before. */
export function withoutEmptySections(text: string, path: readonly string[], before: string | undefined): string {
  let out = text;
  for (let length = path.length - 1; length > 0; length -= 1) {
    const section = path.slice(0, length);
    if (before !== undefined && memberAt(readJson(before), section) !== undefined) break;
    if (!isEmptyAt(out, section)) break;
    out = removeMember(out, section) ?? out;
  }
  return out;
}
