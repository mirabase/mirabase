/**
 * One list of Spaces and one current Space for the whole console.
 * Every page used to read `GET /v2/spaces` on its own when it opened, then its data: two round trips in a row on each
 * page change, a blank page meanwhile, and a picker per page that forgot what the last page had chosen.
 *
 * Now the list is read once (the shell asks for it as soon as it is drawn), kept for the tab, and read again in the
 * background when a page opens and the copy is older than `FRESH_MS`; pages draw from the kept copy at once. The current
 * Space is shared by every page and remembered per account in this browser, so Files, Memory, Knowledge, Context and
 * Tasks all show the Space last chosen. Nothing here decides what a session may see: the list is what the API returned.
 */
import { useEffect, useSyncExternalStore } from "react"

import type { Api, Space } from "./api.ts"

export type SpaceState = {
  /** `undefined` until the first read finishes. */
  readonly spaces: readonly Space[] | undefined
  /** The last read failed (the list, if any, is the one before). */
  readonly error: unknown
  readonly currentId: string | undefined
}

/** A copy younger than this is used as it is when a page opens; an older one is shown and read again behind it. */
export const FRESH_MS = 30_000
const CURRENT_KEY = "mb_console_space"

let owner = ""
const accountHooks = new Set<() => void>()

/** Page caches register here to drop what they kept when the account changes or signs out. */
export function onSpaceAccountChange(hook: () => void): void {
  accountHooks.add(hook)
}
let state: SpaceState = { spaces: undefined, error: undefined, currentId: undefined }
let readAt = 0
let inFlight: Promise<readonly Space[]> | undefined
const listeners = new Set<() => void>()

function storage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage
  } catch {
    return undefined
  }
}

function rememberedCurrent(account: string): string | undefined {
  try {
    return storage()?.getItem(`${CURRENT_KEY}:${account}`) ?? undefined
  } catch {
    return undefined
  }
}

function set(next: SpaceState): void {
  state = next
  for (const listener of listeners) listener()
}

/**
 * Ties the store to the signed-in account. A different account (sign-out and back in as someone else, a team switch)
 * starts from nothing, so no page ever shows another account's Spaces, even for a frame.
 */
export function bindSpaceStore(account: string): void {
  if (account === owner) return
  owner = account
  readAt = 0
  inFlight = undefined
  for (const hook of accountHooks) hook()
  set({ spaces: undefined, error: undefined, currentId: account === "" ? undefined : rememberedCurrent(account) })
}

/** Whose Spaces the store holds: page caches key their copies by it, so another account never sees them. */
export function spaceStoreOwner(): string {
  return owner
}

/** Forget everything (sign-out; tests between cases): the list, the current Space and every page's kept copy. */
export function resetSpaceStore(): void {
  owner = ""
  readAt = 0
  inFlight = undefined
  for (const hook of accountHooks) hook()
  set({ spaces: undefined, error: undefined, currentId: undefined })
}

/** The Space a page shows: the chosen one if it still exists, else the default, else the first. */
export function currentSpaceOf(spaces: readonly Space[] | undefined, currentId: string | undefined): Space | undefined {
  if (spaces === undefined) return undefined
  return spaces.find((space) => space.id === currentId) ?? spaces.find((space) => space.is_default) ?? spaces[0]
}

/** Reads the list (one request at a time; callers during a read share it). `force` reads even a fresh copy again. */
export function loadSpaces(api: Pick<Api, "listSpaces">, options: { readonly force?: boolean } = {}): Promise<readonly Space[]> {
  if (inFlight !== undefined) return inFlight
  if (options.force !== true && state.spaces !== undefined && Date.now() - readAt < FRESH_MS) return Promise.resolve(state.spaces)
  const mine = owner
  const read = api.listSpaces().then((page) => {
    if (mine === owner) {
      readAt = Date.now()
      set({ ...state, spaces: page.data, error: undefined })
    }
    return page.data
  }, (caught: unknown) => {
    if (mine === owner) set({ ...state, error: caught })
    throw caught
  }).finally(() => {
    if (inFlight === read) inFlight = undefined
  })
  inFlight = read
  return read
}

/** Choose the current Space for every page. */
export function setCurrentSpace(id: string): void {
  if (id === state.currentId) return
  try {
    if (owner !== "") storage()?.setItem(`${CURRENT_KEY}:${owner}`, id)
  } catch {
    // A browser that refuses storage still switches; it just forgets on reload.
  }
  set({ ...state, currentId: id })
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function snapshot(): SpaceState {
  return state
}

/** The kept state, read synchronously (for code outside React, and for tests). */
export function spaceState(): SpaceState {
  return state
}

/**
 * The list and the current Space for a page. Draws from the kept copy at once and reads again in the background when
 * the copy is stale; a failed background read leaves the copy in place.
 */
export function useSpaces(api: Pick<Api, "listSpaces">): SpaceState & { readonly current: Space | undefined } {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot)
  useEffect(() => { loadSpaces(api).catch(() => undefined) }, [api])
  return { ...current, current: currentSpaceOf(current.spaces, current.currentId) }
}
