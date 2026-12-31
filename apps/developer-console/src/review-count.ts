/**
 * How many proposals are open in the Space in view, for the sidebar's Reviews link. The number is
 * `undefined` until a read has finished, and stays `undefined` when the read was refused (a key without
 * `knowledge:read`). Mirabase Cloud does not list Reviews, so the shell does not read there: the sidebar shows a number only when it has one.
 */
import { useEffect, useSyncExternalStore } from "react"

import { createAccessApi } from "./access-api.ts"
import type { Api } from "./api.ts"

/** With every Space shown, proposals are read for at most this many (one request each). The Reviews page says when the list is cut. */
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

/** Reads the open proposals of a Space. A refusal or a failure leaves the count unknown. */
export async function refreshOpenReviews(api: Pick<Api, "baseUrl" | "fetch">, spaceId: string): Promise<void> {
  const mine = generation + 1
  generation = mine
  try {
    const { items } = await createAccessApi(api).proposals(spaceId, "open")
    if (generation === mine) setOpenReviews(items.length)
  } catch {
    if (generation === mine) setOpenReviews(undefined)
  }
}

/** The shell's read, again for each Space that comes into view. Off when the page is not listed. */
export function useOpenReviewsLoader(api: Pick<Api, "baseUrl" | "fetch">, enabled: boolean, spaceId: string | undefined): void {
  useEffect(() => {
    if (enabled && spaceId !== undefined) void refreshOpenReviews(api, spaceId)
    // Another Space, a new sign-in (a new `api`) or leaving the shell forgets the count of the one before.
    return () => { setOpenReviews(undefined) }
  }, [api, enabled, spaceId])
}

export function useOpenReviews(): number | undefined {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, openReviews, openReviews)
}
