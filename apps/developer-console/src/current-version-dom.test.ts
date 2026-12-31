import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { after, before, beforeEach, test } from "node:test"
import { act, type ComponentType } from "react"

import { click, control, dossierOf, fileOf, has, json, menuItem, PAGE_PROPS, pause, startKit, text, type, until, type EngineOptions, type Kit, type Props } from "./pages/files/test-kit.ts"
import type { Entry } from "./space-data.ts"

// A file somebody else changes while it is open: the version called current, the text under it, the stage and the
// History tab speak of the same version, the one the engine names, and nothing is taken from under a person.

let kit: Kit
let Files: ComponentType<Props>

before(async () => {
  kit = await startKit("current-version-dom")
  ;({ Files } = await kit.load<{ Files: ComponentType<Props> }>("/src/pages/Files.tsx"))
})
after(async () => { await kit.close() })
beforeEach(async () => {
  kit.reset()
  ;(await kit.load<typeof import("./pages/files/FileInspector.tsx")>("/src/pages/files/FileInspector.tsx")).forgetRefusal()
})

const AT = { 1: "2026-12-01T10:00:00.000Z", 2: "2026-12-10T10:00:00.000Z", 3: "2026-12-20T10:00:00.000Z", 4: "2026-12-21T10:00:00.000Z" } as const
type N = keyof typeof AT
/** The file as the engine tells it while version `n` is the one it has. */
const at = (n: N, state: Entry["knowledge"]["state"] = "indexed"): Entry => {
  const base = fileOf("ent_a", "/specs/a.md")
  return { ...base, latest_version_id: `ver_${String(n)}`, updated_at: AT[n], file: { ...base.file, modified_at: AT[n] }, knowledge: { state } } as Entry
}
const versions = (newest: N, proposal?: string) => () => json({ data: ([4, 3, 2, 1] as const).filter((n) => n <= newest).map((n) => ({
  id: `ver_${String(n)}`, created_at: AT[n], ...(n === 1 ? {} : { updated_from: `ver_${String(n - 1)}` }), written_by: null,
  ...(n === newest && proposal !== undefined ? { proposal: { id: "prop_1", status: proposal } } : {}),
})) })

/** The list holds the file at `listed`; the engine, asked by id, has it at `now.entry`. */
function world(listed: Entry | undefined, now: { entry: Entry }, newest: N, routes: NonNullable<EngineOptions["routes"]> = {}) {
  return kit.engine({
    entries: listed === undefined ? [] : [listed], routes: {
      "GET /v2/entries/ent_a/dossier": () => {
        const dossier = dossierOf(now.entry)
        const data = dossier.stored_by.data.filter((version) => version.written_at <= (now.entry.file?.modified_at ?? ""))
        return json({ ...dossier, version_id: now.entry.latest_version_id, stored_by: { versions: data.length, data } })
      },
      "GET /v2/entries/ent_a": () => json(now.entry),
      "GET /v2/entries/ent_a/versions": versions(newest),
      "GET /v2/entries/ent_a/content": (url) => new Response(`Words of ${url.searchParams.get("version") ?? now.entry.latest_version_id ?? ""}.\n`, { status: 200, headers: { "content-type": "text/markdown" } }),
      ...routes,
    },
  })
}
const open = async (api: unknown, address = "/files?open=file:ent_a"): Promise<void> => {
  kit.reset(address)
  await kit.mount("en", Files, { api, ...PAGE_PROPS })
}
const inspector = (): HTMLElement => {
  const found = document.querySelector(".x-inspector")
  assert.ok(found, `no inspector in: ${text().slice(0, 400)}`)
  return found as unknown as HTMLElement
}
const picker = (): string => text((document.querySelector(".x-f-versions") ?? document.createElement("i")) as unknown as HTMLElement)
const words = (): string => text((document.querySelector(".x-f-body") ?? document.createElement("i")) as unknown as HTMLElement)
const readsById = (requests: readonly string[]): number => requests.filter((request) => request === "GET /v2/entries/ent_a").length
/** Every state of the page from here on that called a version current. */
function watchLabels(): { readonly seen: Set<string>; readonly stop: () => void } {
  const seen = new Set<string>()
  const look = () => { if (/current/u.test(picker())) seen.add(`${picker()} | ${words()}`) }
  const observer = new MutationObserver(look)
  observer.observe(document.body, { childList: true, subtree: true, characterData: true })
  return { seen, stop: () => { observer.disconnect() } }
}
const comeBack = async (): Promise<void> => { await act(async () => { document.dispatchEvent(new Event("visibilitychange")) }) }

for (const [name, listed] of [["the list", true], ["a read by id", false]] as const) {
  test(`a newer version than the file from ${name}: text, label and stage move to it together`, async () => {
    const now = { entry: at(listed ? 3 : 2, listed ? "searchable" : "indexed") }
    const { api, requests } = world(listed ? at(2) : undefined, now, 3, listed ? {} : {
      // Written right after the file was read.
      "GET /v2/entries/ent_a/versions": () => { now.entry = at(3, "searchable"); return versions(3)() },
    })
    kit.reset("/files?open=file:ent_a")
    const labels = watchLabels()
    await kit.mount("en", Files, { api, ...PAGE_PROPS })
    await until("v3", () => /v3, current/u.test(picker()) && /Words of ver_3/u.test(words()))
    await act(async () => { await pause(50) })
    labels.stop()
    for (const seen of labels.seen) assert.doesNotMatch(seen, /v2, current|v3, current \| .*ver_2/u)
    assert.match(text(inspector()), /v3, changed/u)
    assert.doesNotMatch(text(inspector()), /Ready/u)
    assert.ok(readsById(requests) <= 2, requests.join("\n"))
    if (listed) assert.ok(requests.filter((request) => request.startsWith("GET /v2/entries?")).length >= 2, "the row is read again")
  })
}

test("the engine still names the older version: it is asked once, and its word stands", async () => {
  const { api, requests } = world(at(2), { entry: at(2) }, 3)
  await open(api)
  await until("v2", () => /v2, current/u.test(picker()) && /Words of ver_2/u.test(words()))
  await act(async () => { await pause(150) })
  // Once as the page opened, before its list was there, and once for v3.
  assert.equal(readsById(requests), 2)
  assert.match(picker(), /v2, current/u)
})

test("a newer version that failed is the file's current one when the engine says so", async () => {
  const { api } = world(at(2), { entry: at(3, "failed") }, 3)
  await open(api)
  await until("v3", () => /v3, current/u.test(picker()) && /Words of ver_3/u.test(words()))
  assert.match(text(inspector()), /Failed/u)
})

test("a newer proposal is no reason to ask", async () => {
  const { api, requests } = world(at(2), { entry: at(2) }, 3, { "GET /v2/entries/ent_a/versions": versions(3, "open"), "GET /v2/entries/ent_a/dossier": 404 })
  await open(api)
  await until("v2", () => /v2, current/u.test(picker()))
  await act(async () => { await pause(100) })
  assert.equal(readsById(requests), 1, "only as the page opened")
})

test("the file cannot be read again: no version is called current and none is restored", async () => {
  const { api, requests } = world(at(2), { entry: at(3) }, 3, { "GET /v2/entries/ent_a": 502 })
  await open(api, "/files?open=file:ent_a&tab=history")
  await until("the versions", () => document.querySelectorAll(".x-f-version").length === 3)
  await act(async () => { await pause(150) })
  assert.equal(inspector().querySelectorAll('.x-f-version[aria-current="true"]').length, 0)
  assert.equal(has("Restore this version", inspector()), false)
  assert.equal(readsById(requests), 2)
})

test("History names the version the engine names, and offers the one before for Restore", async () => {
  const { api } = world(at(2), { entry: at(3) }, 3)
  await open(api, "/files?open=file:ent_a&tab=history")
  await until("the current version", () => inspector().querySelector('.x-f-version[aria-current="true"]') !== null)
  const rows = [...inspector().querySelectorAll(".x-f-version")] as unknown as HTMLElement[]
  assert.deepEqual(rows.map((row) => /current/u.test(text(row))), [true, false, false])
  assert.deepEqual(rows.map((row) => has("Restore this version", row)), [false, true, true])
})

test("a list of versions older than the file calls none of them current", async () => {
  const { api } = world(at(4), { entry: at(4) }, 3)
  await open(api)
  await until("the picker", () => picker() !== "")
  await until("the text", () => /Words of ver_4/u.test(words()))
  assert.doesNotMatch(picker(), /current/u)
})

/** Opens v2 as the current version, then v3 is written. The next look at the file finds it. */
async function overtaken(address?: string) {
  const now = { entry: at(2) }
  let newest: N = 2
  const kept = world(at(2), now, 2, { "GET /v2/entries/ent_a/versions": () => versions(newest)() })
  await open(kept.api, address)
  return { ...kept, write: async () => { now.entry = at(3); newest = 3; await comeBack() } }
}

test("coming back to the tab reads the file again", async () => {
  const { write } = await overtaken()
  await until("v2", () => /v2, current/u.test(picker()) && /Words of ver_2/u.test(words()))
  await write()
  await until("v3", () => /v3, current/u.test(picker()) && /Words of ver_3/u.test(words()))
})

test("text a person has selected stays, and the newer version is one link away", async () => {
  const { write } = await overtaken()
  await until("v2", () => /v2, current/u.test(picker()) && /Words of ver_2/u.test(words()))
  const real = document.getSelection
  const anchorNode = document.querySelector(".x-f-body")
  Object.defineProperty(document, "getSelection", { configurable: true, value: () => ({ isCollapsed: false, anchorNode }) })
  try {
    await write()
    await until("the link", () => has("View v3", inspector()))
    assert.match(words(), /Words of ver_2/u)
    assert.match(picker(), /^v2, /u)
    assert.doesNotMatch(picker(), /current/u)
    await click(control("View v3", inspector()))
    await until("v3", () => /v3, current/u.test(picker()) && /Words of ver_3/u.test(words()))
    assert.equal(has("View v3", inspector()), false)
  } finally {
    Object.defineProperty(document, "getSelection", { configurable: true, value: real })
  }
})

test("an older version opened on purpose stays, and the newer one is offered", async () => {
  const { write } = await overtaken("/files?open=file:ent_a&tab=content&version=ver_1")
  await until("v1", () => /^v1, /u.test(picker()) && /Words of ver_1/u.test(words()))
  assert.equal(has("View v2", inspector()), false, "nothing new was written yet")
  await write()
  await until("the link", () => has("View v3", inspector()))
  assert.match(words(), /Words of ver_1/u)
  await click(control("View v3", inspector()))
  await until("v3", () => /v3, current/u.test(picker()) && /Words of ver_3/u.test(words()))
})

/** The change feed of the Space says once that the file was written; `run` waits for what the page makes of it. */
async function told(run: () => Promise<void>): Promise<void> {
  const live = await kit.load<typeof import("./live.ts")>("/src/live.ts")
  let asked = 0
  let stop = (): void => undefined
  await act(async () => {
    stop = live.connect({
      changes: async (_space, _query, signal) => {
        asked += 1
        if (asked === 2) return { data: [{ op: "update", entry_id: "ent_a", path: "/specs/a.md", created_at: AT[3] }], cursor: "c2" }
        if (asked > 2) await new Promise((resolve) => { signal?.addEventListener("abort", resolve) })
        return { data: [], cursor: "c1" }
      },
    }, "acct", "col_1")
  })
  try {
    await run()
  } finally {
    await act(async () => { stop(); live.resetLive() })
  }
}

test("the editor keeps what was typed when the file changes, and links to the newer version", async () => {
  const now = { entry: at(2) }
  let newest: N = 2
  const kept = world(at(2), now, 2, {
    "GET /v2/entries/ent_a/versions": () => versions(newest)(),
    "GET /v2/spaces/col_1/files": () => new Response("Words.\n", { status: 200, headers: { "content-type": "text/markdown", etag: `"${now.entry.latest_version_id ?? ""}"` } }),
  })
  const { api, requests } = kept
  await open(api)
  await until("the text and the verbs", () => /Words of ver_2/u.test(words()) && has("Move to trash", inspector()))
  await click(control("More actions", inspector()))
  await until("the menu", () => document.querySelector('[role="menu"]') !== null)
  await click(menuItem("Edit"))
  await until("the editor", () => document.querySelector(".editor-text") !== null)
  await type(document.querySelector(".editor-text") as Element, "Typed here.")
  now.entry = at(3)
  newest = 3
  kept.entries = [at(3)]
  const lists = requests.filter((request) => request.startsWith("GET /v2/entries?")).length
  await told(async () => {
    await until("the list to be read again", () => requests.filter((request) => request.startsWith("GET /v2/entries?")).length > lists)
    await act(async () => { await pause(100) })
  })
  assert.equal(document.querySelector<HTMLTextAreaElement>(".editor-text")?.value, "Typed here.")
  assert.equal(requests.filter((request) => request.startsWith("GET /v2/spaces/col_1/files")).length, 1)
  await until("the link", () => has("View v3", inspector()))
  assert.equal(control("View v3", inspector()).getAttribute("target"), "_blank")
})

test("on a phone the link to the newer version goes to a second line instead of out of the pane", () => {
  const css = readFileSync(new URL("./pages/files/files.css", import.meta.url), "utf8")
  assert.match(css, /\.x-f-contentbar \{[^}]*flex-wrap: wrap/u)
  assert.match(css, /\.x-f-contentbar > \.x-link \{[^}]*white-space: nowrap/u)
})

/** Opens the editor on v2 and types in it. */
async function typing(kept: ReturnType<typeof world>): Promise<void> {
  await open(kept.api)
  await until("the text and the verbs", () => /Words of ver_2/u.test(words()) && has("Move to trash", inspector()))
  await click(control("More actions", inspector()))
  await until("the menu", () => document.querySelector('[role="menu"]') !== null)
  await click(menuItem("Edit"))
  await until("the editor", () => document.querySelector(".editor-text") !== null)
  await type(document.querySelector(".editor-text") as Element, "Typed here.")
}

for (const [what, change] of [
  ["is deleted", (kept: ReturnType<typeof world>) => { kept.entries = []; kept.routes["GET /v2/entries/ent_a"] = 404 }],
  ["grows past what the editor opens", (kept: ReturnType<typeof world>) => {
    const grown = { ...at(3), file: { ...at(3).file, size: 50_000_000 } } as Entry
    kept.entries = [grown]
    kept.routes["GET /v2/entries/ent_a"] = () => json(grown)
  }],
] as const) {
  test(`typed text stays when the file ${what} meanwhile`, async () => {
    const now = { entry: at(2) }
    const kept = world(at(2), now, 2, {
      "GET /v2/spaces/col_1/files": () => new Response("Words.\n", { status: 200, headers: { "content-type": "text/markdown", etag: '"ver_2"' } }),
    })
    await typing(kept)
    change(kept)
    const lists = kept.requests.filter((request) => request.startsWith("GET /v2/entries?")).length
    await told(async () => {
      await until("the list to be read again", () => kept.requests.filter((request) => request.startsWith("GET /v2/entries?")).length > lists)
      await act(async () => { await pause(100) })
    })
    assert.equal(document.querySelector<HTMLTextAreaElement>(".editor-text")?.value, "Typed here.")
    const actions = document.querySelector(".editor-actions") as unknown as HTMLElement
    await click(control("Close", actions))
    // The one question about unsaved text, in the foot of the inspector.
    const question = document.querySelector('[data-testid="leave-question"]') as unknown as HTMLElement
    assert.match(text(question), /Discard the changes to this file\?/u)
    await click(control("Discard", question))
    await until("the editor to close", () => document.querySelector(".editor-text") === null)
  })
}

test("an item without a path: a version newer than the one it names is asked about", async () => {
  const note = (n: N): Entry => ({ ...at(n), file: null, source_type: "note" }) as Entry
  const now = { entry: note(2) }
  const { api, requests } = world(note(2), now, 3, {
    // Written right after the item was read.
    "GET /v2/entries/ent_a/versions": () => { now.entry = note(3); return versions(3)() },
    "GET /v2/entries/ent_a/content": (url) => {
      const body = `Words of ${url.searchParams.get("version") ?? now.entry.latest_version_id ?? ""}.`
      return json({ text: body, offset: 0, length: body.length, total: body.length, total_chars: body.length })
    },
  })
  await open(api)
  await until("v3", () => /v3, current/u.test(picker()) && /Words of ver_3/u.test(words()))
  await act(async () => { await pause(100) })
  assert.ok(readsById(requests) <= 2, requests.join("\n"))
})

test("v4 is saved while the file is read again for v3: v4 is the current one", async () => {
  const now = { entry: at(2) }
  let lists = 0
  const { api, requests } = world(at(2), now, 4, { "GET /v2/entries/ent_a/versions": () => { lists += 1; now.entry = at(4); return versions(lists === 1 ? 3 : 4)() } })
  await open(api)
  const labels = watchLabels()
  await until("v4", () => /v4, current/u.test(picker()) && /Words of ver_4/u.test(words()))
  await act(async () => { await pause(100) })
  labels.stop()
  for (const seen of labels.seen) assert.doesNotMatch(seen, /v[23], current/u)
  assert.ok(readsById(requests) <= 2, requests.join("\n"))
})

test("another file is opened while the first one is read again: the late answer changes nothing", async () => {
  const other = { ...fileOf("ent_b", "/specs/b.md"), latest_version_id: "ver_b" } as Entry
  let answer: (() => void) | undefined
  const kept = world(at(2), { entry: at(3) }, 3, { "GET /v2/entries/ent_b/content": () => new Response("Words of b.\n", { status: 200, headers: { "content-type": "text/markdown" } }) })
  kept.entries = [at(2), other]
  const slow = Object.assign(Object.create(Object.getPrototypeOf(kept.api) as object) as object, kept.api, {
    entry: (id: string) => (id === "ent_a" ? new Promise<Entry>((resolve) => { answer = () => { resolve(at(3)) } }) : kept.api.entry(id)),
  })
  await open(slow)
  await until("the question", () => answer !== undefined)
  assert.doesNotMatch(picker(), /current/u)
  await act(async () => { history.pushState(null, "", "/files?open=file:ent_b"); dispatchEvent(new PopStateEvent("popstate")) })
  await until("b", () => /Words of b/u.test(words()))
  await act(async () => { answer?.(); await pause(100) })
  assert.match(words(), /Words of b/u)
  assert.match(text(inspector()), /b\.md/u)
  assert.doesNotMatch(text(inspector()), /v3/u)
})

test("the versions may not be listed: the dossier's proposal is asked about once and v2 stays current", async () => {
  const { api, requests } = world(at(2), { entry: at(2) }, 3, { "GET /v2/entries/ent_a/versions": 403, "GET /v2/entries/ent_a/dossier": () => json(dossierOf(at(2))) })
  await open(api)
  await until("v2", () => /v2, current/u.test(picker()) && /Words of ver_2/u.test(words()))
  await act(async () => { await pause(150) })
  assert.match(picker(), /v2, current/u)
  assert.ok(readsById(requests) <= 2, requests.join("\n"))
})

test("the change feed names a file the list does not hold: it is read again", async () => {
  const now = { entry: at(2) }
  let newest: N = 2
  const { api } = world(undefined, now, 2, { "GET /v2/entries/ent_a/versions": () => versions(newest)() })
  await open(api)
  await until("v2", () => /v2, current/u.test(picker()) && /Words of ver_2/u.test(words()))
  now.entry = at(3)
  newest = 3
  await told(async () => { await until("v3", () => /v3, current/u.test(picker()) && /Words of ver_3/u.test(words())) })
})

test("the source chain calls the newest version current only where the dossier describes it", async () => {
  const { Versions } = await kit.load<typeof import("./pages/KnowledgeDossier.tsx")>("/src/pages/KnowledgeDossier.tsx")
  const { stored_by: storedBy } = dossierOf(at(3))
  const host = await kit.mount("en", Versions, { storedBy, current: "ver_3" })
  assert.equal(text(host).match(/Current version/gu)?.length, 1)
  kit.reset()
  // v3 is a proposal, or not processed yet: the dossier describes v2 and does not say which.
  assert.doesNotMatch(text(await kit.mount("en", Versions, { storedBy, current: "ver_2" })), /Current version/u)
})
