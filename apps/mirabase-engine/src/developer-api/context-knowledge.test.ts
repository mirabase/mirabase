import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { runDistillBackfill } from "../consolidation/distill-backfill.js"
import { processOneJob, processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Knowledge items in the context pack (`MIRABASE_CONTEXT_KNOWLEDGE`, `recall/context-router/knowledge-facts.ts`): with
// the knowledge layer on, a task passage whose distilled document fact covers it is packed as that fact (its quote,
// the statement attached, source counts). Real routes, keys, database and worker; the distiller and reranker are
// scripted.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  MIRABASE_MEMORY_EVIDENCE: "on",
  MIRABASE_KNOWLEDGE_MAP: "on",
}
const ON = { ...ENV, MIRABASE_CONTEXT_KNOWLEDGE: "on" }
const OFF = { ...ENV, MIRABASE_CONTEXT_KNOWLEDGE: "off" }
const SPACE = `/v2/spaces/${TREE_SPACE}`
const CONTEXT = "/v2/retrieval/context"

const SCRIPT: readonly (readonly [quote: string, id: string, statement: string])[] = [
  ["The cart cache TTL is 300 seconds", "ttl", "The cart cache TTL is 300 seconds"],
  ["Releases ship on 2026-10-03", "release", "Releases ship on 2026-10-03"],
  // The docs quickstart's file: a fact from its second line only.
  ["Tina owns the checklist.", "checklist", "Tina owns the launch checklist"],
]

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const memoryFacts = SCRIPT.flatMap(([quote, id, statement]) => !event.text.includes(quote) ? [] : [{
      id, kind: "decision", statement, polarity: "positive", modality: "stated", explicitness: "explicit", sources: [{ rawEventId: event.id, quote }],
    }])
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
  },
}

type Memory = { readonly id: string; readonly text: string; readonly sources?: { readonly files: number; readonly independent: number } }
type Item = {
  readonly entry_id: string; readonly version_id: string; readonly text: string; readonly path?: string
  readonly selected_by: string; readonly memory?: Memory
}
type Pack = { readonly items: readonly Item[]; readonly tokens_used: number; readonly route: { readonly rules_fired: readonly string[] }; readonly rendered?: { readonly text: string } }
type Opened = { readonly fixture: ApiKeyFixture; readonly app: ApiKeyFixture["app"]; readonly admin: SeededApiKey }

let opened: Opened | undefined

afterEach(async () => {
  await opened?.fixture.close()
  opened = undefined
})

async function open(env: Readonly<Record<string, string>>, extractor = distiller): Promise<Opened> {
  const fixture = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(),
    engineOverrides: {
      distiller: extractor,
      reranker: { model: "sync", rerank: (_query, candidates) => Promise.resolve(candidates.map((candidate) => ({ index: candidate.index, score: 0.9 }))) },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, app: fixture.appWithEnv(env), admin: await fixture.seedKey({ principalId: "principal-alice" }) }
  return opened
}

function send(at: Opened, method: string, route: string, body?: unknown, token = at.admin.token): Promise<Response> {
  return Promise.resolve(at.app.request(route, { method, headers: keyHeaders(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
}

async function ok<T>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status)
  return await response.json() as T
}

async function write(at: Opened, path: string, text: string): Promise<string> {
  const response = await at.app.request(`${SPACE}/files?path=${encodeURIComponent(path)}`, {
    method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": "text/markdown" }), body: text,
  })
  expect(response.status, await response.clone().text()).toBeLessThan(300)
  await processUntilIdle(at.fixture.engine)
  return (await response.json() as { entry: { id: string } }).entry.id
}

const CACHE = "# Cache design\n\nThe cart cache TTL is 300 seconds. Eviction is least recently used across every node of the cart service fleet.\n\nReleases ship on 2026-10-03.\n"

const pack = (at: Opened, task: string, extra: Readonly<Record<string, unknown>> = {}, token?: string): Promise<Pack> =>
  send(at, "POST", CONTEXT, { task, render: "compact", ...extra }, token).then((response) => ok<Pack>(response))

const knowledgeItems = (body: Pack): readonly Item[] => body.items.filter((item) => item.selected_by === "knowledge")

// Read as a second principal with access only to this folder in this Space.
async function decisionReader(at: Opened) {
  await ok(await send(at, "PUT", `${SPACE}/members/principal-carol`, { role: "viewer", read_root: "/decisions" }))
  const reader = await at.fixture.seedKey({ principalId: "principal-carol", allowedSpaceIds: [TREE_SPACE], capabilities: ["knowledge:read"] })
  const list = async (q?: string) => {
    const params = { name: "mira.knowledge.search", arguments: { space_id: TREE_SPACE, q } }
    const rpc = await ok<{ result: { content: { text: string }[]; isError?: boolean } }>(
      await send(at, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params }, reader.token),
    )
    expect(rpc.result.isError).not.toBe(true)
    return (JSON.parse(rpc.result.content[0]!.text) as { data: { memory_id: string; text: string; status: string; quote: string }[] }).data
  }
  return list
}

describe("knowledge items in the context pack", () => {
  const releaseLine = "Releases ship on 2026-10-03"
  const currentLine = `Approved:\n${releaseLine}\n`
  const archivedLine = `Archived:\n${releaseLine}\n`
  const labeled = `Approved:\n\nDate:\n${releaseLine}`
  const otherLabel = `Archived:\n\nDate:\n${releaseLine}`
  const indented = `Approved:\n\n\t${releaseLine}`
  test.each([
    // Original, surviving text after a progress edit, then the appended copy.
    ["missing label", "# " + labeled, "# " + otherLabel, "\n\n# Approved:\n\n" + releaseLine, ""],
    ["same title", "# " + labeled, "## " + labeled, "\n\n# " + labeled, ""],
    ["same subsection", "# Draft\n## " + labeled, "# New\n## " + labeled, "\n\n# Draft\n## " + labeled, ""],
    ["both", archivedLine + currentLine, archivedLine, currentLine],
    ["different heading", currentLine, archivedLine, currentLine],
    ["partial heading", currentLine, "Not " + currentLine, currentLine],
    ["shared label", "Draft.\n" + labeled, labeled, "\n\n" + otherLabel],
    ["renamed above a label", labeled, "\nDate:\n" + releaseLine, "\n\n" + currentLine],
    ["changed section", "Draft.\n" + labeled, otherLabel, "\n\n" + currentLine],
    ["indent only", "Draft.\n" + indented, indented, "\n\n" + currentLine],
  ])("a repeated quote stays unlocated after a progress edit (%s)", async (_case, original, remaining, added, prefix = "Progress.\n") => {
    const at = await open(ON)
    const path = "/decisions/plan.md"
    const entry = await write(at, path, original)
    const client = fileClient(at.app, () => at.admin.token)
    await client.write(path, prefix + remaining)
    await processUntilIdle(at.fixture.engine)
    const copy = await client.write(path, prefix + remaining + added)
    while (await processOneJob(at.fixture.engine, undefined, { classes: [0] })) { /* publish without extracting */ }
    const { rows } = await at.fixture.admin.query(
      "SELECT version_id, state, span_method, byte_start, byte_end FROM memory_provenance WHERE entry_id = $1 AND memory_kind = 'fact'", [entry],
    )
    expect(rows).toEqual([{ version_id: copy.version_id, state: "live", span_method: null, byte_start: null, byte_end: null }])
  })

  test.each([
    ["approved", "first"], ["approved", "last"], ["archived", "first"], ["archived", "last"],
  ])("a repeated line loses its label before the %s date changes (approval %s)", async (changed, order) => {
    const at = await open(ON)
    const path = "/decisions/release.md"
    const original = "# ✅ " + labeled
    const archive = "# 📝 " + otherLabel
    const entry = await write(at, path, original)
    const client = fileClient(at.app, () => at.admin.token)
    const read = await decisionReader(at)
    const publish = async () => {
      while (await processOneJob(at.fixture.engine, undefined, { classes: [0] })) { /* No further extraction. */ }
    }
    const span = async () => (await at.fixture.admin.query(
      "SELECT version_id, state, span_method, byte_start, byte_end FROM memory_provenance WHERE entry_id = $1 AND memory_kind = 'fact'", [entry],
    )).rows
    await client.write(path, archive)
    await publish()
    const approval = original.replace("Date:\n", "")
    const plan = (a: string, b: string) => (order === "first" ? [a, b] : [b, a]).join("\n\n")
    const duplicate = plan(approval, archive)
    const copy = await client.write(path, duplicate)
    await publish()
    expect(await span()).toEqual([{ version_id: copy.version_id, state: "live", span_method: null, byte_start: null, byte_end: null }])

    const approved = changed === "approved"
    const edit = await client.write(path, approved
      ? plan(approval.replace("10-03", "10-06"), archive)
      : plan(approval, archive.replace("10-03", "10-07")))
    for (const phase of ["pending", "published"]) {
      if (phase === "published") await publish()
      for (const q of [undefined, releaseLine]) {
        expect.soft((await read(q)).map(row => [row.status, row.quote])).toEqual(approved ? [] : [["confirmed", releaseLine]])
      }
    }
    const start = Buffer.byteLength(duplicate.slice(0, duplicate.indexOf(releaseLine, duplicate.indexOf(approval))))
    expect(await span()).toEqual([{
      version_id: approved ? copy.version_id : edit.version_id, state: approved ? "stale" : "live",
      span_method: approved ? "window" : "first_match", byte_start: start, byte_end: start + Buffer.byteLength(releaseLine),
    }])
    if (approved) {
      const reverted = await client.write(path, original)
      await publish()
      expect(await read(releaseLine)).toMatchObject([{ status: "confirmed", quote: releaseLine }])
      expect(await span()).toMatchObject([{
        version_id: reverted.version_id, state: "live", byte_start: Buffer.byteLength(original) - Buffer.byteLength(releaseLine),
      }])
    }
  })

  test.each([
    ["Approved plan", "first"], ["Approved plan", "last"],
    ["Archived plan", "first"], ["Archived plan", "last"],
    ["Approved plan", "first with two archived copies"], ["Archived plan", "first with two archived copies"],
    ["Approved plan", "last with two archived copies"], ["Archived plan", "last with two archived copies"],
    ["Approved plan", "on both sides"], ["Archived plan", "on both sides"],
    ["Approved plan", "first with two archived copies and less text"], ["Archived plan", "first with two archived copies and less text"],
    ["Approved plan", "last with two archived copies and less text"], ["Archived plan", "last with two archived copies and less text"],
    ["Approved plan", "on both sides and less text"], ["Archived plan", "on both sides and less text"],
    ["Approved plan", "on both sides before removing the last archive"],
    ["Approved plan", "first before moving the archive"],
    ["Approved plan", "first with two archived copies before trimming to one section"],
    ["Archived plan", "last before trimming to one section"], ["Approved plan", "first before trimming to one section"],
    ["Approved plan", "first with intervening edit"],
    ["Approved plan", "first with quick revert"], ["Archived plan", "first with quick revert"],
    ["Approved plan", "first with preface and footer revert"], ["Archived plan", "first with preface and footer revert"],
    ["Approved plan", "first with two archived copies and simultaneous edits"], ["Archived plan", "first with two archived copies and simultaneous edits"],
    ["Approved plan", "last with two archived copies and simultaneous edits"], ["Archived plan", "last with two archived copies and simultaneous edits"],
    ["Approved plan", "first with simultaneous edits"], ["Archived plan", "first with simultaneous edits"],
    ["Approved plan", "last with simultaneous edits"], ["Archived plan", "last with simultaneous edits"],
    ["Approved plan", "first with both edges added"], ["Archived plan", "first with both edges added"],
    ["Approved plan", "first with appended archive"], ["Archived plan", "first with appended archive"],
    ["Approved plan", "first with early review"], ["Archived plan", "first with early review"],
    ["Approved plan", "first with late review"], ["Archived plan", "first with late review"],
    ["Approved plan", "first after restore"], ["Archived plan", "first after restore"],
    ["Approved plan", "first after a second restore"], ["Archived plan", "first after a second restore"],
    ["Approved plan", "first during restore"], ["Archived plan", "first during restore"],
    ["Approved plan", "first with archive revert"],
    ["Approved plan", "first after both changed"], ["Archived plan", "first after both changed"],
    ["Approved plan", "first after adding a copy"], ["Archived plan", "first after adding a copy"],
    ["Approved plan", "last after adding a copy"], ["Archived plan", "last after adding a copy"],
    ["Approved plan", "last with revised title before adding a copy"],
    ["Archived plan", "last with revised title before adding a copy"],
    ["Approved plan", "last with revised title published before adding a copy"],
    ["Archived plan", "last with revised title published before adding a copy"],
    ["Approved plan", "first with revised title published before adding a copy"],
    ["Archived plan", "first with revised title published before adding a copy"],
    ["Approved plan", "first with renamed section before adding a copy"],
    ["Archived plan", "first with renamed section before adding a copy"],
    ["Approved plan", "last with preface after adding a copy"], ["Archived plan", "last with preface after adding a copy"],
    ["Approved plan", "first with progress before adding a copy"], ["Archived plan", "first with progress before adding a copy"],
    ["Approved plan", "last with progress and preface before adding a copy"],
    ["Archived plan", "last with progress and preface before adding a copy"],
    ["Approved plan", "first after shortening"], ["Archived plan", "first after shortening"],
    ["Approved plan", "first after shortening to one prompt"], ["Archived plan", "first after shortening to one prompt"],
    ["Approved plan", "first with outer whitespace"], ["Archived plan", "first with outer whitespace"],
    ["Approved plan", "first before shortening"], ["Archived plan", "first before shortening"],
    ["Archived plan", "last with reflow"],
    ["Archived plan", "first with reflow"], ["Approved plan", "last with reflow"],
  ])("an approval follows its source when only the %s date changes (archive %s)", async (changed, order) => {
    const old = "Ship March 3."
    const approved = changed === "Approved plan" ? "Ship March 6." : old
    const archived = changed === "Archived plan" ? "Ship March 7." : old
    // In the reflow cases the first section supplies the claim and the second gains a note.
    const reflow = order.endsWith("with reflow")
    const citeArchive = order === "first with reflow"
    const cited = citeArchive ? archived : approved
    const statement = (quote: string) => (citeArchive ? "Archived release: " : "Approved release: ") + quote
    let extractions = 0
    const at = await open(ON, {
      configured: true,
      extractFacts: (prompt) => {
        extractions++
        const event = promptEvent(prompt)
        const pattern = citeArchive ? /# Archived plan 📝\s+(Ship March [37]\.)/u : /# Approved plan ✅\s+(Ship March [36]\.)/u
        const quote = pattern.exec(event.text)?.[1]
        const memoryFacts = quote === undefined ? [] : [{
          id: "release", kind: "decision", statement: statement(quote), polarity: "positive", modality: "stated", explicitness: "explicit",
          sources: [{ rawEventId: event.id, quote }],
        }]
        return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
      },
    })
    // Normally each copy starts in its own extraction window. A short initial file can instead
    // have just one occurrence until an edit adds a second, identical sentence.
    const addCopy = order.endsWith("adding a copy")
    const wrap = addCopy && order.includes("preface")
    const progress = order.includes("with progress") ? "Progress 🛰️.\n\n" : ""
    const renamed = order.includes("renamed section")
    const retitle = order.includes("revised title")
    const intro = retitle ? "Release v2 🪐\n\n" : (wrap ? "前言 🪐.\n\n" : "") + progress
    const shorten = order.includes("after shortening")
    const shorter = addCopy || order.endsWith("one prompt") ? 21 : 80
    const repeated = order.includes("two archived copies")
    const bothSides = order.startsWith("on both sides")
    const plan = (archive: string, release: string, lines = 118, withLast = bothSides) => {
      // The separator after the approval can begin with a repeated line.
      const notes = repeated && order.endsWith("simultaneous edits") ? "Notes.\nNotes.\n" : ""
      const background = notes + Array.from({ length: lines }, (_, i) => `Background for the release team with neutral observations ${i}.\n`).join("")
      const a = `# Archived plan 📝\n\n${archive}` + (repeated ? `\n\nPrevious release: ${archive}` : "")
      const b = `# Approved plan ✅\n\n${release}` + (shorten ? "\n\nRelease owner signs off." : "")
      // The last archive stays untouched even when the first one changes.
      if (withLast) return [a, b, `# Earlier plan 📁\n\n${old}`].join(`\n\n${background}\n`)
      return (order.startsWith("last") ? [b, a] : [a, b]).join(`\n\n${background}\n`)
    }
    const path = "/decisions/release.md"
    // If the old file ends at the quote, a new archive can have the same suffix.
    // Shortening the background and dropping a footer breaks both edges at the
    // cited range. The archive at the start is still an exact match.
    const padded = order === "first with outer whitespace"
    const compact = order === "first before shortening" || padded
    const original = compact ? plan(old, old, 130) + "\n\nNotes."
      : retitle ? `Release v1\n\n# Approved plan ✅\n\n${old}`
      : wrap || renamed ? `# Approved plan ✅\n\n${old}`
      : addCopy ? plan("Ship March 7.", old, shorter) : plan(old, old)
    const start = Buffer.byteLength(original.slice(0, original.indexOf(old, original.indexOf(citeArchive ? "# Archived" : "# Approved"))))
    const review = order.endsWith(" review")
    const writer = review ? await at.fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] }) : at.admin
    const entry = await write({ ...at, admin: writer }, path, original)
    const source = await at.fixture.admin.query(
      "SELECT byte_start, span_method FROM memory_provenance WHERE entry_id = $1 AND memory_kind = 'fact'", [entry],
    )
    if (addCopy) expect(extractions).toBe(1)
    expect(source.rows).toEqual([{ byte_start: start, span_method: addCopy ? "first_match" : "window" }])

    const client = fileClient(at.app, () => at.admin.token)
    const publish = async () => {
      while (await processOneJob(at.fixture.engine, undefined, { classes: [0] })) { /* publish without extracting */ }
    }
    const simultaneous = order.endsWith("simultaneous edits")
    const appended = order.endsWith("appended archive")
    const preface = appended || simultaneous || order.endsWith("both edges added") ? "前言 🪐.\n\n" : ""
    // A third copy at EOF has exactly the same suffix as the cited approval.
    const footer = (date: string) => appended ? "\n\n# Earlier plan 📁\n\n" + date
      : preface !== "" || order === "first with intervening edit" ? "\n\nNotes." : ""
    const note = footer(old)
    const gap = order.endsWith("after both changed")
    if (shorten || addCopy) {
      // The next prompt sees both copies. The approval keeps its position or its introduction.
      if (progress) {
        // The quote is still unique. An unrelated edit separates its current and written versions.
        await client.write(path, progress + original)
        await processUntilIdle(at.fixture.engine)
        expect(extractions).toBe(2)
        const prior = await at.fixture.admin.query(
          "SELECT version_id <> written_version_id AS moved, span_method FROM memory_provenance WHERE entry_id = $1 AND memory_kind = 'fact'", [entry],
        )
        expect(prior.rows).toEqual([{ moved: true, span_method: "first_match" }])
      }
      if (renamed || order.includes("title published")) {
        const previous = renamed ? original.replace("# Approved plan ✅", "# Archived plan 📝") : original.replace("Release v1", "Release v2 🪐")
        await client.write(path, previous)
        await publish()
        expect(extractions).toBe(1)
      }
      const text = intro + plan(old, old, shorter)
      const shortened = await client.write(path, text)
      const position = async () => (await at.fixture.admin.query(
        "SELECT version_id, byte_start, span_method FROM memory_provenance WHERE entry_id = $1 AND memory_kind = 'fact'", [entry],
      )).rows
      const expected = [{ version_id: shortened.version_id, byte_start: Buffer.byteLength(text.slice(0, text.indexOf(old, text.indexOf("# Approved")))), span_method: "window" }]
      await publish()
      if (addCopy) expect.soft(await position()).toEqual(expected)
      else expect(await position()).toEqual(expected)
      await processUntilIdle(at.fixture.engine)
      expect.soft(await position()).toEqual(expected)
    }
    if (order.endsWith("revert")) {
      const prefaced = "Preface 🪐.\n\n" + original
      await client.write(path, order.endsWith("archive revert") ? plan("Ship March 7.", old) : prefaced)
      await publish()
      if (order.endsWith("preface and footer revert")) {
        await client.write(path, prefaced + "\n\nReviewed today.")
        await publish()
      }
      const restored = await client.write(path, original)
      await publish()
      const position = await at.fixture.admin.query(
        "SELECT byte_start, span_method, version_id FROM memory_provenance WHERE entry_id = $1 AND memory_kind = 'fact'", [entry],
      )
      expect.soft(position.rows).toEqual([{ byte_start: start, span_method: "window", version_id: restored.version_id }])
    }
    const restore = order.endsWith("restore")
    const trim = order.endsWith("trimming to one section")
    const moveArchive = order.endsWith("moving the archive")
    const checkPending = retitle || renamed || trim || moveArchive || appended || simultaneous || repeated || bothSides || reflow || compact
    const readDecision = review || preface || restore || addCopy || checkPending ? await decisionReader(at) : undefined
    // Save the candidate id while the original file is current. The reviewer may respond after the edit.
    const decision = readDecision ? await readDecision(old) : []
    if (readDecision) expect(decision).toMatchObject([{ memory_id: expect.any(String), quote: old, status: review ? "candidate" : "confirmed" }])
    const location = async () => (await at.fixture.admin.query(
      `SELECT state, version_id, written_version_id, observation_id, span_method, byte_start, byte_end
         FROM memory_provenance WHERE entry_id = $1 AND memory_kind = 'fact'`, [entry],
    )).rows
    const confirm = async () => {
      const before = await location()
      await ok(await send(at, "POST", `/v2/memories/${encodeURIComponent(decision[0]!.memory_id)}/review`, { decision: "confirm" }))
      expect.soft(await location()).toEqual(before)
    }
    const calls = extractions
    if (readDecision && restore) {
      const before = await location()
      // In the second cycle, delete again before the first restore's jobs have run.
      const cycles = order.endsWith("second restore") ? 2 : 1
      for (let i = 0; i < cycles; i++) {
        await ok(await send(at, "DELETE", `/v2/entries/${entry}`))
        await processUntilIdle(at.fixture.engine)
        expect(await readDecision(old)).toEqual([])
        await ok(await send(at, "POST", `/v2/entries/${entry}/restore`))
      }
      if (!order.endsWith("during restore")) {
        await processUntilIdle(at.fixture.engine)
        expect(await readDecision(old)).toMatchObject(decision)
        expect.soft(await location()).toEqual(before)
      }
    } else if (readDecision && !addCopy && !order.endsWith("late review")) {
      await confirm()
      expect(await readDecision(old)).toMatchObject([{ quote: old, status: "confirmed" }])
    }
    if (readDecision && trim) {
      // The first section survives intact. The suffix from the other match is just the quote.
      const kept = original.split("\n\nBackground")[0]!
      const saved = await client.write(path, kept)
      const expected = cited === old ? [{ memory_id: decision[0]!.memory_id, quote: old, status: "confirmed" }] : []
      for (const phase of ["pending", "published"]) {
        if (phase === "published") await publish()
        for (const q of [undefined, old]) {
          const query = q === undefined ? "" : "&q=" + encodeURIComponent(q)
          const list = await ok<{ data: Memory[] }>(await send(at, "GET", `/v2/memories?space_id=${TREE_SPACE}${query}`))
          expect.soft(list.data.map((row) => row.text), phase).toEqual(cited === old ? [statement(old)] : [])
          expect.soft(await readDecision(q), phase).toMatchObject(expected)
        }
      }
      expect.soft(await location()).toMatchObject([cited === old
        ? { state: "live", version_id: saved.version_id, byte_start: start, span_method: "window" }
        : { state: "stale", version_id: saved.previous_version_id, byte_start: start, span_method: "window" }])
      expect(extractions).toBe(calls)
      return
    }
    if (readDecision && (moveArchive || order.endsWith("removing the last archive"))) {
      // Removing the footer makes the approval the last match. Moving the archive
      // to a new footer makes it the first. Reschedule without another extraction.
      const next = (date: string) => moveArchive ? plan("Ship March 7.", date, 118, true) : plan(old, date, 110, false)
      const kept = next(old)
      const saved = await client.write(path, kept)
      expect.soft(await readDecision(old)).toMatchObject([{ quote: old, status: "confirmed" }])
      await publish()
      expect.soft(await readDecision()).toMatchObject([{ quote: old, status: "confirmed" }])
      expect.soft(await location()).toMatchObject([{
        state: "live", version_id: saved.version_id, span_method: "window",
        byte_start: Buffer.byteLength(kept.slice(0, kept.indexOf(old, kept.indexOf("# Approved")))),
      }])
      await client.write(path, next(approved))
      expect.soft(await readDecision(old)).toEqual([])
      await publish()
      expect.soft(await readDecision()).toEqual([])
      expect(extractions).toBe(calls)
      return
    }
    const interim = gap ? await client.write(path, plan("Ship March 7.", "Ship March 6."))
      : note && !simultaneous ? await client.write(path, preface + original + note) : undefined
    if (interim) await publish()
    if (preface && interim) {
      const position = await at.fixture.admin.query(
        "SELECT byte_start, span_method, version_id FROM memory_provenance WHERE entry_id = $1 AND memory_kind = 'fact'", [entry],
      )
      expect.soft(position.rows).toEqual([{ byte_start: start + Buffer.byteLength(preface), span_method: "window", version_id: interim.version_id }])
    }
    if (gap) {
      const listed = await ok<{ data: Memory[] }>(await send(at, "GET", `/v2/memories?space_id=${TREE_SPACE}`))
      expect.soft(listed.data).toEqual([])
    }
    const lines = shorten || addCopy ? shorter : order.endsWith("less text") ? 110 : 118
    const updated = preface + intro + plan(archived, approved, lines) + (reflow ? "\n\nReviewed today." : footer(archived))
    // The buffer retains the ideographic space and NBSP that parsing trims.
    const saved = padded ? "\u3000" + updated + "\u00a0"
      : bothSides ? updated.replaceAll("\n", "\r\n") + "\r\n" : updated
    const edit = await client.write(path, saved)
    // No processing job has run. Only the latest file text can distinguish these two edits.
    if (readDecision && checkPending) {
      const expected = cited === old ? [statement(old)] : []
      for (const q of [undefined, old]) {
        const query = q === undefined ? "" : "&q=" + encodeURIComponent(q)
        const list = await ok<{ data: Memory[] }>(await send(at, "GET", `/v2/memories?space_id=${TREE_SPACE}${query}`))
        expect.soft(list.data.map((row) => row.text), "pending REST").toEqual(expected)
        expect.soft((await readDecision(q)).map((row) => row.text), "pending MCP").toEqual(expected)
      }
      // A saved ID still opens the original fact for review.
      const id = decision[0]!.memory_id
      expect(await ok(await send(at, "GET", `/v2/memories/${encodeURIComponent(id)}`))).toMatchObject({ id, text: statement(old) })
      expect(extractions).toBe(calls)
    }
    const check = async (stage: "published" | "distilled") => {
      const ledger = await at.fixture.admin.query("SELECT version_id FROM entry_distillations WHERE entry_id = $1", [entry])
      expect(ledger.rows).toEqual([{ version_id: stage === "published" ? (interim ?? edit).previous_version_id : edit.version_id }])
      const expected = stage === "published" && cited !== old ? undefined : statement(cited)
      const listed = await ok<{ data: Memory[] }>(await send(at, "GET", `/v2/memories?space_id=${TREE_SPACE}`))
      expect.soft(listed.data.map((fact) => fact.text), stage).toEqual(expected === undefined ? [] : [expected])
      if (readDecision) {
        const rows = await readDecision()
        expect.soft(rows.map((row) => row.text), stage).toEqual(expected === undefined ? [] : [expected])
        expect.soft((await readDecision(old)).map((row) => row.text), stage).toEqual(cited === old ? [statement(old)] : [])
        if (cited === old) expect.soft(rows, stage).toMatchObject([{ quote: old, status: "confirmed" }])
      }
      const version = { entry_id: entry, version_id: edit.version_id }
      const body = await pack(at, "Ship March 3", { space_ids: [TREE_SPACE], budget_tokens: 8_000 })
      if (cited !== old) {
        expect.soft(body.items.map((item) => item.memory?.text), stage).not.toContain(statement(old))
        expect.soft(body.rendered?.text, stage).not.toContain(statement(old))
      }
      for (const [query, date, memory] of [["Archived plan", archived, citeArchive ? expected : undefined], ["Approved plan", approved, citeArchive ? undefined : expected]] as const) {
        // The dates now differ. A knowledge item can show just the date without its heading.
        const item = body.items.find((hit) => hit.text.includes(date))
        expect.soft(item, stage).toMatchObject(version)
        expect.soft(item?.memory?.text, stage).toBe(memory)

        const input = { query, limit: 1, space_ids: [TREE_SPACE] }
        const search = (options: { output?: "memories" } = {}) => send(at, "POST", "/v2/retrieval/search", { ...input, ...options })
        const { data } = await ok<{ data: Item[] }>(await search())
        expect.soft(data[0], stage).toMatchObject(version)
        expect.soft(data[0]?.text, stage).toContain(query)
        expect.soft(data[0]?.text, stage).toContain(date)
        expect.soft(data[0]?.memory?.text, stage).toBe(memory)
        const { memories } = await ok<{ memories: Memory[] }>(await search({ output: "memories" }))
        expect.soft(memories.map((fact) => fact.text), stage).toEqual(memory === undefined ? [] : [memory])
      }
    }

    await publish()
    if (simultaneous) {
      expect(await location()).toMatchObject([cited === old
        ? { state: "live", version_id: edit.version_id, byte_start: Buffer.byteLength(updated.slice(0, updated.indexOf(old))) }
        : { state: "stale", version_id: edit.previous_version_id, byte_start: start, span_method: "window" }])
    }
    if (restore || addCopy || simultaneous) expect(extractions).toBe(calls)
    if (order.endsWith("late review")) await confirm()
    await check("published")
    await processUntilIdle(at.fixture.engine)
    await check("distilled")
  })

  test.each([
    ["Approved", "a progress edit"], ["Archived", "a progress edit"],
    ["Approved", "a prompt change"], ["Archived", "a prompt change"],
    ["Approved", "restoring an archive"], ["Archived", "restoring an archive"],
  ])("a reused approval follows the copy when %s changes after %s", async (changed, after) => {
    let calls = 0
    const at = await open(ON, {
      configured: true,
      extractFacts: (prompt) => {
        calls++
        return distiller.extractFacts(prompt)
      },
    })
    const quote = "Releases ship on 2026-10-03"
    const plan = (past: string, current: string) => `# Archived 📝\n\n${past}\n\n# Approved ✅\n\n${current}`
    const original = plan("Releases ship on 2026-10-07", quote)
    const progress = "进展 🛰️\n\n"
    const donor = "/private/original.md"
    await write(at, donor, original)
    await write(at, donor, progress + original)
    const both = progress + plan(quote, quote)
    const source = await write(at, donor, both)
    const location = async (id: string) => (await at.fixture.admin.query(
      `SELECT p.byte_start, p.span_method, p.version_id = e.current_version_id AS current
         FROM memory_provenance p JOIN entries e ON e.tenant = p.tenant AND e.id = p.entry_id
        WHERE p.entry_id = $1 AND p.memory_kind = 'fact'`, [id],
    )).rows
    const second = [{ byte_start: Buffer.byteLength(both.slice(0, both.lastIndexOf(quote))), span_method: "window", current: true }]
    expect(await location(source)).toEqual(second)
    if (after === "a prompt change") {
      // A new prompt sees the two copies together. The unchanged fact still has its original window.
      const initial = calls
      await at.fixture.admin.query("UPDATE entry_distillations SET fingerprint = 'older-prompt' WHERE entry_id = $1", [source])
      await runDistillBackfill(at.fixture.engine, { limit: 10, ratePerMinute: 600, apply: true, redistillDocumentFiles: true })
      await processUntilIdle(at.fixture.engine)
      expect(calls).toBe(initial + 1)
      expect.soft(await location(source)).toEqual(second)
    }
    const before = calls
    const path = "/decisions/copy.md"
    const entry = await write(at, path, both)
    expect(calls).toBe(before)
    expect.soft(await location(entry)).toEqual(second)

    const read = await decisionReader(at)
    expect(await read()).toMatchObject([{ quote, status: "confirmed" }])
    const text = changed === "Approved" ? plan(quote, "Releases ship on 2026-10-06") : original
    const file = fileClient(at.app, () => at.admin.token)
    const publish = async () => {
      while (await processOneJob(at.fixture.engine, undefined, { classes: [0] })) { /* publish without extracting */ }
      expect(calls).toBe(before)
    }
    const footer = after === "restoring an archive" ? "\n\nReviewed today." : ""
    if (footer) {
      // The footer changes the suffix while the archive edit changes the prefix.
      for (const body of [progress + original, both]) {
        await file.write(path, body + footer)
        await publish()
        expect.soft(await location(entry)).toEqual(second)
        expect.soft(await read(quote)).toMatchObject([{ quote, status: "confirmed" }])
      }
    }
    await file.write(path, progress + text + footer)
    for (const stage of ["pending", "published"]) {
      if (stage === "published") await publish()
      for (const q of [undefined, quote]) {
        const rows = await read(q)
        if (changed === "Approved") expect.soft(rows, stage).toEqual([])
        else expect.soft(rows, stage).toMatchObject([{ quote, status: "confirmed" }])
      }
    }
    expect(await location(source)).toEqual(second)
  })

  test("a repeated quote in one extraction window cannot verify the first hit on a copy", async () => {
    const at = await open(ON)
    const quote = "Releases ship on 2026-10-03"
    const text = `# Archived 📝\n\n${quote}\n\n${"Background for this release.\n".repeat(80)}\n# Approved ✅\n\n${quote}`
    const path = "/decisions/copy.md"
    const donor = await write(at, "/private/original.md", text)
    const copy = await write(at, path, text)
    const positions = await at.fixture.admin.query(
      "SELECT state, span_method, byte_start, byte_end FROM memory_provenance WHERE entry_id = ANY($1::text[]) AND memory_kind = 'fact'", [[donor, copy]],
    )
    const unlocated = { state: "live", span_method: null, byte_start: null, byte_end: null }
    expect.soft(positions.rows).toEqual([unlocated, unlocated])

    const read = await decisionReader(at)
    await fileClient(at.app, () => at.admin.token).write(path, text.replace(quote, "Releases ship on 2026-10-07"))
    while (await processOneJob(at.fixture.engine, undefined, { classes: [0] })) { /* publish without extracting */ }
    expect(await read(quote)).toMatchObject([{ quote, status: "confirmed" }])
  })

  test("a reused window for one fact preserves the recipient's other verified quote", async () => {
    const at = await open(ON)
    const date = "Releases ship on 2026-10-03"
    const ttl = "The cart cache TTL is 300 seconds"
    const plan = (archivedDate: string, archivedTtl: string) =>
      `# Archived 📝\n\n${archivedDate}\n${archivedTtl}\n\n# Approved ✅\n\n${date}\n${ttl}`
    const both = plan(date, ttl)
    const donor = "/private/original.md"
    const recipient = "/decisions/copy.md"
    const positions = async (id: string) => (await at.fixture.admin.query(
      `SELECT span_method, byte_start, byte_end FROM memory_provenance
        WHERE entry_id = $1 AND memory_kind = 'fact' ORDER BY byte_start`, [id],
    )).rows
    const last = (q: string) => {
      const start = Buffer.byteLength(both.slice(0, both.lastIndexOf(q)))
      return { span_method: "window", byte_start: start, byte_end: start + Buffer.byteLength(q) }
    }
    // The donor started with two dates. Only the cache decision has a verified position.
    await write(at, donor, plan(date, "Old cache policy"))
    const original = await write(at, donor, both)
    expect(await positions(original)).toEqual([
      last(ttl), { span_method: null, byte_start: null, byte_end: null },
    ])
    const fresh = await write(at, "/decisions/fresh.md", both)
    expect.soft(await positions(fresh)).toEqual(await positions(original))
    // Publication can verify both quotes on an existing file. Reuse must not lose the date.
    await write(at, recipient, plan("Old date", "Old cache policy"))
    const edited = await write(at, recipient, both)
    expect(await positions(edited)).toEqual([last(date), last(ttl)])
  })

  test.each([
    ["Archived", "original"], ["Approved", "original"],
    ["Archived", "same-byte copy"], ["Approved", "same-byte copy"],
  ])("editing %s keeps the other fact when both cite the same sentence (%s)", async (changed, file) => {
    let extractions = 0
    const at = await open(ON, {
      configured: true,
      extractFacts: (prompt) => {
        extractions++
        const event = promptEvent(prompt)
        const match = /# (Archived|Approved) plan (?:📝|✅)\s+(Ship March [367]\.)/u.exec(event.text)
        const memoryFacts = match === null ? [] : [{
          id: "release", kind: "decision", statement: `${match[1]} release: ${match[2]}`, polarity: "positive", modality: "stated", explicitness: "explicit",
          sources: [{ rawEventId: event.id, quote: match[2] }],
        }]
        return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
      },
    })
    const path = "/decisions/release.md"
    const quote = "Ship March 3."
    const archive = "# Archived plan 📝\n\n"
    const background = Array.from({ length: 118 }, (_, i) => `Background for the release team with neutral observations ${i}.\n`).join("")
    const prefix = `${archive}${quote}\n\n${background}\n# Approved plan ✅\n\n`
    const copy = file === "same-byte copy"
    if (copy) await write(at, "/original.md", prefix + quote)
    const calls = extractions
    const entry = await write(at, path, prefix + quote)
    if (copy) {
      expect(calls).toBeGreaterThan(1)
      expect(extractions).toBe(calls)
    }
    const source = await at.fixture.admin.query(
      `SELECT f.statement, p.byte_start, p.span_method FROM memory_provenance p
         JOIN facts f ON f.tenant = p.tenant AND f.id = p.memory_id
        WHERE p.entry_id = $1 AND p.memory_kind = 'fact' ORDER BY p.byte_start`, [entry],
    )
    expect.soft(source.rows).toEqual([
      { statement: `Archived release: ${quote}`, byte_start: Buffer.byteLength(archive), span_method: "window" },
      { statement: `Approved release: ${quote}`, byte_start: Buffer.byteLength(prefix), span_method: "window" },
    ])

    const archiveChanged = changed === "Archived"
    const content = archiveChanged ? prefix.replace(quote, "Ship March 7.") + quote : prefix + "Ship March 6."
    const edit = await fileClient(at.app, () => at.admin.token).write(path, content + "\n\nReviewed today.")
    while (await processOneJob(at.fixture.engine, undefined, { classes: [0] })) { /* publish without extracting */ }
    const ledger = await at.fixture.admin.query("SELECT version_id FROM entry_distillations WHERE entry_id = $1", [entry])
    expect(ledger.rows).toEqual([{ version_id: edit.previous_version_id }])
    const expected = [`${archiveChanged ? "Approved" : "Archived"} release: ${quote}`]
    if (copy) {
      // The original still supports both facts. A reader scoped to the copy must see only the surviving one.
      const read = await decisionReader(at)
      for (const query of [undefined, quote]) {
        const rows = await read(query)
        expect.soft(rows.map((row) => row.text)).toEqual(expected)
        expect.soft(rows).toMatchObject([{ quote, status: "confirmed" }])
      }
      return
    }
    const listed = await ok<{ data: Memory[] }>(await send(at, "GET", `/v2/memories?space_id=${TREE_SPACE}`))
    expect(listed.data.map((fact) => fact.text)).toEqual(expected)
  })

  test("on: the passage becomes the fact's quote, cited by the same entry and version, with the statement and source counts", async () => {
    const at = await open(ON)
    const ids = [await write(at, "/design/cache.md", CACHE), await write(at, "/design/cache-copy.md", CACHE)]
    const body = await pack(at, "What is the cart cache TTL?")
    // The two byte-identical files are one item (the other is named in its `duplicate` flag).
    const item = knowledgeItems(body).find((candidate) => ids.includes(candidate.entry_id))
    expect(item, JSON.stringify(body.items)).toBeDefined()
    expect(item?.text).toBe("The cart cache TTL is 300 seconds.")
    expect(item?.memory).toMatchObject({ text: "The cart cache TTL is 300 seconds", sources: { files: 2, independent: 1 } })
    expect(body.route.rules_fired.some((rule) => rule.startsWith("knowledge:items:"))).toBe(true)
    expect(body.rendered?.text).toContain("Fact: as quoted · in 2 files, 1 independent")
    // The citation resolves: the quote stands at that version of that file.
    const read = await send(at, "GET", `${SPACE}/files?path=${encodeURIComponent(item?.path ?? "")}&version=${item?.version_id ?? ""}`)
    expect(read.status).toBe(200)
    expect(await read.text()).toContain(item?.text ?? "-")
  })

  test("off, or without the knowledge map: the pack is the passage as before, and on costs fewer tokens", async () => {
    const task = "What is the cart cache TTL?"
    const on = await open(ON)
    await write(on, "/design/cache.md", CACHE)
    const withKnowledge = await pack(on, task)
    await on.fixture.close()
    opened = undefined
    for (const env of [OFF, { ...ON, MIRABASE_KNOWLEDGE_MAP: "off" }]) {
      const at = await open(env)
      await write(at, "/design/cache.md", CACHE)
      const body = await pack(at, task)
      expect(knowledgeItems(body)).toEqual([])
      expect(body.route.rules_fired.some((rule) => rule.startsWith("knowledge:"))).toBe(false)
      expect(body.items.some((item) => item.text.includes("Eviction is least recently used"))).toBe(true)
      expect(withKnowledge.tokens_used).toBeLessThan(body.tokens_used)
      await at.fixture.close()
      opened = undefined
    }
  })

  test("a passage the fact does not cover stays a passage", async () => {
    const at = await open(ON)
    await write(at, "/design/cache.md", CACHE.replace("\n\nReleases", " Releases"))
    const body = await pack(at, "cart cache TTL and eviction policy across the fleet")
    expect(knowledgeItems(body)).toEqual([])
    expect(body.items.some((item) => item.text.includes("least recently used"))).toBe(true)
  })

  test("the docs quickstart: a fact quoting one line does not replace a passage whose other line answers the task", async () => {
    const at = await open(ON)
    await write(at, "/notes/launch.md", "The launch is on March 14.\nTina owns the checklist.\n")
    for (const extra of [{}, { render: "json" }]) {
      const body = await pack(at, "When is the launch, and who owns the checklist?", extra)
      expect(knowledgeItems(body)).toEqual([])
      expect(body.items.some((item) => item.text.includes("March 14") && item.text.includes("Tina owns the checklist")), JSON.stringify(body.items)).toBe(true)
    }
    // Asked about the line the fact quotes, the passage still becomes the knowledge item.
    const narrow = await pack(at, "Who owns the checklist?")
    expect(knowledgeItems(narrow).map((item) => item.text)).toEqual(["Tina owns the checklist."])
  })

  test("as_of: nothing is replaced and the rule says why", async () => {
    const at = await open(ON)
    await write(at, "/design/cache.md", CACHE)
    const body = await pack(at, "What is the cart cache TTL?", { as_of: new Date(Date.now() + 1000).toISOString() })
    expect(knowledgeItems(body)).toEqual([])
    expect(body.route.rules_fired).toContain("knowledge:skipped:as_of")
  })

  test("a forgotten fact is no knowledge item; the passage comes back", async () => {
    const at = await open(ON)
    const cache = await write(at, "/design/cache.md", CACHE)
    const first = knowledgeItems(await pack(at, "What is the cart cache TTL?")).find((item) => item.entry_id === cache)
    expect(first?.memory?.id).toBeDefined()
    const forget = await send(at, "DELETE", `/v2/memories/${encodeURIComponent(first?.memory?.id ?? "")}`)
    expect(forget.status, await forget.clone().text()).toBeLessThan(300)
    await processUntilIdle(at.fixture.engine)
    const after = await pack(at, "What is the cart cache TTL?")
    expect(knowledgeItems(after)).toEqual([])
    expect(JSON.stringify(after.items.map((item) => item.memory))).not.toContain(first?.memory?.id ?? "-")
  })

  test("a member with a read root: source counts cover only what the member can read", async () => {
    const at = await open(ON)
    await write(at, "/design/cache.md", CACHE)
    await write(at, "/hidden/cache-copy.md", CACHE)
    await ok(await send(at, "PUT", `${SPACE}/members/principal-carol`, { role: "viewer", read_root: "/design" }))
    const carol = await at.fixture.seedKey({ principalId: "principal-carol", capabilities: ["knowledge:read"] })
    const owner = knowledgeItems(await pack(at, "What is the cart cache TTL?"))
    expect(owner.map((item) => item.memory?.sources?.files)).toContain(2)
    const member = await pack(at, "What is the cart cache TTL?", {}, carol.token)
    const items = knowledgeItems(member)
    expect(items.length).toBeGreaterThan(0)
    for (const item of items) expect(item.memory?.sources).toEqual({ files: 1, independent: 1 })
    expect(JSON.stringify(member)).not.toContain("/hidden")
  })

  test("a key with a metadata scope and a Space-narrowed key: copies they cannot read are not counted", async () => {
    const at = await open(ON)
    const put = async (path: string, metadata: Readonly<Record<string, string>>, space = TREE_SPACE): Promise<void> => {
      const response = await at.app.request(`/v2/spaces/${space}/files?path=${encodeURIComponent(path)}&metadata=${encodeURIComponent(JSON.stringify(metadata))}`, {
        method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": "text/markdown" }), body: CACHE,
      })
      expect(response.status, await response.clone().text()).toBeLessThan(300)
      await processUntilIdle(at.fixture.engine)
    }
    await put("/a/cache.md", { customer: "a" })
    await put("/b/cache.md", { customer: "b" })
    const other = await ok<{ id: string }>(await send(at, "POST", "/v2/spaces", { name: "private" }), 201)
    await put("/c/cache.md", { customer: "a" }, other.id)
    const scoped = await ok<{ token: string }>(await send(at, "POST", "/v2/api-keys", {
      actor_id: "principal-alice", name: "scoped", metadata_scope: { customer: "a" }, grant_capabilities: ["knowledge:read"],
    }), 201)
    const narrowed = await at.fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [TREE_SPACE] })
    const owner = knowledgeItems(await pack(at, "What is the cart cache TTL?", { space_ids: [TREE_SPACE] }))
    expect(owner.map((item) => item.memory?.sources?.files)).toContain(2)
    const scopedItems = knowledgeItems(await pack(at, "What is the cart cache TTL?", { space_ids: [TREE_SPACE] }, scoped.token))
    expect(scopedItems.length).toBeGreaterThan(0)
    for (const item of scopedItems) expect(item.memory?.sources).toEqual({ files: 1, independent: 1 })
    const narrowedPack = await pack(at, "What is the cart cache TTL?", {}, narrowed.token)
    for (const item of knowledgeItems(narrowedPack)) expect(item.memory?.sources?.files).toBe(2)
    expect(JSON.stringify(narrowedPack)).not.toContain(other.id)
  })
})
