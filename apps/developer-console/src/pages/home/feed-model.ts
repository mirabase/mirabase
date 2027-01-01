/**
 * Home's Just changed: what changed in the Space, folded into rows, and which row stands in which place. Pure: Home
 * gives the lists it has read.
 *
 * - files: added or changed; files added to the same folder within an hour are one row;
 * - memories: a new one, or one that took the place of another (`supersedes`).
 * What agents did without changing anything is not here: Activity has it.
 * The Cloud API does not say who changed a file; the local edition does (`actors`).
 */
import { localeOf, type Language } from "../../i18n.ts"
import { isReplacedMemory, type Entry, type Memory } from "../../space-data.ts"
import { fileName, shownPath } from "../../x/paths.ts"

/** The places on Home. They never move; what stands in them does. */
export const PLACES = 8
/** Files added to one folder within this time of each other are one row. */
export const FOLD_MS = 3_600_000
/** A file whose current version was written this soon after it was created was added, not changed. */
const ADDED_MS = 60_000

/** `key` stays the same while a row grows (one more file in the folder) or its file changes again. */
export type FeedRow =
  | { readonly type: "file"; readonly key: string; readonly at: string; readonly entry: Entry; readonly what: "added" | "changed"; readonly actor: string | undefined }
  | { readonly type: "files"; readonly key: string; readonly at: string; readonly folder: string; readonly entries: readonly Entry[]; readonly actor: string | undefined }
  | { readonly type: "memory"; readonly key: string; readonly at: string; readonly memory: Memory; readonly was: string | undefined; readonly from: { readonly entryId: string; readonly name: string | undefined } | "conversation" | undefined }

export type FeedInput = {
  readonly spaceId: string
  readonly entries: readonly Entry[]
  /** Memories in effect (candidates and confirmed). */
  readonly memories: readonly Memory[]
  /** Replaced memories, for the old text of `was <old>`. */
  readonly superseded: readonly Memory[]
  /** Local edition: who last changed a file, by entry id. `undefined` in Cloud. */
  readonly actors: ReadonlyMap<string, string> | undefined
}

/** The folder of a path, with its closing slash (`meetings/`); the root is `/`. */
export function folderOfPath(path: string): string {
  const shown = shownPath(path)
  const cut = shown.lastIndexOf("/")
  return cut < 0 ? "/" : shown.slice(0, cut + 1)
}

/** When a file's current version was written, and whether that made the file or changed it. */
export function fileEvent(entry: Entry): { readonly at: string; readonly what: "added" | "changed" } {
  const at = entry.file?.modified_at ?? entry.created_at
  const what = Date.parse(at) - Date.parse(entry.created_at) < ADDED_MS ? "added" : "changed"
  return { at, what }
}

function fileRows(input: FeedInput): FeedRow[] {
  const events = input.entries
    .filter((entry) => entry.space_id === input.spaceId)
    .map((entry) => ({ entry, ...fileEvent(entry) }))
    .filter((event) => !Number.isNaN(Date.parse(event.at)))
    .sort((a, b) => b.at.localeCompare(a.at))
  const rows: FeedRow[] = []
  // Newest first: a run of files added to one folder, each within an hour of the one before, is one row.
  const open = new Map<string, { at: string; last: number; folder: string; entries: Entry[] }>()
  const close = (folder: string) => {
    const run = open.get(folder)
    open.delete(folder)
    if (run === undefined) return
    // Named by the oldest of the run: the newer ones that join it leave the row where it is.
    const oldest = run.entries.at(-1)
    if (oldest === undefined) return
    const key = `file:${oldest.id}`
    if (run.entries.length === 1) {
      rows.push({ type: "file", key, at: run.at, entry: oldest, what: "added", actor: input.actors?.get(oldest.id) })
      return
    }
    const actors = new Set(run.entries.map((entry) => input.actors?.get(entry.id)))
    rows.push({ type: "files", key, at: run.at, folder, entries: run.entries, actor: actors.size === 1 ? [...actors][0] : undefined })
  }
  for (const event of events) {
    const path = event.entry.file?.path
    if (event.what === "changed" || path === undefined) {
      rows.push({ type: "file", key: `file:${event.entry.id}`, at: event.at, entry: event.entry, what: event.what, actor: input.actors?.get(event.entry.id) })
      continue
    }
    const folder = folderOfPath(path)
    const time = Date.parse(event.at)
    const run = open.get(folder)
    if (run !== undefined && run.last - time <= FOLD_MS) {
      run.entries.push(event.entry)
      run.last = time
      continue
    }
    close(folder)
    open.set(folder, { at: event.at, last: time, folder, entries: [event.entry] })
  }
  for (const folder of [...open.keys()]) close(folder)
  return rows
}

function memoryRows(input: FeedInput): FeedRow[] {
  const old = new Map<string, string>()
  for (const memory of [...input.superseded, ...input.memories]) old.set(memory.id, memory.text)
  const names = new Map<string, string>()
  for (const entry of input.entries) names.set(entry.id, entry.file === null ? entry.title : fileName(entry.file.path))
  return input.memories
    // A value that has been replaced is the `was` of the one that replaced it, not a row.
    .filter((memory) => (memory.space_id === undefined || memory.space_id === input.spaceId) && !isReplacedMemory(memory) && memory.replaced_by === undefined)
    .filter((memory) => !Number.isNaN(Date.parse(memory.created_at)))
    .map((memory): FeedRow => ({
      type: "memory", key: `memory:${memory.id}`, at: memory.created_at, memory,
      was: memory.supersedes === undefined ? undefined : old.get(memory.supersedes),
      from: memory.origin === "conversation" ? "conversation" : memory.entry_id === undefined ? undefined : { entryId: memory.entry_id, name: names.get(memory.entry_id) },
    }))
}

/** Every change the lists tell of, newest first. */
export function feedRows(input: FeedInput): readonly FeedRow[] {
  const order: Readonly<Record<FeedRow["type"], number>> = { file: 0, files: 0, memory: 1 }
  return [...fileRows(input), ...memoryRows(input)]
    .sort((a, b) => b.at.localeCompare(a.at) || order[a.type] - order[b.type] || a.key.localeCompare(b.key))
}

// ---- The places ----

export type Place = FeedRow | undefined

/** What a row says, so that the same row read again is not a change. */
function saying(row: FeedRow): string {
  if (row.type === "memory") return JSON.stringify([row.at, row.memory.text, row.memory.status, row.was, row.from])
  if (row.type === "file") return JSON.stringify([row.at, row.what, row.entry.title, row.entry.file?.path, row.entry.knowledge.state, row.actor])
  return JSON.stringify([row.at, row.entries.length, row.folder, foldedStates(row.entries), row.actor])
}

/** Whether `next` is the thing of `row` again: the same record, or the memory that took the place of that one. */
export function follows(row: Place, next: Place): boolean {
  if (row === undefined || next === undefined) return false
  return row.key === next.key || (row.type === "memory" && next.type === "memory" && next.memory.supersedes === row.memory.id)
}

/** The first drawing: the newest rows, newest first. */
export function firstPlaces(rows: readonly FeedRow[]): readonly Place[] {
  return Array.from({ length: PLACES }, (_, at) => rows[at])
}

/**
 * The next single step from what stands to what `rows` (newest first) say, or `undefined` when nothing is left to do.
 * A row that changed changes in its place; a new one takes the place of the oldest; one that is gone leaves its place
 * empty. A place that is `held` (under the pointer or the focus) is left alone, so a step may have to wait.
 */
export function nextStep(places: readonly Place[], rows: readonly FeedRow[], held: (at: number) => boolean): { readonly at: number; readonly places: readonly Place[] } | undefined {
  const wanted = new Map(rows.slice(0, places.length).map((row) => [row.key, row]))
  const put = (at: number, row: Place) => ({ at, places: places.map((old, n) => (n === at ? row : old)) })
  for (const [at, old] of places.entries()) {
    const now = old === undefined ? undefined : wanted.get(old.key)
    if (old !== undefined && now !== undefined && !held(at) && saying(old) !== saying(now)) return put(at, now)
  }
  const standing = new Set(places.map((row) => row?.key))
  const next = [...wanted.values()].findLast((row) => !standing.has(row.key))
  // A memory that took the place of another takes its place here too.
  const old = next === undefined ? -1 : places.findIndex((row) => follows(row, next))
  if (old >= 0) return held(old) ? undefined : put(old, next)
  const [free] = places.flatMap((row, at) => (held(at) || (row !== undefined && wanted.has(row.key)) || (row === undefined && next === undefined) ? [] : [{ at, age: row?.at ?? "" }]))
    .sort((a, b) => a.age.localeCompare(b.age))
  return free === undefined ? undefined : put(free.at, next)
}

/**
 * All steps at once, for a page opened again: what still stands keeps its place, and what came since takes the places
 * of what is gone or oldest. Where nothing stood yet it is the first drawing.
 */
export function caughtUp(places: readonly Place[], rows: readonly FeedRow[], held: (at: number) => boolean): readonly Place[] {
  if (places.every((row) => row === undefined)) return firstPlaces(rows)
  let now = places
  // A place changes twice at most: its row is brought up to date, or it leaves for another one.
  for (let steps = 0; steps < places.length * 2; steps += 1) {
    const step = nextStep(now, rows, held)
    if (step === undefined) break
    now = step.places
  }
  return now
}

/**
 * The part of a text that a newer one changed: what both begin and end with, and the two middles, cut at whole words.
 * `undefined` when hardly anything is the same: then the two are read whole.
 */
export function changedPart(old: string, now: string): { readonly before: string; readonly was: string; readonly is: string; readonly after: string } | undefined {
  // A word, or one character of a script that does not space its words.
  const split = (text: string): string[] => text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]|[\p{L}\p{N}](?:[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\s]*[\p{L}\p{N}%])?|\s+|[^\s]/gu) ?? []
  const a = split(old)
  const b = split(now)
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1
  const [was, is] = [a.slice(head, a.length - tail).join(""), b.slice(head, b.length - tail).join("")]
  if (was.trim() === "" || is.trim() === "" || is.length > now.length * 0.6) return undefined
  return { before: b.slice(0, head).join(""), was, is, after: b.slice(b.length - tail).join("") }
}

/** The states of the files of a folded row: how many are ready, still processing, failed. */
export function foldedStates(entries: readonly Entry[]): { readonly ready: number; readonly processing: number; readonly failed: number } {
  let ready = 0
  let failed = 0
  for (const entry of entries) {
    if (entry.knowledge.state === "indexed") ready += 1
    else if (entry.knowledge.state === "failed") failed += 1
  }
  return { ready, failed, processing: entries.length - ready - failed }
}

/** A moment with its weekday, `Fri, Dec 18, 17:40`. */
export function momentText(at: string, now: Date, language: Language): string {
  const date = new Date(at)
  return date.toLocaleString(localeOf(language), {
    weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  })
}
