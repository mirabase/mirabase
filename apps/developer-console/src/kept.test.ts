import assert from "node:assert/strict"
import test from "node:test"

import type { Space } from "./api.ts"

// What a tab has read may be shown again after a reload of that tab: to the same account, once, and never to another.
const stored = new Map<string, string>()
Object.assign(globalThis, {
  sessionStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value) },
    removeItem: (key: string) => { stored.delete(key) },
  },
})

type Page = { readonly kept: typeof import("./kept.ts"); readonly store: typeof import("./space-store.ts") }

const { keptRead, keptWrite, carryKept } = await import("./kept.ts")
const { bindSpaceStore, seedSpaces, spaceState } = await import("./space-store.ts")
const KEY = "mb_console_kept"

/** The page that follows in this tab, from what lies in the storage: a module of its own over the same Space store. */
let page = 0
async function reload(): Promise<Page["kept"]> {
  // The build is part of what is carried; a second copy of the module has another address, so it is written to match.
  page += 1
  const address = new URL(`./kept.ts?page=${String(page)}`, import.meta.url).href
  const raw = stored.get(KEY)
  if (raw !== undefined) stored.set(KEY, JSON.stringify({ ...(JSON.parse(raw) as object), build: address }))
  bindSpaceStore("")
  return await import(address) as Page["kept"]
}

test("a value written for a reload is there after it, one that was not is gone, and nothing stays in the storage", async () => {
  bindSpaceStore("t1:p1")
  keptWrite("rows", ["a"], { reload: true })
  keptWrite("other", ["b"])
  carryKept()
  const next = await reload()
  assert.equal(stored.has(KEY), false, "taken out when the page starts")
  bindSpaceStore("t1:p1")
  assert.deepEqual(next.keptRead("rows"), ["a"])
  assert.equal(next.keptRead("other"), undefined)
})

test("another account never gets it, nor the first one after that", async () => {
  bindSpaceStore("t1:p1")
  keptWrite("rows", ["a"], { reload: true })
  carryKept()
  const next = await reload()
  bindSpaceStore("t1:p2")
  assert.equal(next.keptRead("rows"), undefined)
  bindSpaceStore("t1:p1")
  assert.equal(next.keptRead("rows"), undefined)
})

test("nothing is put aside when nobody is signed in", () => {
  stored.clear()
  bindSpaceStore("t1:p1")
  keptWrite("rows", ["a"], { reload: true })
  bindSpaceStore("")
  carryKept()
  assert.equal(stored.size, 0)
  assert.equal(keptRead("rows"), undefined)
})

test("a copy of another build or an old one is not used", async () => {
  bindSpaceStore("t1:p1")
  keptWrite("rows", ["a"], { reload: true })
  carryKept()
  const raw = JSON.parse(stored.get(KEY) ?? "{}") as Record<string, unknown>
  stored.set(KEY, JSON.stringify({ ...raw, at: Date.now() - 11 * 60_000 }))
  const late = await reload()
  bindSpaceStore("t1:p1")
  assert.equal(late.keptRead("rows"), undefined)
  stored.set(KEY, JSON.stringify({ ...raw, build: "another" }))
  const other = await import(new URL("./kept.ts?page=other", import.meta.url).href) as Page["kept"]
  bindSpaceStore("")
  bindSpaceStore("t1:p1")
  assert.equal(other.keptRead("rows"), undefined)
})

test("the Spaces of before a reload stand only until a list is read", () => {
  bindSpaceStore("")
  const space = (id: string): Space => ({ id, name: id }) as unknown as Space
  seedSpaces([space("a")])
  assert.equal(spaceState().spaces, undefined, "nobody is signed in")
  bindSpaceStore("t1:p1")
  seedSpaces([space("a")])
  seedSpaces([space("b")])
  assert.deepEqual(spaceState().spaces?.map((item) => item.id), ["a"])
})
