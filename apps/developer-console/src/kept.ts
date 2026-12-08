/**
 * 「很多东西一会才刷出来不是一开始就刷出来」). Keyed by the signed-in account (`space-store.ts`) and cleared when the
 * account changes or signs out, so a copy never reaches another account, even for a frame.
 */
import { onSpaceAccountChange, spaceStoreOwner } from "./space-store.ts"

const kept = new Map<string, unknown>()
onSpaceAccountChange(() => { kept.clear() })

const keyOf = (key: string) => `${spaceStoreOwner()}\u0000${key}`

export function keptRead<T>(key: string): T | undefined {
  return kept.get(keyOf(key)) as T | undefined
}

export function keptWrite(key: string, value: unknown): void {
  if (spaceStoreOwner() !== "") kept.set(keyOf(key), value)
}
