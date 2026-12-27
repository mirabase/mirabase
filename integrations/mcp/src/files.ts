/** Reading and writing the configuration files: whole files, private backups, and links to a file kept elsewhere. */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, sep } from "node:path";

/** Why nothing is done, in words for the person: no usage text follows it. */
export class Refused extends Error {}

/** The text of a file, or undefined when it is not there. A file in another encoding is refused: it would not survive. */
export function read(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file));
  } catch (error) {
    if (error instanceof TypeError) throw new Error("it is not UTF-8 text");
    throw error;
  }
}

/**
 * The path without links, as the system finds it. Outside Windows, Node's own version reads `linked/..` as the folder
 * the link is in, and the system as the one above the folder it leads to.
 */
const realPath = process.platform === "win32" ? realpathSync : realpathSync.native;

/** Whether there is a link at this path, also one that leads nowhere. */
function isLink(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
}

/**
 * Where `file` really lies when it, or a folder above it, is a link, as people keep their settings in a folder of
 * dotfiles. The file and the folders need not be there yet.
 */
export function realFile(file: string, links = 0): string {
  if (existsSync(file)) return realPath(file);
  if (links > 20) throw new Error(`${file} is a link that leads in a circle`);
  let link: string | undefined;
  try {
    if (isLink(file)) {
      const leads = readlinkSync(file);
      link = isAbsolute(leads) ? leads : `${realPath(dirname(file))}${sep}${leads}`;
    }
  } catch {
    // Not there at all.
  }
  if (link !== undefined) return realFile(link, links + 1);
  return dirname(file) === file ? file : join(realFile(dirname(file), links), basename(file));
}

function repositoryAbove(start: string): string | undefined {
  for (let folder = start; ; folder = dirname(folder)) {
    if (existsSync(join(folder, ".git"))) return folder;
    if (folder === dirname(folder)) return undefined;
  }
}

/** The folder of the Git repository `file` lies in, or undefined. */
export function repositoryOf(file: string): string | undefined {
  return repositoryAbove(dirname(realFile(file)));
}

/** Where the files of the project in `folder` may lie: in the Git repository it is in, or else in the folder itself. */
export function projectRoot(folder: string): string {
  const real = realPath(folder);
  return repositoryAbove(real) ?? real;
}

const within = (root: string, file: string) => file.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

/** Whether `file` really lies outside `root`, or the folder it is named in does. */
export function leadsOutside(root: string, file: string): boolean {
  return !within(root, realFile(file)) || !within(root, join(realFile(dirname(file)), basename(file)));
}

/** Where `file` really lies. With `root`, a file outside it is refused. */
export function targetOf(file: string, root?: string): string {
  if (root !== undefined && leadsOutside(root, file)) throw new Error(`${file} leads outside ${root}`);
  return realFile(file);
}

/**
 * Where `file` really lies when it is a link or lies in a folder that is one. Undefined when it is not, or when the link
 * is above `folder`, the home directory or the project, or at the root of the file system, like /tmp on macOS.
 */
export function linkedTo(file: string, folder: string): string | undefined {
  try {
    const { root } = parse(file);
    const base = within(folder, file) ? folder : join(root, relative(root, file).split(sep)[0] ?? "");
    const real = realFile(file);
    return real === join(realFile(base), relative(base, file)) ? undefined : real;
  } catch {
    return undefined;
  }
}

/** A path or a message for the terminal: a character that would act on it stands as `?`. */
export function printable(text: string): string {
  return text.replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, "?");
}

/**
 * Where a copy of `text`, the file as it is now, goes: `<file>.mirabase-backup`, then `-2` and so on. A backup is never
 * written over, so the first one keeps the file as it was before the first run; one with this text already is used again.
 * A name that is a link is passed over: the copy stays beside the file.
 */
export function backupOf(file: string, text: string): string {
  const first = `${file}.mirabase-backup`;
  for (let number = 1; ; number += 1) {
    const backup = number === 1 ? first : `${first}-${String(number)}`;
    if (!isLink(backup) && (read(backup) ?? text) === text) return backup;
  }
}

/** Writes the backup, readable by its owner only, since the text it keeps may hold a key. Says whether it is new. */
export function writeBackup(file: string, text: string): { backup: string; made: boolean } {
  const backup = backupOf(file, text);
  const made = !existsSync(backup);
  if (made) writeFileSync(backup, text, { mode: 0o600, flag: "wx" });
  chmodSync(backup, statSync(backup).mode & 0o600);
  return { backup, made };
}

/** The folders above `file` that are not there yet, the innermost first. */
export function missingFolders(file: string): string[] {
  const missing: string[] = [];
  for (let folder = dirname(file); !existsSync(folder) && folder !== dirname(folder); folder = dirname(folder)) missing.push(folder);
  return missing;
}

/**
 * Written beside the file and moved into place, so a host reading it never sees half a file. A new file is private. With
 * `root`, nothing is written outside that folder, also when a link changes meanwhile.
 */
export function writeWhole(file: string, text: string, mode?: number, root?: string): void {
  const target = targetOf(file, root);
  const folder = dirname(target);
  const check = () => {
    if (root !== undefined && realPath(folder) !== folder) throw new Error(`${folder} changed while the installer ran`);
  };
  mkdirSync(folder, { recursive: true });
  check();
  const temporary = `${target}.mirabase-${String(process.pid)}.tmp`;
  const wanted = mode ?? (existsSync(target) ? statSync(target).mode & 0o777 : 0o600);
  try {
    writeFileSync(temporary, text, { mode: wanted, flag: "wx" });
    chmodSync(temporary, wanted);
    check();
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
