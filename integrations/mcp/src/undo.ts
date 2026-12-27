/**
 * Takes back what `install` wrote. A file nobody changed since is put back byte for byte, or removed when the installer
 * made it. In a file that was changed since, only the installer's entry goes back to what it was: the later changes stay.
 * An entry that was itself changed since is left alone unless `changed: "undo"` says otherwise.
 */
import { existsSync, rmdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { leadsOutside, linkedTo, printable, projectRoot, read, targetOf, writeBackup, writeWhole } from "./files.js";
import type { Host } from "./index.js";
import { hostName, type InstallEnvironment, refuseRoot } from "./install.js";
import { alone, backupText, digest, entryAt, entryDigest, type Journal, journalFile, loadJournal, type RecordedEntry, type RecordedFile, restoreEntry, saveJournal, withoutEmptySections } from "./journal.js";
import { isEmptyAt, memberAt, readJson } from "./jsonc.js";
import { changedLines } from "./lines.js";

export interface UndoOptions {
  readonly hosts?: readonly Host[] | undefined;
  /** The files `install --project` wrote in the current directory, instead of the user's own. */
  readonly project?: boolean | undefined;
  readonly dryRun?: boolean | undefined;
  /** Files whose entry the person changed since and wants undone all the same. */
  readonly changed?: ReadonlySet<string> | undefined;
}

export interface UndoStep {
  readonly hosts: readonly Host[];
  readonly file?: string;
  /** Where that file really lies, when it is a link or lies in a linked folder. */
  readonly real?: string;
  /**
   * `restore`: put back as it was, `remove`: the installer made the file, `edit`: only the entry goes, `changed`: the
   * person changed the entry, `failed`: it cannot be done, `nothing`: it is undone already, `command`: a program's own
   * configuration, which `commands` takes the entry out of.
   */
  readonly action: "restore" | "remove" | "edit" | "changed" | "failed" | "nothing" | "command";
  /** The lines that change, without keys. */
  readonly lines?: readonly string[];
  readonly note?: string;
  readonly commands?: readonly (readonly string[])[];
  /** For an entry this installer had a program add: its name there. */
  readonly name?: string;
}

interface Planned {
  readonly step: UndoStep;
  readonly record: RecordedFile;
  readonly text?: string | undefined;
  readonly next?: string | undefined;
  /** The person's own change to the entry goes too: a backup keeps it. */
  readonly keep?: boolean;
  /** What stays recorded, when something does. */
  readonly rest?: RecordedFile | undefined;
}

const LOST = (file: string) => `The backup with the earlier entry, ${file}, is gone or was changed, so that entry cannot be put back. Nothing in this file was changed.`;
const CHANGED = "The entry was changed after it was written, so it was left as it is.";

function planFile(record: RecordedFile, options: UndoOptions): Planned {
  const { file } = record;
  const chosen = record.entries.filter((entry) => options.hosts === undefined || entry.hosts.some((host) => options.hosts?.includes(host)));
  const hosts = [...new Set(chosen.flatMap((entry) => entry.hosts))];
  const base = { hosts, file };
  const text = read(file);
  if (text === undefined) return { record, step: { ...base, action: "nothing", note: "The file is not there any more." } };
  const root = record.project === undefined ? undefined : projectRoot(record.project);
  if (root !== undefined && leadsOutside(root, file)) {
    const names = [...new Set(chosen.map((entry) => entry.place.path.at(-1) ?? ""))].join(", ");
    return { record, step: { ...base, action: "failed", note: `This path links to a file outside ${root}; nothing was changed. Remove any ${names} entry by hand.` } };
  }

  const about = { format: record.entries[0]?.place.format ?? "json", names: record.entries.flatMap((entry) => entry.place.path) };
  const before = backupText(record.backup);
  if (chosen.length === record.entries.length && record.whole && record.after === digest(text) && (record.created || before !== undefined)) {
    const next = record.created ? undefined : before;
    return { record, text, next, step: { ...base, action: record.created ? "remove" : "restore", lines: changedLines(text, next, about) } };
  }

  let next: string = text;
  let touched = false;
  let keep = false;
  const left: RecordedEntry[] = record.entries.filter((entry) => !chosen.includes(entry));
  for (const entry of chosen) {
    const now = entryDigest(next, entry.place);
    if (now === undefined) return { record, step: { ...base, action: "failed", note: `This file cannot be read as ${entry.place.format === "json" ? "JSON" : entry.place.format === "toml" ? "TOML" : "a list of patches"}, so it was left as it is.` } };
    const earlier = backupText(entry.backup);
    if (entry.had && earlier === undefined) return { record, step: { ...base, action: "failed", note: LOST(entry.backup?.file ?? "") } };
    if (now === (entry.had ? entryDigest(earlier, entry.place) : "")) continue;
    if (now !== entry.wrote && options.changed?.has(file) !== true) {
      return { record, step: { ...base, action: "changed", note: CHANGED } };
    }
    keep ||= now !== entry.wrote;
    const undone = restoreEntry(next, entry.place, earlier);
    if (undone === undefined || entryAt(undone, entry.place) !== entryAt(earlier, entry.place)) {
      return { record, step: { ...base, action: "failed", note: "The entry could not be taken out safely, so the file was left as it is." } };
    }
    // Without a backup there was no file, or no entry: the section around it is known from the first backup.
    next = entry.place.format === "json" && !entry.had ? withoutEmptySections(undone, entry.place.path, before) : undone;
    touched = true;
  }
  const rest = left.length === 0 ? undefined : { ...record, entries: left, whole: false, after: digest(next) };
  if (!touched) return { record, rest, step: { ...base, action: "nothing", note: "The entry is not there any more." } };
  const empty = record.created && left.length === 0 && (next.trim() === "" || isEmptyAt(next, []));
  return { record, rest, text, keep, next: empty ? undefined : next, step: { ...base, action: empty ? "remove" : "edit", lines: changedLines(text, empty ? undefined : next, about) } };
}

/** Claude Code keeps its own file: the entry there is taken out with its own command. */
function claudeCodeSteps(environment: InstallEnvironment, journal: Journal, options: UndoOptions): UndoStep[] {
  if (options.project === true || (options.hosts !== undefined && !options.hosts.includes("claude-code"))) return [];
  let servers: unknown;
  try {
    servers = memberAt(readJson(read(join(environment.home, ".claude.json")) ?? "{}"), ["mcpServers"]);
  } catch {
    return [];
  }
  const there = (name: string) => memberAt(servers, [name]) !== undefined;
  const recorded = journal.commands.filter((command) => command.host === "claude-code");
  if (recorded.length > 0) {
    return recorded.map(({ name, before }): UndoStep => {
      const earlier = before === undefined ? {} : { note: `The entry that was there before is kept in ${before}. To add it again after that: claude mcp add-json --scope user ${name} "$(cat '${before}')"` };
      if (!there(name)) return { hosts: ["claude-code"], action: "nothing", name, ...(before === undefined ? { note: "The entry is not there any more." } : earlier) };
      return { hosts: ["claude-code"], action: "command", name, ...earlier, commands: [["claude", "mcp", "remove", "--scope", "user", name]] };
    });
  }
  // Added by hand from the printed command: this installer cannot know, so it says how to take it out.
  if (!there("mirabase")) return [];
  return [{ hosts: ["claude-code"], action: "command", note: "Claude Code has a mirabase entry that this installer did not add itself. Remove it only if you no longer want it.", commands: [["claude", "mcp", "remove", "--scope", "user", "mirabase"]] }];
}

/** Plans the undo and, unless `dryRun`, does it for the files. The commands are for the caller to run after asking. */
export function undo(environment: InstallEnvironment, options: UndoOptions = {}): UndoStep[] {
  if (options.dryRun === true) return takeBack(environment, options);
  refuseRoot(environment);
  // Without a record there is nothing to change, and no folder to make for it.
  return existsSync(journalFile(environment)) ? alone(environment, () => takeBack(environment, options)) : takeBack(environment, options);
}

function takeBack(environment: InstallEnvironment, options: UndoOptions): UndoStep[] {
  const journal = loadJournal(environment);
  const mine = (record: RecordedFile) =>
    (options.project === true ? record.project === environment.cwd : record.project === undefined) &&
    record.entries.some((entry) => options.hosts === undefined || entry.hosts.some((host) => options.hosts?.includes(host)));
  const steps: UndoStep[] = [];
  for (const record of journal.files.filter(mine)) {
    let planned: Planned;
    const real = linkedTo(record.file, record.project ?? environment.home);
    try {
      planned = planFile(record, options);
      if (options.dryRun !== true) perform(environment, planned);
    } catch (error) {
      steps.push({ hosts: [...new Set(record.entries.flatMap((entry) => entry.hosts))], file: record.file, action: "failed", note: `Not undone: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    steps.push(real === undefined ? planned.step : { ...planned.step, real });
  }
  const commands = claudeCodeSteps(environment, journal, options);
  // The person took that entry out already: there is nothing left to remember.
  if (options.dryRun !== true) for (const step of commands) if (step.action === "nothing" && step.name !== undefined) forgetCommand(environment, "claude-code", step.name);
  return [...steps, ...commands];
}

function perform(environment: InstallEnvironment, { step, record, text, next, keep, rest }: Planned): void {
  if (step.action === "failed" || step.action === "changed" || step.action === "command") return;
  const root = record.project === undefined ? undefined : projectRoot(record.project);
  // Checked before the backup is made. With nothing to do, only the record goes.
  const target = step.action === "nothing" ? undefined : targetOf(record.file, root);
  if (keep === true && text !== undefined) writeBackup(record.file, text);
  if (step.action === "remove" && target !== undefined) {
    // Of a link, the file it leads to: the link was there before.
    rmSync(target);
    // Only folders the installer made, and only while they are empty.
    for (const folder of record.folders) {
      try {
        rmdirSync(folder);
      } catch {
        break;
      }
    }
  } else if (step.action === "edit" && next !== undefined) {
    writeWhole(record.file, next, undefined, root);
  } else if (step.action === "restore" && next !== undefined) {
    writeWhole(record.file, next, record.mode, root);
    // The file is the same as the backup again.
    if (record.backup?.made === true && existsSync(record.backup.file)) rmSync(record.backup.file);
  }
  const journal = loadJournal(environment);
  saveJournal(environment, { ...journal, files: journal.files.flatMap((item) => (item.file !== record.file ? [item] : rest === undefined ? [] : [rest])) });
}

/** Drops the record of a command once the entry it added is gone. */
export function forgetCommand(environment: InstallEnvironment, host: Host, name: string): void {
  alone(environment, () => {
    const journal = loadJournal(environment);
    saveJournal(environment, { ...journal, commands: journal.commands.filter((command) => command.host !== host || command.name !== name) });
  });
}

/** Folders with project files that `undo --project` could take back there. */
export function projectFolders(environment: InstallEnvironment): string[] {
  return [...new Set(loadJournal(environment).files.flatMap((record) => (record.project === undefined ? [] : [record.project])))];
}

const DONE: Record<UndoStep["action"], readonly [plan: string, done: string]> = {
  restore: ["will be put back as it was", "put back as it was"],
  remove: ["will be removed (the installer made it)", "removed"],
  edit: ["the entry will be taken back; your later changes stay", "entry taken back"],
  changed: ["left as it is", "left as it is"],
  failed: ["not possible", "not undone"],
  nothing: ["nothing to undo", "nothing to undo"],
  command: ["remove the entry with this command", "remove the entry with this command"],
};

/** The file of a step, and where it really lies. */
export function where({ file, real }: { readonly file?: string; readonly real?: string }): string {
  return file === undefined ? "" : `  ${printable(file)}${real === undefined ? "" : ` -> ${printable(real)}`}`;
}

export function describeUndo(step: UndoStep, done = false): string {
  const lines = [`  ${step.hosts.map(hostName).join(", ")}: ${DONE[step.action][done ? 1 : 0]}${where(step)}`];
  if (step.note !== undefined) lines.push(`    ${printable(step.note)}`);
  if (!done) lines.push(...(step.lines ?? []).map((line) => `    ${line.startsWith("line ") ? line : `  ${line}`}`));
  for (const command of step.commands ?? []) lines.push(`      ${command.join(" ")}`);
  return lines.join("\n");
}

