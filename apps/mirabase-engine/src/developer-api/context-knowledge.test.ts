import { afterEach, describe, expect, test, vi } from "vitest"

import type { AnswerProvider, ExtractionResult, FactExtractor } from "../adapters/llm.js"
import * as knowledge from "../cloud-api/knowledge-view.js"
import { processOneJob, processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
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

const SCRIPT: readonly (readonly [quote: string, id: string, statement: string, validFrom?: string])[] = [
  ["The cart cache TTL is 300 seconds", "ttl", "The cart cache TTL is 300 seconds"],
  ["Releases ship on 2019-10-03", "previous", "Releases ship on 2019-10-03", "2019-10-03T00:00:00Z"],
  ["Releases ship on 2026-10-03", "release", "Releases ship on 2026-10-03"],
  // The docs quickstart's file: a fact from its second line only.
  ["Tina owns the checklist.", "checklist", "Tina owns the launch checklist"],
]

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const memoryFacts = SCRIPT.flatMap(([quote, id, statement, validFrom]) => !event.text.includes(quote) ? [] : [{
      id, kind: "decision", statement, validFrom, polarity: "positive", modality: "stated", explicitness: "explicit", sources: [{ rawEventId: event.id, quote }],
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

async function open(env: Readonly<Record<string, string>>, answerer?: AnswerProvider): Promise<Opened> {
  const fixture = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(),
    ...(answerer === undefined ? {} : { answerer }),
    engineOverrides: {
      distiller,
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
  test.each(["context", "answer", "answer at expiry"] as const)("rechecks the release date's validity before returning the %s", async (mode) => {
    const date = "Releases ship on 2019-10-03"
    const question = "When do releases ship according to /plan.md?"
    const until = mode === "answer at expiry" ? "2099-10-04T00:00:00.000000Z" : "2019-10-04T00:00:00.000000Z"
    const at: Opened = await open(ON, {
      async generateAnswer(_question, contexts) {
        if (mode === "answer at expiry") clock.mockReturnValue(Date.parse(until))
        else await close()
        return { kind: "generated", answer: `${date} [${contexts[0]?.label}].` }
      },
    })
    await write(at, "/plan.md", `# Plan\n\n${date}.\n`)
    const read = async () => knowledgeItems(await pack(at, question)).find((item) => item.memory?.text === date)
    const before = await read()
    if (!before?.memory) throw new Error("expected a release memory")
    expect(before.memory).not.toHaveProperty("valid_to")
    const route = `/v2/memories/${encodeURIComponent(before.memory.id)}`
    const close = async () => {
      await ok(await send(at, "PATCH", route, { valid_to: until }))
    }

    const clock = vi.spyOn(Date, "now")
    try {
      if (mode === "context") {
        // Close the memory after the first read. Neither the file nor the statement changes.
        const load = knowledge.readContextKnowledgeFacts
        const facts = vi.spyOn(knowledge, "readContextKnowledgeFacts").mockImplementationOnce(async (...args) => {
          const result = await load(...args)
          await close()
          return result
        })
        try {
          expect(await read()).toMatchObject({
            version_id: before.version_id, memory: { id: before.memory.id, valid_to: until },
            flags: expect.arrayContaining([{ type: "stale" }]),
          })
        } finally {
          facts.mockRestore()
        }
      } else {
        if (mode === "answer at expiry") await close()
        const response = await send(at, "POST", "/v2/retrieval/answer", { question, tier: "fast" })
        expect(response.status).toBe(409)
        expect(await response.json()).toMatchObject({ error: { code: "evidence_changed" } })
      }
      expect(await read()).toMatchObject({ memory: { id: before.memory.id, valid_to: until } })
    } finally {
      clock.mockRestore()
    }
  })

  test("a late edit to a second file cannot corroborate the date in a context pack", async () => {
    const at = await open(ON)
    const writer = { ...at, admin: await at.fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] }) }
    const date = "Releases ship on 2026-10-03"
    const plan = await write(at, "/design/plan.md", `# Plan\n\n${date}.\n`)
    const path = "/calendar.md"
    await write(writer, path, `# Calendar\n\n${date}.\n`)
    const read = async (token?: string) => {
      const body = await pack(at, "When do releases ship according to /design/plan.md?", {}, token)
      const item = knowledgeItems(body).find((hit) => hit.entry_id === plan)
      expect(item?.memory?.text).toBe(date)
      return { sources: item?.memory?.sources, rendered: body.rendered?.text }
    }
    const one = { files: 1, independent: 1 }
    const two = { files: 2, independent: 2 }
    expect((await read()).sources).toEqual(one)
    const { rows } = await at.fixture.admin.query<{ id: string }>("SELECT id FROM facts WHERE review_state = 'pending' AND statement = $1", [date])
    expect(rows).toHaveLength(1)
    await ok(await send(at, "POST", `/v2/memories/${encodeURIComponent(rows[0]!.id)}/review`, { decision: "confirm" }))
    await ok(await send(at, "PUT", `${SPACE}/members/principal-carol`, { role: "viewer", read_root: "/design" }))
    const carol = await at.fixture.seedKey({ principalId: "principal-carol", capabilities: ["knowledge:read"] })
    expect((await read(carol.token)).sources).toEqual(one)
    expect((await read()).sources).toEqual(two)

    // The plan stays current. Change only the calendar after counting its support, before the final evidence check.
    const load = knowledge.readContextKnowledgeFacts
    const counted = vi.spyOn(knowledge, "readContextKnowledgeFacts").mockImplementationOnce(async (...args) => {
      const facts = await load(...args)
      await ok(await at.app.request(`${SPACE}/files?path=${encodeURIComponent(path)}`, {
        method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": "text/markdown" }),
        body: "# Calendar\n\nReleases ship on 2026-10-19.\n",
      }))
      return facts
    })
    try {
      const during = await read()
      expect(counted.mock.calls[0]?.[2]).toBeDefined()
      expect(counted.mock.calls[1]?.[2]).toEqual(counted.mock.calls[0]?.[2])
      expect.soft(during.sources).toEqual(one)
      expect.soft(during.rendered).not.toContain("in 2 files")
    } finally {
      counted.mockRestore()
    }
    expect((await read()).sources).toEqual(one)
    await processUntilIdle(at.fixture.engine)
    expect((await read()).sources).toEqual(one)
  })

  test("a file that drops a date stops counting as independent support before the next extraction", async () => {
    const at = await open(ON)
    const original = "Releases ship on 2026-10-03."
    const plan = await write(at, "/plan.md", "# Release plan\n\n" + original + "\n")
    const path = "/calendar.md"
    const calendar = await write(at, path, "# Calendar\n\n" + original + "\n")
    const read = async () => {
      const body = await pack(at, "When do releases ship according to /plan.md?")
      const item = knowledgeItems(body).find((i) => i.text === original)
      expect(item, JSON.stringify(body.items)).toBeDefined()
      return { entry: item?.entry_id, sources: item?.memory?.sources, rendered: body.rendered?.text }
    }
    expect((await read()).sources).toEqual({ files: 2, independent: 2 })
    const edit = await ok<{ version_id: string }>(await at.app.request(`${SPACE}/files?path=${encodeURIComponent(path)}`, {
      method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": "text/markdown" }),
      body: "# Calendar\n\nReleases ship on 2026-10-19.\n",
    }))
    expect.soft((await read()).sources).toEqual({ files: 1, independent: 1 })
    const published = async () => (await at.fixture.admin.query(
      "SELECT 1 FROM entries WHERE id = $1 AND current_version_id = $2", [calendar, edit.version_id],
    )).rows.length > 0
    for (let step = 0; step < 30 && !await published(); step++) {
      expect(await processOneJob(at.fixture.engine, undefined, { classes: [0] })).toBe(true)
    }
    expect(await published()).toBe(true)
    const after = await read()
    expect(after.entry).toBe(plan)
    expect.soft(after.sources).toEqual({ files: 1, independent: 1 })
    expect.soft(after.rendered).not.toContain("in 2 files")
    await processUntilIdle(at.fixture.engine)
    expect((await read()).sources).toEqual({ files: 1, independent: 1 })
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
