import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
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

describe("knowledge items in the context pack", () => {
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

  test.each([
    ["Monday", 118, "window"], ["Friday", 118, "window"], ["Monday", 46, "window"], ["Friday", 46, "window"],
    ["Monday", 48, "window"], ["Monday", 47, "unlocated"], ["Friday", 47, "unlocated"], ["Monday", 47, "first_match"],
    ["Monday", 118, "previous document"],
  ] as const)("the approved decision stays off the %s archive (%i lines apart, %s)", async (archived, lines, location) => {
    const quote = "The release is on Monday."
    const statement = "The approved release is on Monday."
    const at = await open(ON, {
      configured: true,
      extractFacts: (prompt) => {
        const event = promptEvent(prompt)
        const memoryFacts = event.text.includes("Approved plan") ? [{
          id: "release", kind: "decision", statement, polarity: "positive", modality: "stated", explicitness: "explicit",
          sources: [{ rawEventId: event.id, quote }],
        }] : []
        return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
      },
    })
    // Only the 118-line gap separates the quotes into different prompts. The appendix adds a later prompt.
    const line = lines === 48 ? "记录发布团队的背景资料，不涉及具体时间。".repeat(3) : "Background for the release team with neutral observations."
    const prefix = `# Archived plan 📝\n\nThe release is on ${archived}.\n\n` + (line + "\n").repeat(lines) + "\n# Approved plan ✅\n\n"
    if (lines === 48) {
      expect(Buffer.byteLength(prefix)).toBeGreaterThan(6_000)
      expect((prefix + quote).length).toBeLessThan(6_000)
    }
    const appendix = location === "window" ? "" : "\n\n# Appendix\n\n" + "More details for the team are available in the printed handbook.\n".repeat(100)
    const entry = await write(at, "/decisions/release.md", prefix + quote + appendix)
    const ambiguous = (lines !== 118 && archived === "Monday") || location === "previous document"
    if (location === "previous document") {
      // A quick revert can leave the right version ID with the archive position and hash of the intervening text.
      const start = Buffer.byteLength(prefix.slice(0, prefix.indexOf(quote)))
      const previous = prefix.slice(0, prefix.indexOf(quote)) + quote
      const proof = await at.fixture.admin.query(
        `UPDATE memory_provenance SET span_method = 'first_match', byte_start = $2, byte_end = $3,
            document_hash = encode(sha256(convert_to($4, 'UTF8')), 'hex')
          WHERE entry_id = $1 AND memory_kind = 'fact' AND state = 'live' RETURNING byte_start`,
        [entry, start, start + Buffer.byteLength(quote), previous],
      )
      expect(proof.rows).toEqual([{ byte_start: start }])
    } else if (location !== "window") {
      // Simulate live evidence with no location or only the first match in the file after an edit.
      const start = location === "unlocated" ? null : Buffer.byteLength(prefix.slice(0, prefix.indexOf(quote)))
      const proof = await at.fixture.admin.query(
        `UPDATE memory_provenance SET span_method = $2, byte_start = $3, byte_end = $4
          WHERE entry_id = $1 AND memory_kind = 'fact' AND state = 'live' RETURNING document_hash`,
        [entry, start === null ? null : location, start, start === null ? null : start + Buffer.byteLength(quote)],
      )
      expect(proof.rows).toEqual([{ document_hash: expect.any(String) }])
    } else if (!ambiguous) {
      const proof = await at.fixture.admin.query(
        "SELECT byte_start, span_method FROM memory_provenance WHERE entry_id = $1 AND memory_kind = 'fact'", [entry],
      )
      expect(proof.rows).toEqual([{ byte_start: Buffer.byteLength(prefix), span_method: "window" }])
    }
    const expected = ambiguous ? undefined : statement
    for (const task of ["When is the release according to /decisions/release.md?", "Archived plan approved plan"]) {
      // Allow enough tokens for both CJK passages so the assertion also checks the second copy.
      const { items } = await pack(at, task, { space_ids: [TREE_SPACE], ...(lines === 48 || appendix !== "" ? { budget_tokens: 8_000 } : {}) })
      const archive = items.find((item) => item.text.includes("Archived plan"))
      expect.soft(archive?.text).toContain(`The release is on ${archived}.`)
      expect.soft(archive?.text).not.toContain("Approved plan")
      expect.soft(archive?.memory).toBeUndefined()
      // Knowledge narrowing can reduce the approved passage to just its quote.
      const approved = items.find((item) => item.text.includes("Approved plan") || item.text === quote)
      expect.soft(approved, JSON.stringify({ task, passages: items.map((item) => item.text.slice(0, 64)) })).toBeDefined()
      expect.soft(approved?.memory?.text).toBe(expected)
    }

    // Limit retrieval to a single passage. Neither output should transfer a decision to the archive.
    for (const query of ["Archived plan", "Approved plan"]) {
      const input = { query, limit: 1, space_ids: [TREE_SPACE] }
      const search = (options: { output?: "memories" } = {}) => send(at, "POST", "/v2/retrieval/search", { ...input, ...options })
      const { data } = await ok<{ data: Item[] }>(await search())
      expect.soft(data[0]?.text).toContain(query)
      const memory = query === "Approved plan" ? expected : undefined
      expect.soft(data[0]?.memory?.text).toBe(memory)
      const { memories } = await ok<{ memories: Memory[] }>(await search({ output: "memories" }))
      expect.soft(memories.map((item) => item.text)).toEqual(memory === undefined ? [] : [memory])
    }
  })

  test("a shared opening sentence cannot put an approval on a passage with a different date", async () => {
    const quote = "Ship March 3."
    const statement = "Approved release: " + quote
    const at = await open(ON, {
      configured: true,
      extractFacts: (prompt) => {
        const event = promptEvent(prompt)
        const memoryFacts = event.text.includes("Approved plan") ? [{
          id: "release", kind: "decision", statement, polarity: "positive", modality: "stated", explicitness: "explicit",
          sources: [{ rawEventId: event.id, quote }],
        }] : []
        return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
      },
    })
    // The approved chunk starts with a sentence that occurs in the archive too.
    const background = "Background for the release team with neutral observations.\n".repeat(118)
    await write(at, "/decisions/release.md", "# Archived plan 📝\n\nShip March 7.\n\n" + background
      + "\n# Approved plan ✅\n\n[Release:\n" + quote + "\n](/plan)")
    const { items } = await pack(at, "Archived plan", { space_ids: [TREE_SPACE], budget_tokens: 8_000 })
    const archive = items.find((item) => item.text.includes("Archived plan"))
    expect(archive?.text).toContain("Ship March 7.")
    expect(archive?.text).not.toContain(quote)
    expect.soft(archive?.memory).toBeUndefined()
    expect(items.find((item) => item.text.includes(quote))?.memory?.text).toBe(statement)
  })

  test("after an edit a second quote in the approved plan cannot support the archive", async () => {
    const date = "The release is on Monday."
    const signoff = "The board signed off."
    const statement = "The approved release is on Monday."
    const at = await open(ON, {
      configured: true,
      extractFacts: (prompt) => {
        const event = promptEvent(prompt)
        const memoryFacts = event.text.includes(signoff) ? [{
          id: "release", kind: "decision", statement, polarity: "positive", modality: "stated", explicitness: "explicit",
          sources: [date, signoff].map((quote) => ({ rawEventId: event.id, quote })),
        }] : []
        return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
      },
    })
    const path = "/decisions/release.md"
    const text = `# Archived plan 📝\n\n${date}\n\n` + "Background for the release team with neutral observations.\n".repeat(118)
      + `\n# Approved plan ✅\n\n${date} ${signoff}`
    const entry = await write(at, path, text)
    const edit = await fileClient(at.app, () => at.admin.token).write(path, text + "\n\nVenue notes.")
    // Publish without re-extracting. Only the sign-off has a unique location after the edit.
    while (await processOneJob(at.fixture.engine, undefined, { classes: [0] })) { /* drain foreground work */ }
    const proof = await at.fixture.admin.query(
      `SELECT o.quote, p.span_method, p.byte_start FROM memory_provenance p
         JOIN observations o ON o.tenant = p.tenant AND o.id = p.observation_id
        WHERE p.entry_id = $1 AND p.version_id = $2 AND p.state = 'live' AND p.memory_kind = 'fact'`, [entry, edit.version_id],
    )
    expect(proof.rows).toHaveLength(2)
    expect(proof.rows).toContainEqual(expect.objectContaining({ quote: date }))
    expect(proof.rows).toContainEqual({ quote: signoff, span_method: "first_match", byte_start: Buffer.byteLength(text.slice(0, text.indexOf(signoff))) })

    const { items } = await pack(at, `When is the release according to ${path}?`, { budget_tokens: 8_000 })
    const archive = items.find((item) => item.text.includes("Archived plan"))
    expect(archive?.text).toContain(date)
    expect(archive?.text).not.toContain(signoff)
    expect.soft(archive?.memory).toBeUndefined()
    expect.soft(items.find((item) => item.text.includes(signoff))?.memory?.text).toBe(statement)
    const input = { query: "Archived plan", limit: 1, space_ids: [TREE_SPACE], output: "memories" }
    const result = await ok<{ memories: Memory[] }>(await send(at, "POST", "/v2/retrieval/search", input))
    expect(result.memories).toEqual([])

    // If the date's range belongs to an older document, the valid sign-off still supports only the approved passage.
    const outdated = await at.fixture.admin.query(
      `UPDATE memory_provenance p SET document_hash = encode(sha256(convert_to($3, 'UTF8')), 'hex')
         FROM observations o WHERE o.tenant = p.tenant AND o.id = p.observation_id AND o.quote = $2
          AND p.entry_id = $1 AND p.memory_kind = 'fact' AND p.state = 'live' RETURNING o.quote`,
      [entry, date, text],
    )
    expect(outdated.rows).toEqual([{ quote: date }])
    const again = await pack(at, `When is the release according to ${path}?`, { budget_tokens: 8_000 })
    const archived = again.items.find((item) => item.text.includes("Archived plan"))
    expect(archived?.text).toContain(date)
    expect(archived?.memory).toBeUndefined()
    expect(again.items.find((item) => item.text.includes(signoff))?.memory?.text).toBe(statement)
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
