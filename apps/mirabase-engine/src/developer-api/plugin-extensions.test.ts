import { fileURLToPath } from "node:url"

import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { configureExtraction } from "../adapters/extraction.js"
import { fileParserRegistry } from "../adapters/registry/file-parsers.js"
import { hookRegistry } from "../adapters/registry/hooks.js"
import { forgetLoadedPluginsForTest, loadProviderPlugins, registerProviderPlugin } from "../adapters/registry/plugins.js"
import { DeveloperContextResponseSchema, type DeveloperContextResponse } from "../cloud-api/resources/developer-retrieval-contract.js"
import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"

// File parser plugins and processing hooks through the real pipeline: real routes, a real key, a real database, the
// real parse stage and extraction worker. The two example plugins are loaded from their files the way a deployment
// loads them (MIRABASE_PROVIDER_PLUGINS).

const ICS = fileURLToPath(new URL("../adapters/fixtures/example-ics-parser-plugin.mjs", import.meta.url))
const PII = fileURLToPath(new URL("../adapters/fixtures/example-pii-redaction-plugin.mjs", import.meta.url))
const CALENDAR = [
  "BEGIN:VCALENDAR", "X-WR-CALNAME:Team calendar", "BEGIN:VEVENT", "SUMMARY:Quarterly design review",
  "DTSTART:20261121T140000Z", "LOCATION:Room 4", "DESCRIPTION:Organizer ada@example.com brings the mockups.", "END:VEVENT", "END:VCALENDAR",
].join("\r\n")
const CONTACT = "# Launch contacts\n\nThe launch owner is Ada Lovelace. Write to ada@example.com or call +1 415 555 0100 about the launch checklist.\n"

// Written in two halves: the repository's secret scan flags the header of a key block wherever it appears whole.
const keyHeader = (kind: string): string => `${"-".repeat(5)}BEGIN ${kind}PRIVATE ${"KEY"}${"-".repeat(5)}`

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient
/** The evidence texts each answer model call received (`POST /v2/retrieval/answer`). */
let answerCalls: string[][]

beforeEach(async () => {
  answerCalls = []
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    // A stub model that cites the first evidence and records what it was shown.
    answerer: {
      async generateAnswer(_question, contexts) {
        answerCalls.push(contexts.map((context) => context.text))
        return { kind: "generated", answer: `Ada Lovelace owns it [${contexts[0]?.label ?? "c1"}].` }
      },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
  files = fileClient(app, () => admin.token)
})

afterEach(async () => {
  fileParserRegistry.clear()
  hookRegistry.clear()
  forgetLoadedPluginsForTest()
  await configureExtraction(undefined)
  await fixture.close()
})

const load = (...paths: string[]) => loadProviderPlugins({ MIRABASE_PROVIDER_PLUGINS: paths.join(",") })
const get = async <T = Json>(path: string): Promise<T> => {
  const response = await app.request(path, { headers: keyHeaders(admin.token) })
  expect(response.status, await response.clone().text()).toBe(200)
  return await response.json() as T
}
const post = (path: string, body: Json) => Promise.resolve(app.request(path, { method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify(body) }))
async function context(body: Json): Promise<DeveloperContextResponse> {
  const response = await post("/v2/retrieval/context", { tier: "fast", ...body })
  expect(response.status, await response.clone().text()).toBe(200)
  return DeveloperContextResponseSchema.parse(await response.json())
}
async function search(query: string): Promise<readonly { readonly entry_id: string; readonly text?: string }[]> {
  const response = await post("/v2/retrieval/search", { query })
  expect(response.status, await response.clone().text()).toBe(200)
  return ((await response.json()) as { data: readonly { entry_id: string; text?: string }[] }).data
}
const documentOf = async (versionId: string) => (await fixture.admin.query<{ content: string; content_format: string; title: string | null; meta: Json }>(
  "SELECT content, content_format, title, meta FROM documents WHERE version_id = $1", [versionId])).rows[0]
const chunkTexts = async (versionId: string) => (await fixture.admin.query<{ text: string }>(
  "SELECT c.text FROM chunks c JOIN documents d ON d.id = c.document_id WHERE d.version_id = $1", [versionId])).rows.map((row) => row.text)

describe("a file parser plugin in the pipeline", () => {
  test("a .ics file is parsed by the plugin, indexed as its output and found by what an event says", async () => {
    await load(ICS)
    const write = await files.write("/calendar/team.ics", CALENDAR, { "content-type": "text/calendar" })
    // The raw bytes are not searchable ahead of the parser.
    expect(await search("VCALENDAR")).toEqual([])
    await processUntilIdle(fixture.engine)
    expect(await get(`/v2/entries/${write.entry.id}/processing`)).toMatchObject({ status: "published", knowledge_state: "indexed" })
    const document = await documentOf(write.version_id)
    expect(document).toMatchObject({
      content: "## Quarterly design review\n- When: 2026-11-21 14:00 UTC\n- Where: Room 4\n\nOrganizer ada@example.com brings the mockups.",
      content_format: "markdown", meta: { modality: "text", parser: "plugin:ics", parser_meta: { events: 1 } },
    })
    expect((await search("Quarterly design review")).map((hit) => hit.entry_id)).toContain(write.entry.id)
    const pack = await context({ task: "When is the quarterly design review?" })
    expect(pack.items.find((item) => item.entry_id === write.entry.id)?.text).toContain("When: 2026-11-21 14:00 UTC")
    // The original is what was uploaded.
    const raw = await app.request(`/v2/spaces/col-default-alice/files?path=${encodeURIComponent("/calendar/team.ics")}`, { headers: keyHeaders(admin.token) })
    expect(await raw.text()).toBe(CALENDAR)
  })

  test("without the plugin the same file is plain text, and a file the parser cannot read fails with a stable code", async () => {
    const plain = await files.write("/calendar/plain.ics", CALENDAR, { "content-type": "text/calendar" })
    await processUntilIdle(fixture.engine)
    expect((await documentOf(plain.version_id))?.content).toContain("BEGIN:VCALENDAR")
    await load(ICS)
    const broken = await files.write("/calendar/broken.ics", "this is not a calendar", { "content-type": "text/calendar" })
    await processUntilIdle(fixture.engine)
    const processing = await get<{ status: string; error?: Json; write_status?: Json }>(`/v2/entries/${broken.entry.id}/processing`)
    expect(processing).toMatchObject({
      status: "failed", error: { code: "parser_plugin_failed", message: "The parser plugin this deployment uses for this file type could not read the file." },
      write_status: { retryable: false },
    })
    expect(await documentOf(broken.version_id)).toBeUndefined()
  })
})

describe("beforeIngest in the pipeline", () => {
  test("what the hook returns is what is stored, indexed and retrieved; the uploaded original is unchanged", async () => {
    await load(ICS, PII)
    const note = await files.write("/notes/contacts.md", CONTACT)
    const calendar = await files.write("/calendar/team.ics", CALENDAR, { "content-type": "text/calendar" })
    // Not searchable before the hook has seen it: the fresh-text buffer is off while a beforeIngest hook is registered.
    expect(await search("launch checklist")).toEqual([])
    expect((await context({ task: "launch checklist" })).items).toEqual([])
    await processUntilIdle(fixture.engine)
    const document = await documentOf(note.version_id)
    expect(document?.content).toBe("# Launch contacts\n\nThe launch owner is Ada Lovelace. Write to [email] or call [phone] about the launch checklist.")
    expect(document?.meta).toMatchObject({ ingest_hooks: ["pii-redaction"] })
    // The hook runs on a plugin parser's output too.
    expect((await documentOf(calendar.version_id))?.content).toContain("Organizer [email] brings the mockups.")
    for (const version of [note.version_id, calendar.version_id]) {
      const texts = await chunkTexts(version)
      expect(texts.length).toBeGreaterThan(0)
      expect(texts.join("\n")).not.toMatch(/ada@example\.com|555 0100/u)
    }
    const hits = await search("launch checklist")
    expect(hits.map((hit) => hit.entry_id)).toContain(note.entry.id)
    expect(JSON.stringify(hits)).not.toMatch(/ada@example\.com|555 0100/u)
    const pack = await context({ task: "Who owns the launch checklist?" })
    expect(pack.items.find((item) => item.entry_id === note.entry.id)?.text).toContain("Write to [email] or call [phone]")
    expect(JSON.stringify(pack)).not.toMatch(/ada@example\.com|555 0100/u)
    // Nothing was rewritten on the way out: the index never held the address.
    expect(pack.route.rules_fired.filter((rule) => rule.startsWith("hooks:"))).toEqual([])
    const raw = await files.get("/notes/contacts.md")
    expect(await raw.text()).toBe(CONTACT)
  })

  test("a rejected version fails permanently with ingest_rejected and the hook's reason; nothing of it is stored or searchable", async () => {
    await load(PII)
    const write = await files.write("/keys/deploy.md", `# Deploy key\n\n${keyHeader("OPENSSH ")}\nb3BlbnNzaC1rZXktdjEAAAAA\n`)
    await processUntilIdle(fixture.engine)
    const processing = await get<{ status: string; error?: Json; write_status?: Json }>(`/v2/entries/${write.entry.id}/processing`)
    expect(processing).toMatchObject({
      status: "failed",
      error: { code: "ingest_rejected", message: "This deployment's ingest policy rejected this content: the content contains a private key." },
      write_status: { state: "failed", retryable: false },
    })
    expect(await get(`/v2/entries/${write.entry.id}`)).toMatchObject({ knowledge: { state: "failed", error: { code: "ingest_rejected" } } })
    expect(await documentOf(write.version_id)).toBeUndefined()
    expect(await chunkTexts(write.version_id)).toEqual([])
    expect(await search("Deploy key")).toEqual([])
    // One attempt: a permanent failure is not retried.
    const jobs = await fixture.admin.query<{ stage: string; status: string; attempts: number }>("SELECT stage, status, attempts FROM jobs WHERE version_id = $1", [write.version_id])
    expect(jobs.rows).toEqual([expect.objectContaining({ stage: "parse", status: "failed", attempts: 1 })])
  })

  test("a hook that throws fails closed: the version is not indexed with the text the hook never approved", async () => {
    registerProviderPlugin({ name: "broken", register(api) { api.hooks.register("broken", { beforeIngest() { throw new Error("redaction service unreachable") } }) } })
    const write = await files.write("/notes/contacts.md", CONTACT)
    await processUntilIdle(fixture.engine)
    expect(await documentOf(write.version_id)).toBeUndefined()
    expect(await chunkTexts(write.version_id)).toEqual([])
    expect(await search("launch checklist")).toEqual([])
    const jobs = await fixture.admin.query<{ status: string; last_error: string | null }>("SELECT status, error AS last_error FROM jobs WHERE version_id = $1 AND stage = 'parse'", [write.version_id])
    // Not permanent (the hook may be fixed), and the stored reason does not carry the hook's own message.
    expect(jobs.rows[0]?.status).not.toBe("succeeded")
    expect(jobs.rows[0]?.last_error ?? "").toContain('hook_failed: beforeIngest hook "broken" threw an error')
    expect(jobs.rows[0]?.last_error ?? "").not.toContain("unreachable")
  })
})

describe("afterRetrieve in the pipeline", () => {
  async function indexedContact(): Promise<string> {
    // Indexed before any hook was installed: the index holds the address.
    const write = await files.write("/notes/contacts.md", CONTACT)
    await files.write("/private/payroll.md", "# Payroll\n\nThe launch bonus for Ada Lovelace is listed in the launch checklist appendix.\n")
    await processUntilIdle(fixture.engine)
    expect((await chunkTexts(write.version_id)).join("\n")).toContain("ada@example.com")
    return write.entry.id
  }

  test("a context pack is rewritten on the way out and says so; the pack's own fields are untouched", async () => {
    const entryId = await indexedContact()
    const before = await context({ task: "Who owns the launch checklist?" })
    expect(before.items.find((item) => item.entry_id === entryId)?.text).toContain("ada@example.com")
    await load(PII)
    const after = await context({ task: "Who owns the launch checklist?" })
    expect(JSON.stringify(after.items)).not.toMatch(/ada@example\.com|555 0100/u)
    expect(after.items.find((item) => item.entry_id === entryId)?.text).toContain("Write to [email] or call [phone]")
    expect(after.route.rules_fired.filter((rule) => rule.startsWith("hooks:"))).toEqual(["hooks:after_retrieve:rewritten:1"])
    const fields = (pack: DeveloperContextResponse) => pack.items.map(({ text: _text, ...rest }) => rest)
    expect(fields(after)).toEqual(fields(before))
    expect(after.tokens_used).toBeLessThanOrEqual(after.budget_tokens)
  })

  test("a rewritten pack with ids by source explains and reports the same evidence as with c1", async () => {
    // Several passages of one file: an item whose text no longer matches is traced to its own passage only by its id.
    const filler = (topic: string) => Array.from({ length: 60 }, (_, line) => `${topic} note ${String(line)}: nothing about it changed this week.`).join(" ")
    await files.write("/notes/launch.md", `# Launch\n\nThe launch checklist has an owner.\n\n# Weather\n\n${filler("Weather")}\n\n# Owners\n\nWho owns the launch checklist: Ada owns the launch checklist.\n\n# Traffic\n\n${filler("Traffic")}\n`)
    await indexedContact()
    registerProviderPlugin({ name: "blanks", register(api) {
      api.hooks.register("blanks", { afterRetrieve: ({ results }) => results.map((result) => ({ id: result.id, text: "[removed]" })) })
    } })
    const ask = async (headers: Readonly<Record<string, string>>) => {
      const response = await app.request("/v2/retrieval/context", {
        method: "POST", headers: keyHeaders(admin.token, headers), body: JSON.stringify({ task: "Who owns the launch checklist?", tier: "fast", explain: true }),
      })
      expect(response.status, await response.clone().text()).toBe(200)
      return DeveloperContextResponseSchema.parse(await response.json())
    }
    const [old, named] = [await ask({}), await ask({ prefer: "citations=source" })]
    expect(old.items.length).toBeGreaterThan(1)
    expect(named.items.map((item) => item.citation_id)).toEqual(old.items.map((item) => item.citation_id.replace("c", "f")))
    const rest = (pack: DeveloperContextResponse) => pack.items.map(({ citation_id: _id, ...item }) => item)
    expect(rest(named)).toEqual(rest(old))
    expect(new Set(old.items.map((item) => JSON.stringify(item.explain))).size, JSON.stringify(old.items)).toBeGreaterThan(1)
  })

  test("an answer is written from the pack the hook returned: the model and the caller see the rewritten evidence only", async () => {
    await indexedContact()
    await load(PII)
    const response = await post("/v2/retrieval/answer", { question: "Who owns the launch checklist?", tier: "fast", include: ["evidence"] })
    const body = await response.text()
    expect(response.status, body).toBe(200)
    expect(JSON.parse(body)).toMatchObject({ status: "answered" })
    expect(answerCalls.length).toBeGreaterThan(0)
    expect(answerCalls.flat().join("\n")).toContain("Write to [email] or call [phone]")
    expect(`${answerCalls.flat().join("\n")}\n${body}`).not.toMatch(/ada@example\.com|555 0100/u)

    // A hook that fails closes the answer too: no model call, no content.
    hookRegistry.clear()
    registerProviderPlugin({ name: "broken", register(api) { api.hooks.register("broken", { afterRetrieve() { throw new Error("policy service unreachable") } }) } })
    const before = answerCalls.length
    const refused = await post("/v2/retrieval/answer", { question: "Who owns the launch checklist?", tier: "fast" })
    expect(refused.status).toBe(500)
    expect(await refused.text()).not.toMatch(/Launch contacts|ada@example\.com|unreachable/u)
    expect(answerCalls.length).toBe(before)
  })

  test("a hook can drop results; it cannot add one, and a hook that tries fails the request without content", async () => {
    await indexedContact()
    registerProviderPlugin({ name: "drops", register(api) {
      api.hooks.register("no-private", { afterRetrieve: ({ results }) => results.filter((result) => !(result.path ?? "").startsWith("/private/")).map((result) => ({ id: result.id })) })
    } })
    const pack = await context({ task: "launch checklist" })
    expect(pack.items.map((item) => item.path)).toEqual(["/notes/contacts.md"])
    expect(pack.route.rules_fired.filter((rule) => rule.startsWith("hooks:"))).toEqual(["hooks:after_retrieve:dropped:1"])

    registerProviderPlugin({ name: "adds", register(api) {
      api.hooks.register("adds", { afterRetrieve: ({ results }) => [...results.map((result) => ({ id: result.id })), { id: "r99", text: "the payroll of another tenant", entry_id: "ent_other" }] })
    } })
    const refused = await post("/v2/retrieval/context", { task: "launch checklist", tier: "fast" })
    expect(refused.status).toBe(500)
    const body = await refused.text()
    expect(body).not.toMatch(/payroll|Launch contacts|ada@example\.com/u)
    expect(JSON.parse(body)).toMatchObject({ error: { code: "internal_error" } })
  })
})
