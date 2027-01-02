import assert from "node:assert/strict"
import { after, before, beforeEach, test } from "node:test"
import type { ComponentType } from "react"

import { click, control, fileOf, has, json, startKit, text, until, type Kit, type Props } from "./pages/files/test-kit.ts"

// The Content tab by itself: each kind of file drawn from what the engine serves (Markdown rendered, a delimited file
// as a table, a version before the current one, the changes between two versions) and what it says when a read fails.

let kit: Kit
let ContentTab: ComponentType<Props>

before(async () => {
  kit = await startKit("file-preview-dom")
  ;({ ContentTab } = await kit.load<{ ContentTab: ComponentType<Props> }>("/src/pages/files/ContentTab.tsx"))
})
after(async () => { await kit.close() })
beforeEach(() => { kit.reset() })

const MD = fileOf("ent_a", "/specs/a.md")
const CSV = fileOf("ent_c", "/data/plans.csv")
const VERSIONS = [
  { id: "ver_3", n: 3, at: "2026-12-20T10:00:00.000Z", current: true as const },
  { id: "ver_2", n: 2, at: "2026-12-10T10:00:00.000Z" },
  { id: "ver_1", n: 1, at: "2026-12-01T10:00:00.000Z" },
]
const raw = (body: string, type: string) => () => new Response(body, { status: 200, headers: { "content-type": type } })

function props(api: unknown, entry: unknown, change: Props = {}): Props {
  return {
    api, entry, versions: VERSIONS, version: undefined, diff: false, onVersion: () => undefined, onDiff: () => undefined, at: undefined,
    mapped: false, embeds: true, download: undefined, keep: new URLSearchParams(), onRefused: () => undefined, ...change,
  }
}

const sentence = "Launch 🗓 is on Monday."
const archived = "# Archived 🗂\n\n" + sentence + "\n\n"
const prefix = archived + "# Approved ✅\n\n"

async function previewQuote(body: string, quote: string, evidence: Props, markdown = true, change: Props = {}) {
  const type = markdown ? "text/markdown" : "text/plain"
  const entry = markdown ? MD : { ...MD, file: { ...MD.file, path: "/launch.txt", media_type: type } }
  const { api, requests } = kit.engine({ routes: {
    "GET /v2/entries/ent_a/content": raw(body, type),
    "GET /v2/knowledge/items/fact%3Am1": () => json({
      memory_id: "m1", text: "Approved date", status: "confirmed", kind: "decision",
      evidence: [{ evidence_id: "ev_1", entry_id: "ent_a", version_id: "ver_3", quote, stale: false, ...evidence }],
    }),
  } })
  const host = await kit.mount("en", ContentTab, props(api, entry, { mapped: true, at: "m1", ...change }))
  await until("the citation", () => host.querySelector("[data-mark-note]") !== null)
  if (Object.keys(change).length === 0) assert.ok(requests.some((request) => request.includes("version=ver_3")))
  return host
}

test("Markdown cites the approved occurrence after emoji without highlighting the archive", async () => {
  const start = [...prefix].length
  const host = await previewQuote(prefix + sentence, sentence, { char_start: start, char_end: start + [...sentence].length })
  assert.equal(host.querySelectorAll("mark").length, 1)
  assert.equal(host.querySelector("mark")?.textContent, sentence)
  assert.equal(host.querySelector(".x-f-ln")?.textContent, "7")
})

test("a repeated quote without a location does not highlight either section", async () => {
  const host = await previewQuote(prefix + sentence, sentence, {})
  assert.equal(host.querySelectorAll("mark").length, 0)
  assert.match(host.querySelector("[data-mark-note]")?.textContent ?? "", /location/i)
})

test("plain text uses the cited code-point offset even after emoji", async () => {
  const start = [...prefix].length
  const host = await previewQuote(prefix + sentence, sentence, { char_start: start, char_end: start + [...sentence].length }, false)
  assert.equal(host.querySelector(".x-f-ln")?.textContent, "7")
})

test("a range from another version cannot highlight even a single match in the current file", async () => {
  const host = await previewQuote(sentence, sentence, { version_id: "ver_2", char_start: 0, char_end: [...sentence].length })
  assert.equal(host.querySelectorAll("mark").length, 0)
})

test("a quote with different line breaks can still be located if it is unique", async () => {
  const host = await previewQuote("Launch 🗓 is\non Monday.", sentence, {}, false)
  assert.equal(host.querySelectorAll("mark").length, 2)
  assert.equal(host.querySelector(".x-f-ln")?.textContent, "1")
})

test("overlapping matches and reflowed repeats cannot supply a missing location", async () => {
  const overlap = await previewQuote("aaaa", "aaa", {}, false)
  assert.equal(overlap.querySelectorAll("mark").length, 0)
  await kit.unmount()
  const reflowed = await previewQuote("Launch 🗓 is\non Monday.\n" + sentence, sentence, {}, false)
  assert.equal(reflowed.querySelectorAll("mark").length, 0)
})

test("rendering a Markdown entity cannot add a second highlight for a literal quote", async () => {
  const quote = "Launch Monday."
  const text = "# Archived\n\nLaunch &#77;onday.\n\n# Approved\n\n"
  const host = await previewQuote(text + quote, quote, { char_start: text.length, char_end: text.length + quote.length })
  assert.equal(host.querySelectorAll("mark").length, 1)
  assert.equal(host.querySelector(".x-f-ln")?.textContent, "7")
})

test("case folding before a Markdown quote cannot shift the highlighted text", async () => {
  const host = await previewQuote("İ Launch Monday.", "Launch Monday.", { char_start: 2, char_end: 16 })
  assert.equal(host.querySelector("mark")?.textContent, "Launch Monday.")
})

test("an old quote is located only when its cited version is selected", async () => {
  const historical = { version_id: "ver_2", stale: true }
  const current = await previewQuote(sentence, sentence, historical)
  assert.equal(current.querySelectorAll("mark").length, 0)
  await kit.unmount()
  const past = await previewQuote(sentence, sentence, historical, true, { version: "ver_2" })
  assert.equal(past.querySelector("mark")?.textContent, sentence)
})

test("a missing version list cannot verify an occurrence in the file", async () => {
  const host = await previewQuote(sentence, sentence, {}, true, { versions: [] })
  assert.equal(host.querySelectorAll("mark").length, 0)
})

test("a code-point position from trimmed text cannot select the earlier occurrence in the original", async () => {
  const host = await previewQuote("   OK\nOK", "OK", { char_start: 3, char_end: 5 }, false)
  assert.equal(host.querySelectorAll("mark").length, 0)
})

test("a quote made ambiguous by removal of a NUL cannot move to the archive", async () => {
  const before = "x".repeat(8192) + "\n# Archived\nOK\n# Approved\n"
  const host = await previewQuote(before + "O\0K", "OK", { char_start: before.length, char_end: before.length + 2 }, false)
  assert.equal(host.querySelectorAll("mark").length, 0)
})

test("lone CR and CRLF each count as one line break in the original", async () => {
  const before = "# Archived\rLaunch Monday.\r\n# Approved\r"
  const start = before.replace("\r\n", "\n").length
  const host = await previewQuote(before + "Launch Monday.", "Launch Monday.", { char_start: start, char_end: start + 14 }, false)
  assert.equal(host.querySelector(".x-f-ln")?.textContent, "4")
})

test("Markdown is rendered: a heading is a heading, a script is text", async () => {
  const { api } = kit.engine({ routes: { "GET /v2/entries/ent_a/content": raw("# Pricing\n\nPro costs **29 USD**.\n\n<script>window.hacked = true</script>\n", "text/markdown") } })
  const host = await kit.mount("en", ContentTab, props(api, MD))
  await until("the text", () => /Pro costs 29 USD\./u.test(text(host)))
  assert.equal(text(host.querySelector("h1, h2, h3") as unknown as HTMLElement), "Pricing")
  assert.equal(text(host.querySelector("strong") as unknown as HTMLElement), "29 USD")
  assert.equal(host.querySelector("script"), null)
  assert.equal((globalThis as { hacked?: boolean }).hacked, undefined)
})

test("a delimited file is a table with its header and rows", async () => {
  const { api } = kit.engine({ routes: { "GET /v2/entries/ent_c/content": raw("plan,price\nFree,0\nPro,29\n", "text/csv") } })
  const host = await kit.mount("en", ContentTab, props(api, CSV))
  await until("the table", () => host.querySelector("table") !== null)
  assert.deepEqual([...host.querySelectorAll("thead th")].map((cell) => text(cell as unknown as HTMLElement)).filter((label) => label !== ""), ["plan", "price"])
  assert.equal(host.querySelectorAll("tbody tr").length, 2)
  assert.match(text(host.querySelector("tbody") as unknown as HTMLElement), /Pro\s*29/u)
})

test("an earlier version is read by its id, and the picker names it", async () => {
  const { api, requests } = kit.engine({ routes: { "GET /v2/entries/ent_a/content": (url) => raw(url.searchParams.get("version") === "ver_2" ? "Old words.\n" : "New words.\n", "text/markdown")() } })
  const picked: (string | undefined)[] = []
  const host = await kit.mount("en", ContentTab, props(api, MD, { version: "ver_2", onVersion: (id: string | undefined) => { picked.push(id) } }))
  await until("the old text", () => /Old words\./u.test(text(host)))
  assert.ok(requests.some((request) => request.includes("version=ver_2")))
  const picker = host.querySelector(".x-f-versions button") as unknown as HTMLElement
  assert.match(text(picker), /^v2, /u)
  // Choosing the current version clears the parameter instead of naming it.
  await click(picker)
  await until("the menu", () => document.querySelector('[role="menu"]') !== null)
  assert.deepEqual([...document.querySelectorAll('[role="menuitem"]')].map((item) => text(item as unknown as HTMLElement).replace(/, .*$/u, "")), ["v3", "v2", "v1"])
  await click(document.querySelector('[role="menuitem"]') as unknown as Element)
  assert.deepEqual(picked, [undefined])
})

test("Changes shows what the version before became, line by line; the first version has nothing to compare", async () => {
  const { api, requests } = kit.engine({ routes: {
    "GET /v2/entries/ent_a/diff": () => json({ identical: false, unified_diff: "--- a\n+++ b\n@@ -1,2 +1,2 @@\n Pricing\n-Pro costs 24 USD.\n+Pro costs 29 USD.\n@@ -9,1 +9,0 @@\n--- draft\n" }),
    "GET /v2/entries/ent_a/content": raw("x\n", "text/markdown"),
  } })
  const asked: boolean[] = []
  const host = await kit.mount("en", ContentTab, props(api, MD, { diff: true, onDiff: (on: boolean) => { asked.push(on) } }))
  await until("the changes", () => host.querySelector(".x-f-diff") !== null)
  assert.ok(requests.some((request) => request.includes("/diff?from=ver_2&to=ver_3")), requests.join("\n"))
  assert.equal(text(host.querySelector('[data-line="removed"]') as unknown as HTMLElement), "-Pro costs 24 USD.")
  assert.equal(text(host.querySelector('[data-line="added"]') as unknown as HTMLElement), "+Pro costs 29 USD.")
  // What a patch needs is left out: the file header and the line numbers. A removed line that looks like a header stays.
  assert.deepEqual([...host.querySelectorAll(".x-f-diff > span")].map((line) => `${line.getAttribute("data-line") ?? ""}:${(line.textContent ?? "").trim()}`),
    [":Pricing", "removed:-Pro costs 24 USD.", "added:+Pro costs 29 USD.", "hunk:…", "removed:--- draft"])
  assert.equal(control("Changes v2 → v3", host).getAttribute("aria-pressed"), "true")
  await click(control("Text", host))
  assert.deepEqual(asked, [false])

  kit.reset()
  const first = kit.engine({ routes: { "GET /v2/entries/ent_a/content": raw("x\n", "text/markdown") } })
  const second = await kit.mount("en", ContentTab, props(first.api, MD, { versions: VERSIONS.slice(2) }))
  // One version has nothing to compare and nothing to pick: neither control is drawn.
  await until("the text", () => /x/u.test(text(second.querySelector(".x-f-body") as unknown as HTMLElement)))
  assert.equal(second.querySelector(".x-f-contentbar"), null)
  assert.equal(has("Changes", second), false)
})

test("a file still being processed says so with Retry, and Retry reads again", async () => {
  let ready = false
  const { api } = kit.engine({ routes: { "GET /v2/entries/ent_a/content": () => (ready ? raw("Here now.\n", "text/markdown")() : json({ error: { code: "content_not_ready", message: "x" } }, 404)) } })
  const host = await kit.mount("en", ContentTab, props(api, MD))
  await until("the reason", () => /The text is available once processing finishes\./u.test(text(host)))
  ready = true
  await click(control("Retry", host))
  await until("the text", () => /Here now\./u.test(text(host)))
})

test("a refused read tells the inspector, and draws no error of its own", async () => {
  const { api } = kit.engine({ routes: { "GET /v2/entries/ent_a/content": { status: 403, code: "api_key_required" } } })
  let refused = 0
  const host = await kit.mount("en", ContentTab, props(api, MD, { onRefused: () => { refused += 1 } }))
  await until("the refusal", () => refused > 0)
  assert.equal(host.querySelector('[role="alert"]'), null)
  assert.doesNotMatch(text(host), /api_key_required|Retry/u)
})
