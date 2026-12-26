/**
 * What changed in the Space in view, as the engine says it: the change feed (`GET /v2/spaces/{id}/changes`), read by
 * one connection for all tabs of this browser. Pages read their lists again when something they show has changed, and
 * only then; nothing on a page moves without a change behind it.
 *
 * One connection. The tabs in front compete for one lock per account and Space (Web Locks). The tab that holds it asks
 * the feed and passes every answer to the others (BroadcastChannel) with the cursor it came with. A tab that goes to
 * the background lets go, and the next one goes on from the last cursor it heard, so nothing is missed. A browser
 * without locks or channels has one connection per tab in front.
 *
 * No feed. An engine without the route, a credential that may not read it, or a session it does not accept answers 4xx:
 * the feed is `off`, nothing is asked again for that Space, and the pages read as they did without it.
 *
 * Which changes. Files are always told. Memories and the end of processing are told where the engine has them on: all
 * are asked for, and a refusal of `ops` (422) asks for fewer.
 */
import { useEffect, useRef, useSyncExternalStore } from "react"

import { ApiError, type Api, type ChangeOp, type SpaceChange, type SpaceChanges } from "./api.ts"

const FILE_OPS = ["create", "update", "move", "delete", "restore"] as const satisfies readonly ChangeOp[]
const DONE_OPS = ["searchable", "processed", "processing_failed"] as const satisfies readonly ChangeOp[]
const MEMORY_OPS = ["memory_created", "memory_updated", "memory_confirmed", "memory_forgotten"] as const satisfies readonly ChangeOp[]

/** What to ask for, most first. `undefined` leaves the parameter out: the engine then sends the file changes. */
export const OPS: readonly (readonly ChangeOp[] | undefined)[] = [
  [...FILE_OPS, ...DONE_OPS, ...MEMORY_OPS], [...FILE_OPS, ...MEMORY_OPS], [...FILE_OPS, ...DONE_OPS], undefined,
]

/** How long the engine may hold a request open. It allows 30 seconds; a proxy in between often allows no more. */
export const WAIT_SECONDS = 25
/** Two changes of a page are at least this far apart; what comes in between is shown together. */
export const GAP_MS = 3000
/** The changes of one burst are collected for this long before the first of them is shown. */
const GATHER_MS = 300
/** More changes than this at once are not told one by one: the page reads everything again. */
export const PENDING_MAX = 500

export type LiveBatch = {
  readonly spaceId: string
  readonly changes: readonly SpaceChange[]
  /** Changes were missed (the cursor expired, or there were too many): read everything again. */
  readonly reset: boolean
}

/** `off`: this Space has no feed for this person. `waiting`: another try is under way. */
export type LiveState = "off" | "waiting" | "on"

type Message = LiveBatch & { readonly cursor?: string | undefined; readonly state: LiveState }

export type FollowInput = {
  readonly read: (query: { readonly cursor?: string; readonly wait: number; readonly ops?: readonly ChangeOp[] }, signal: AbortSignal) => Promise<SpaceChanges>
  readonly cursor: string | undefined
  /** The place in `OPS` this engine took last time. */
  readonly ops: number
  readonly signal: AbortSignal
  readonly tell: (heard: { readonly changes: readonly SpaceChange[]; readonly reset: boolean; readonly cursor: string | undefined; readonly state: LiveState; readonly ops: number }) => void
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  readonly now?: () => number
}

const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal.aborted) { resolve(); return }
  const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve() }
  const timer = setTimeout(done, ms)
  signal.addEventListener("abort", done)
})

/** Reads the feed until `signal` ends it or the feed turns out to be `off`. */
export async function follow({ read, cursor: from, ops: startAt, signal, tell, sleep = pause, now = Date.now }: FollowInput): Promise<void> {
  let cursor = from
  let ops = startAt
  let failures = 0
  const stopped = (): boolean => signal.aborted
  while (!stopped()) {
    const wait = cursor === undefined ? 0 : WAIT_SECONDS
    const asked = now()
    try {
      const wanted = OPS[ops]
      const page = await read({ ...(cursor === undefined ? {} : { cursor }), wait, ...(wanted === undefined ? {} : { ops: wanted }) }, signal)
      if (stopped()) return
      failures = 0
      // Something else answers at this address: without a cursor there is nothing to go on from.
      if (typeof page.cursor !== "string" || !Array.isArray(page.data)) {
        tell({ changes: [], reset: false, cursor: undefined, state: "off", ops })
        return
      }
      cursor = page.cursor
      tell({ changes: page.data, reset: false, cursor, state: "on", ops })
      // Something in between that does not hold requests open would be asked without a break.
      if (wait > 0 && page.data.length === 0 && now() - asked < 1000) await sleep(5000, signal)
    } catch (caught) {
      if (stopped()) return
      const status = caught instanceof ApiError ? caught.status : 0
      if (status === 422 && cursor === undefined && ops + 1 < OPS.length) { ops += 1; continue }
      if ((status === 410 || status === 422) && cursor !== undefined) {
        cursor = undefined
        tell({ changes: [], reset: true, cursor, state: "waiting", ops })
      } else if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        tell({ changes: [], reset: false, cursor: undefined, state: "off", ops })
        return
      } else {
        tell({ changes: [], reset: false, cursor, state: "waiting", ops })
      }
      failures += 1
      // 429 is also the answer to a fifth waiting request of the same key: a place is free in half a minute at most.
      await sleep(status === 429 ? 30_000 : Math.min(60_000, 1000 * 2 ** failures), signal)
    }
  }
}

// ---- the connection of this browser ----

type Feed = { cursor: string | undefined; ops: number; state: LiveState }
let feeds = new Map<string, Feed>()
let shown: string | undefined
let paused = false
const hearers = new Set<(batch: LiveBatch) => void>()
const watchers = new Set<() => void>()

function changed(): void { for (const watcher of watchers) watcher() }

function hear(message: Message, ops?: number): void {
  const before = feeds.get(message.spaceId)
  feeds.set(message.spaceId, { cursor: message.cursor, ops: ops ?? before?.ops ?? 0, state: message.state })
  if (before?.state !== message.state) changed()
  if (message.changes.length === 0 && !message.reset) return
  for (const hearer of hearers) hearer(message)
}

const REACHES = ["pointermove", "pointerdown", "keydown"] as const

const inFront = (): boolean => typeof document === "undefined" || document.visibilityState !== "hidden"

/** Follows one Space for one account until the returned function is called. */
export function connect(api: Pick<Api, "changes">, account: string, spaceId: string): () => void {
  shown = spaceId
  changed()
  const name = `mirabase-live:${account}:${spaceId}`
  const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(name) : undefined
  if (channel !== undefined) channel.onmessage = (event: MessageEvent<Message>) => { hear(event.data) }
  let holding: AbortController | undefined
  const run = (signal: AbortSignal): Promise<void> => {
    const known = feeds.get(spaceId)
    // The tab that held the lock before was told that there is no feed.
    if (known?.state === "off") return Promise.resolve()
    return follow({
      read: (query, stop) => api.changes(spaceId, query, stop),
      cursor: known?.cursor, ops: known?.ops ?? 0, signal,
      tell: ({ ops, ...heard }) => {
        const message: Message = { spaceId, ...heard }
        hear(message, ops)
        channel?.postMessage(message)
      },
    })
  }
  const look = () => {
    if (!inFront()) { holding?.abort(); holding = undefined; return }
    if (holding !== undefined || feeds.get(spaceId)?.state === "off") return
    const mine = new AbortController()
    holding = mine
    const locks = typeof navigator === "undefined" ? undefined : navigator.locks as LockManager | null | undefined
    // The lock is asked for and given up by the same signal; a wait that was ended rejects, and that is no error.
    const held = locks == null ? run(mine.signal) : locks.request(name, { signal: mine.signal }, () => run(mine.signal))
    Promise.resolve(held).catch(() => undefined)
  }
  look()
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", look)
    for (const type of REACHES) document.addEventListener(type, reached, { passive: true, capture: true })
  }
  return () => {
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", look)
      for (const type of REACHES) document.removeEventListener(type, reached, { capture: true })
    }
    holding?.abort()
    channel?.close()
    if (shown === spaceId) shown = undefined
    changed()
  }
}

/** Sign-out or another account: nothing of the last one is kept. */
export function resetLive(): void {
  feeds = new Map()
  paused = false
  changed()
}

/** The shell's: the connection of the Space in view. */
export function useLiveConnection(api: Pick<Api, "changes">, account: string, spaceId: string | undefined, enabled = true): void {
  useEffect(() => resetLive, [account])
  useEffect(() => (spaceId === undefined || !enabled ? undefined : connect(api, account, spaceId)), [api, account, spaceId, enabled])
}

// ---- what a page hears ----

function watch(listener: () => void): () => void {
  watchers.add(listener)
  return () => { watchers.delete(listener) }
}

/** The state of the feed of the Space in view; `undefined` before the first answer. */
export function useLiveState(): LiveState | undefined {
  return useSyncExternalStore(watch, () => (shown === undefined ? undefined : feeds.get(shown)?.state), () => undefined)
}

/** Whether the person paused the pages. Changes are kept meanwhile and shown together when they go on. */
export function useLivePaused(): boolean {
  return useSyncExternalStore(watch, () => paused, () => false)
}

export function setLivePaused(next: boolean): void {
  if (paused === next) return
  paused = next
  changed()
}

/** Someone who has not moved the pointer or pressed a key for this long is reading, not reaching for a row. */
const REACHING_MS = 5000
let reachedAt = Number.NEGATIVE_INFINITY
const reached = () => { reachedAt = Date.now() }

/** The person is at work on a row of a list, with the pointer or the keyboard: the rows stay where they are meanwhile. */
export function inList(): boolean {
  return typeof document !== "undefined" && Date.now() - reachedAt < REACHING_MS
    && document.querySelector('[data-keys~="list"] [data-row]:hover, [data-keys~="list"] [data-row]:focus-within') !== null
}

export type LiveOptions = {
  /** The changes this page shows; the others are not waited for. A reset always counts. */
  readonly wants?: (change: SpaceChange) => boolean
  /** While true the page is left as it is, and what came is kept. */
  readonly hold?: () => boolean
}

/**
 * Collects what is heard and hands it on: a moment after the first change, then at most once in `GAP_MS`, and never
 * while the tab is in the background, the person has paused, or `hold` says so.
 */
export function collector(onChange: (batch: LiveBatch) => void, options: () => LiveOptions, now: () => number = Date.now): { readonly hear: (batch: LiveBatch) => void; readonly stop: () => void } {
  let changes: SpaceChange[] = []
  let reset = false
  let spaceId = ""
  let last = Number.NEGATIVE_INFINITY
  let timer: ReturnType<typeof setTimeout> | undefined
  const later = (ms: number) => { timer = setTimeout(give, ms) }
  function give(): void {
    timer = undefined
    if (!inFront() || paused || options().hold?.() === true) { later(1000); return }
    const batch: LiveBatch = { spaceId, changes: reset ? [] : changes, reset }
    changes = []
    reset = false
    last = now()
    onChange(batch)
  }
  return {
    hear: (batch) => {
      const { wants } = options()
      const mine = wants === undefined ? batch.changes : batch.changes.filter(wants)
      if (mine.length === 0 && !batch.reset) return
      if (batch.spaceId !== spaceId) { changes = []; reset = false; spaceId = batch.spaceId }
      changes.push(...mine)
      if (batch.reset || changes.length > PENDING_MAX) { reset = true; changes = [] }
      if (timer === undefined) later(Math.max(GATHER_MS, last + GAP_MS - now()))
    },
    stop: () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; changes = []; reset = false },
  }
}

/** Calls `onChange` with the changes of a Space (`collector`). Without a feed it is never called. */
export function useLive(spaceId: string | undefined, onChange: (batch: LiveBatch) => void, options: LiveOptions = {}): void {
  const latest = useRef({ onChange, options })
  latest.current = { onChange, options }
  useEffect(() => {
    if (spaceId === undefined) return undefined
    const collect = collector((batch) => { latest.current.onChange(batch) }, () => latest.current.options)
    const hearer = (batch: LiveBatch) => { if (batch.spaceId === spaceId) collect.hear(batch) }
    hearers.add(hearer)
    return () => { hearers.delete(hearer); collect.stop() }
  }, [spaceId])
}

const MEMORY_SET: ReadonlySet<string> = new Set(MEMORY_OPS)
const FILE_SET: ReadonlySet<string> = new Set([...FILE_OPS, ...DONE_OPS])

/** A change of a memory. */
export const isMemoryChange = (change: Pick<SpaceChange, "op">): boolean => MEMORY_SET.has(change.op)
/** A change of a file, or of how far it is processed. */
export const isFileChange = (change: Pick<SpaceChange, "op">): boolean => FILE_SET.has(change.op)
