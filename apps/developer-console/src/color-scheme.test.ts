import assert from "node:assert/strict"
import test from "node:test"

import { onColorSchemeChange } from "./color-scheme.ts"

function fakeMedia() {
  const listeners = new Set<() => void>()
  const queries: string[] = []
  return {
    queries,
    listeners,
    match: (query: string) => {
      queries.push(query)
      return {
        addEventListener: (_type: string, listener: unknown) => { listeners.add(listener as () => void) },
        removeEventListener: (_type: string, listener: unknown) => { listeners.delete(listener as () => void) },
      } as unknown as Pick<MediaQueryList, "addEventListener" | "removeEventListener">
    },
    flip: () => { for (const listener of [...listeners]) listener() },
  }
}

test("a switch of the system colour scheme applies the theme again, until unsubscribed", () => {
  const media = fakeMedia()
  let applied = 0
  const stop = onColorSchemeChange(() => { applied += 1 }, media.match)
  assert.deepEqual(media.queries, ["(prefers-color-scheme: dark)"])
  assert.equal(applied, 0)
  media.flip()
  media.flip()
  assert.equal(applied, 2)
  stop()
  assert.equal(media.listeners.size, 0)
  media.flip()
  assert.equal(applied, 2)
})

test("without matchMedia, or when it throws, nothing is watched and nothing fails", () => {
  assert.doesNotThrow(() => onColorSchemeChange(() => { throw new Error("not called") }, undefined)())
  assert.doesNotThrow(() => onColorSchemeChange(() => undefined, () => { throw new Error("unsupported") })())
})
