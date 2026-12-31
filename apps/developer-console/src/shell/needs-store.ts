/**
 * What needs a person, in every Space they can read: files that failed and memories to review. One read for the
 * sidebar badges, the Space switcher's counts, Home's Needs you and the `To review` chips, so a number is the same
 * wherever it stands. It is read again when a verb ran (the registry), when the held decisions were sent (the frame),
 * when Home opens or its Retry is pressed, and when the tab comes back into view after a minute (`refreshNeeds`).
 *
 * The lists of every Space hold one page. When there is more, what the Space in view needs may be on a later page, so
 * its own two lists are read as well (`viewNeeds`): another Space with a hundred failures hides nothing here.
 */
import { useEffect, useSyncExternalStore } from "react"

import type { Api, Page } from "../api.ts"
import type { Entry, Memory } from "../space-data.ts"
import { tallyOf, type Tally } from "../tally.ts"

export type NeedsApi = Pick<Api, "entriesEverywhere" | "memoriesEverywhere"> & Partial<Pick<Api, "findEntries" | "findMemories">>

export type Needs = {
  /** Failed files of every Space, newest first as the API lists them; each carries its `space_id`. */
  readonly failed: readonly Entry[]
  /** Memories to review of every Space. */
  readonly review: readonly Memory[]
  /** A pending or unavailable list can contain the last known rows for this account. */
  readonly failedPending?: boolean
  readonly reviewPending?: boolean
  readonly failedUnavailable?: boolean
  readonly reviewUnavailable?: boolean
  /** True only when both current lists arrived and neither has another page. */
  readonly complete: boolean
  /** The Space whose own lists were read to the end, when those of every Space were not. */
  readonly wholeSpace?: string | undefined
}

/** Whether the counts of a Space are exact. */
export const wholeIn = (all: Needs, spaceId: string): boolean => all.complete || all.wholeSpace === spaceId

/** A tab that comes back into view shows counts at most this old: an agent may have saved something meanwhile. */
export const NEEDS_FRESH_MS = 60_000

let needs: Needs | undefined
let source: NeedsApi | undefined
let reading: symbol | undefined
let stale = false
/** At least one list could not be read. */
let broken = false
let readAt = 0
let visitedHome = false
let due: ReturnType<typeof setTimeout> | undefined
let watching = false
/** The Space in view, and what was read of it alone. */
let inView: string | undefined
let own: { readonly spaceId: string; readonly failed: Page<Entry>; readonly review: Page<Memory> } | undefined
let readingOwn: symbol | undefined
const listeners = new Set<() => void>()

function tell(): void {
  for (const listener of listeners) listener()
}

async function readPage<T>(fetch: () => Promise<Page<T>>): Promise<Page<T> | null> {
  try { return await fetch() } catch { return null }
}

/** What every Space needs, with the lists of the Space in view in place of its part of them. */
function withOwn(all: Needs): Needs {
  if (own === undefined || own.spaceId !== inView || all.complete) return all
  const { spaceId, failed, review } = own
  const merge = <T extends { readonly id: string; readonly space_id?: string | undefined }>(mine: readonly T[], every: readonly T[]): readonly T[] => [...mine, ...every.filter((item) => item.space_id !== spaceId)]
  return {
    ...all, failed: merge(failed.data, all.failed), review: merge(review.data, all.review),
    wholeSpace: failed.next_cursor === undefined && review.next_cursor === undefined ? spaceId : undefined,
  }
}

/** Reads the lists of the Space in view when those of every Space have more pages. */
async function readOwn(): Promise<void> {
  const spaceId = inView
  const api = source
  if (spaceId === undefined || api?.findEntries === undefined || api.findMemories === undefined || needs === undefined || needs.complete || needs.failedPending === true || needs.reviewPending === true || broken) return
  const turn = Symbol()
  readingOwn = turn
  const [failed, review] = await Promise.all([
    readPage(() => api.findEntries?.(spaceId, { state: "failed" }) ?? Promise.reject(new Error("not read"))),
    readPage(() => api.findMemories?.(spaceId, { status: "candidate" }) ?? Promise.reject(new Error("not read"))),
  ])
  if (readingOwn !== turn || source !== api || failed === null || review === null) return
  own = { spaceId, failed, review }
  if (needs !== undefined) needs = withOwn(needs)
  tell()
}

/** The Space in view: its counts are exact even when another Space fills the page read of every Space. */
export function viewNeeds(spaceId: string | undefined): void {
  if (inView === spaceId) return
  inView = spaceId
  void readOwn()
}

async function read(api: NeedsApi): Promise<Needs | undefined> {
  if (source !== api) {
    if (source !== undefined) resetNeeds()
    source = api
  }
  if (reading !== undefined && !broken) { stale = true; return needs }
  // A retry must not queue behind the other, still-pending half of a failed read.
  stale = false
  if (broken) {
    broken = false
    if (needs !== undefined) needs = {
      ...needs, failedPending: true, reviewPending: true, failedUnavailable: false, reviewUnavailable: false, complete: false,
    }
    tell()
  }
  // A reset may reuse this API for another account before either response arrives.
  const turn = Symbol()
  reading = turn
  readAt = Date.now()
  const previous = needs
  const settled = previous !== undefined && !previous.failedPending && !previous.reviewPending
    && !previous.failedUnavailable && !previous.reviewUnavailable
  // Undefined while waiting, null on failure. Publish the other list as soon as it arrives.
  let failed: Page<Entry> | null | undefined
  let review: Page<Memory> | null | undefined
  function publish(): void {
    if (reading !== turn) return
    // A routine refresh over two settled lists lands as one: exact counts must not turn into "3+" while it runs.
    const waiting = failed === undefined || review === undefined
    if (waiting && failed !== null && review !== null && settled) return
    broken = failed === null || review === null
    if (failed || review || previous) {
      needs = withOwn({
        failed: failed?.data ?? previous?.failed ?? [],
        review: review?.data ?? previous?.review ?? [],
        failedPending: failed === undefined,
        reviewPending: review === undefined,
        failedUnavailable: failed === null,
        reviewUnavailable: review === null,
        complete: failed != null && review != null && failed.next_cursor === undefined && review.next_cursor === undefined,
      })
    }
    tell()
  }
  await Promise.all([
    readPage(() => api.entriesEverywhere({ state: "failed" })).then((page) => { failed = page; publish() }),
    readPage(() => api.memoriesEverywhere({ status: "candidate" })).then((page) => { review = page; publish() }),
  ])
  if (reading !== turn) return undefined
  reading = undefined
  if (stale) { stale = false; void read(api) } else await readOwn()
  return needs
}

/**
 * Reads the needs again: after a verb ran, after an upload finished, on Retry. Several calls at one moment (the verb
 * and the frame both hear that a decision was sent) are one read. Nothing happens before the first `useNeeds`.
 */
export function refreshNeeds(): void {
  if (source === undefined || due !== undefined) return
  due = setTimeout(() => {
    due = undefined
    if (source !== undefined) void read(source)
  }, 0)
}

/** The frame may have just loaded both counts before the lazy Home page mounts. */
export function visitHomeNeeds(): void {
  if (reading === undefined && (visitedHome || Date.now() - readAt >= NEEDS_FRESH_MS)) refreshNeeds()
  visitedHome = true
}

/** Reads the needs again when the tab comes back after `NEEDS_FRESH_MS`; the first `useNeeds` starts it. */
export function watchTab(): void {
  if (watching || typeof document === "undefined" || typeof document.addEventListener !== "function") return
  watching = true
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && Date.now() - readAt >= NEEDS_FRESH_MS) refreshNeeds()
  })
}

/** Sign-out or another account: the counts of the last one are dropped. */
export function resetNeeds(): void {
  needs = undefined
  source = undefined
  reading = undefined
  readAt = 0
  visitedHome = false
  stale = false
  broken = false
  own = undefined
  readingOwn = undefined
  if (due !== undefined) clearTimeout(due)
  due = undefined
  tell()
}

/** For a test: the read now, without a component. */
export function loadNeeds(api: NeedsApi): Promise<Needs | undefined> {
  return read(api)
}

/** A new client must not see the old client's snapshot, even before its first effect. */
export function needsNow(api: NeedsApi): Needs | undefined {
  return source === api ? needs : undefined
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** The needs of every Space; `undefined` until read (draw no count, keep its box). Read once, shared by every caller. */
export function useNeeds(api: NeedsApi): Needs | undefined {
  useEffect(() => {
    watchTab()
    if (source === api) return
    void read(api)
  }, [api])
  return useSyncExternalStore(subscribe, () => needsNow(api), () => undefined)
}

/** Whether either list failed in the last read. `refreshNeeds` tries again. */
export function useNeedsFailed(): boolean {
  return useSyncExternalStore(subscribe, () => broken, () => false)
}

/**
 * The two counts of one Space. `ignored` holds the failed files the person set aside there
 * (`stored("ignored.<spaceId>", [])`, entry ids): they are not counted.
 */
export function needCount(all: Needs, spaceId: string, ignored: readonly string[] = []): { readonly failed: Tally; readonly review: Tally } {
  const failed = all.failed.filter((entry) => entry.space_id === spaceId && !ignored.includes(entry.id)).length
  const review = all.review.filter((memory) => memory.space_id === spaceId).length
  const whole = wholeIn(all, spaceId)
  return { failed: tallyOf(failed, whole), review: tallyOf(review, whole) }
}
