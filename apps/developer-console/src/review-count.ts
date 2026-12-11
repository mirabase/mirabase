/**
 * How many proposals are open across the Spaces the console lists, for the sidebar's Reviews link. The number is
 * `undefined` until a read has finished, and stays `undefined` when the read was refused (a key without
 * `knowledge:read`). Mirabase Cloud does not list Reviews, so the shell does not read there: the sidebar shows a number only when it has one.
 */
import { useEffect, useRef, useSyncExternalStore } from "react"

import { createAccessApi } from "./access-api.ts"
import type { Api, Space } from "./api.ts"
import { useSpaces } from "./space-store.ts"

/** Proposals are read for at most this many Spaces (one request each). The Reviews page says when the list is cut. */
export const REVIEW_SPACES = 20

let count: number | undefined
let generation = 0
const listeners = new Set<() => void>()

export function setOpenReviews(next: number | undefined): void {
  generation += 1
  if (count === next) return
  count = next
  for (const listener of listeners) listener()
}

export function openReviews(): number | undefined {
  return count
}

/** Reads the open proposals of the first `REVIEW_SPACES` Spaces. A refusal or a failure leaves the count unknown. */
export async function refreshOpenReviews(api: Pick<Api, "baseUrl" | "fetch">, spaces: readonly Space[]): Promise<void> {
  const mine = generation + 1
  generation = mine
  const access = createAccessApi(api)
  try {
    const lists = await Promise.all(spaces.slice(0, REVIEW_SPACES).map((space) => access.proposals(space.id, "open")))
    if (generation === mine) setOpenReviews(lists.reduce((sum, list) => sum + list.items.length, 0))
  } catch {
    if (generation === mine) setOpenReviews(undefined)
  }
}

/** The shell's read: once the Spaces are known, and again when the list of Spaces changes. Off when the page is not listed. */
export function useOpenReviewsLoader(api: Pick<Api, "baseUrl" | "fetch" | "listSpaces">, enabled: boolean): void {
  const { spaces } = useSpaces(api)
  // The Space ids say whether the list changed; the array itself is a new object on every read.
  const ids = spaces?.map((space) => space.id).join(",")
  const latest = useRef(spaces)
  latest.current = spaces
  useEffect(() => {
    if (enabled && latest.current !== undefined) void refreshOpenReviews(api, latest.current)
  }, [api, enabled, ids])
  // A new sign-in (a new `api`) or leaving the shell forgets the count of the one before.
  useEffect(() => () => { setOpenReviews(undefined) }, [api])
}

export function useOpenReviews(): number | undefined {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, openReviews, openReviews)
}
