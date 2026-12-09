import { afterEach, beforeEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { distillationReply, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { errorOf, FILE_ENV, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// The same conversation batch sent again (a client retrying with a fresh Idempotency-Key) made one Entry
// per call, each carrying the same distilled memories. A batch identical to one stored in the Space now returns the
// stored Entry (`cloud-api/conversation-dedupe.ts`). The concurrent case is in `conversation-dedupe.concurrency.test.ts`.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}
const INGEST = `/v2/spaces/${TREE_SPACE}/ingest`
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const OTHER_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0e])
const MESSAGES = [
  { role: "user", content: "周六上午我把旧机房的备份磁带搬去了北郊仓库。" },
  { role: "assistant", content: "下周一要核对恢复手册的第三步。" },
]

type Receipt = {
  readonly entry_id: string
  readonly version_id: string
  readonly job_id: string
  readonly deduplicated?: true
  readonly memory_status?: string
  readonly knowledge: { readonly state: string }
  readonly attachments?: readonly { readonly entry_id: string; readonly filename: string }[]
}

let fixture: ApiKeyFixture
let admin: SeededApiKey
let app: ApiKeyFixture["app"]
let distilled: number

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    distilled += 1
    return Promise.resolve({ kind: "generated", json: distillationReply(prompt.replace(/\[message time unknown\] [a-z]+: /gu, "")) })
  },
}

beforeEach(async () => {
  distilled = 0
  fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(ENV)
})

afterEach(async () => { await fixture.close() })

function send(method: string, path: string, body?: unknown, headers: Readonly<Record<string, string>> = {}, token = admin.token): Promise<Response> {
  return Promise.resolve(app.request(path, {
    method, headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

async function json<T = Json>(response: Response, status: number): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status)
  return await response.json() as T
}

function batch(extra: Readonly<Record<string, unknown>> = {}): Json {
  return { kind: "conversation", session_id: "session-1", messages: MESSAGES, ...extra } as Json
}

async function ingest(body: Json = batch(), headers: Readonly<Record<string, string>> = {}, token = admin.token): Promise<Receipt> {
  const receipt = await json<Receipt>(await send("POST", INGEST, body, headers, token), 202)
  await processUntilIdle(fixture.engine)
  return receipt
}

async function conversationEntries(): Promise<number> {
  return (await fixture.admin.query("SELECT 1 FROM entries WHERE source_type = 'agent-conversation'")).rows.length
}

async function usage(metric: string): Promise<number> {
  return Number((await fixture.admin.query<{ used: string }>(
    "SELECT coalesce(sum(used), 0)::text AS used FROM api_usage_counters WHERE space_id = $1 AND metric = $2", [TREE_SPACE, metric],
  )).rows[0]?.used ?? "0")
}

describe("conversation ingest deduplication", () => {
  /** An agent with direct write access to the Space, not its owner. */
  async function member(id: string): Promise<SeededApiKey> {
    await fixture.admin.query(
      `INSERT INTO principals (id, tenant, roles, entitlements, capabilities)
       VALUES ($1, 'tenant-acme', ARRAY['agent'], '{}', ARRAY['knowledge:read', 'knowledge:write']::text[])`,
      [id],
    )
    await fixture.admin.query(
      "INSERT INTO space_acl (tenant, space_id, principal_id, role, write_mode) VALUES ('tenant-acme', $1, $2, 'editor', 'direct')",
      [TREE_SPACE, id],
    )
    return fixture.seedKey({ principalId: id })
  }

  test("the same batch again returns the stored Entry: nothing written, charged, queued or distilled again", async () => {
    const first = await ingest()
    expect(first.deduplicated).toBeUndefined()
    const writes = await usage("writes")
    const storage = await usage("storage_bytes")
    const jobs = (await fixture.admin.query("SELECT 1 FROM jobs")).rows.length
    const calls = distilled
    expect(calls).toBeGreaterThan(0)

    const again = await ingest()
    expect(again).toMatchObject({ entry_id: first.entry_id, version_id: first.version_id, job_id: first.job_id, deduplicated: true })
    expect(again.memory_status).toBe(first.memory_status)
    // Processed by now, and the duplicate's receipt reads the stored version's state.
    expect(again.knowledge.state).toBe("indexed")
    expect(await conversationEntries()).toBe(1)
    expect(await usage("writes")).toBe(writes)
    expect(await usage("storage_bytes")).toBe(storage)
    expect((await fixture.admin.query("SELECT 1 FROM jobs")).rows).toHaveLength(jobs)
    expect(distilled).toBe(calls)
  })

  test("the order of metadata keys does not matter; a key given in the request is answered from the ledger first", async () => {
    const first = await ingest(batch({ metadata: { project: "atlas", team: "ops" } }), { "idempotency-key": "k-1" })
    const again = await ingest(batch({ metadata: { team: "ops", project: "atlas" } }), { "idempotency-key": "k-2" })
    expect(again.entry_id).toBe(first.entry_id)
    expect(again.deduplicated).toBe(true)
    // The second key now replays the deduplicated receipt; reused with other input it is still a conflict.
    expect((await ingest(batch({ metadata: { team: "ops", project: "atlas" } }), { "idempotency-key": "k-2" })).deduplicated).toBe(true)
    const conflict = await send("POST", INGEST, batch({ title: "Other" }), { "idempotency-key": "k-2" })
    expect(conflict.status).toBe(409)
    expect((await errorOf(conflict))["field"]).toBe("Idempotency-Key")
    // The first key still replays the original, undeduplicated receipt.
    expect((await ingest(batch({ metadata: { project: "atlas", team: "ops" } }), { "idempotency-key": "k-1" })).deduplicated).toBeUndefined()
    expect(await conversationEntries()).toBe(1)
  })

  test.each([
    ["another session", { session_id: "session-2" }],
    ["other messages", { messages: [{ role: "user", content: "周六上午我把旧机房的备份磁带搬去了南郊仓库。" }] }],
    ["another title", { title: "Backup tapes" }],
    ["other metadata", { metadata: { project: "atlas" } }],
    ["memory_exclude", { memory_exclude: true }],
    ["memory_instructions", { memory_instructions: "Only keep dates." }],
    ["memory_output_language", { memory_output_language: "en" }],
  ])("a batch that differs in %s is a new Entry", async (_name, extra) => {
    const first = await ingest()
    const other = await ingest(batch(extra))
    expect(other.entry_id).not.toBe(first.entry_id)
    expect(other.deduplicated).toBeUndefined()
    expect(await conversationEntries()).toBe(2)
  })

  test("a batch in the trash is not returned: the same batch is stored again", async () => {
    const first = await ingest()
    expect((await send("DELETE", `/v2/entries/${first.entry_id}`)).status).toBeLessThan(300)
    const again = await ingest()
    expect(again.entry_id).not.toBe(first.entry_id)
    expect(again.deduplicated).toBeUndefined()
  })

  test("text ingests are not deduplicated", async () => {
    const text = { kind: "text", text: "同一段文字" }
    const first = await ingest(text)
    const again = await ingest(text)
    expect(again.entry_id).not.toBe(first.entry_id)
    expect(again.deduplicated).toBeUndefined()
  })

  test("the same batch from another writer is its own Entry: who wrote it decides its review and forget reach", async () => {
    const first = await ingest()
    const agent = await member("principal-dedupe-agent")
    const again = await ingest(batch(), {}, agent.token)
    expect(again.entry_id).not.toBe(first.entry_id)
    expect(again.deduplicated).toBeUndefined()
    // That writer's own resend is deduplicated onto its own Entry.
    expect(await ingest(batch(), {}, agent.token)).toMatchObject({ entry_id: again.entry_id, deduplicated: true })
  })

  test("a stored batch its writer can no longer read is never returned", async () => {
    const agent = await member("principal-dedupe-agent")
    const first = await ingest(batch(), {}, agent.token)
    // Another agent's private memory now: same fingerprint, no longer visible to the agent that wrote it.
    await fixture.admin.query("UPDATE entries SET memory_scope = 'agent:principal-carol' WHERE id = $1", [first.entry_id])
    const again = await ingest(batch(), {}, agent.token)
    expect(again.entry_id).not.toBe(first.entry_id)
    expect(again.deduplicated).toBeUndefined()
  })

  test.each([
    ["its metadata was changed", { metadata: { project: "atlas" } }],
    ["it was excluded from memory", { memory_exclude: true }],
    ["it was renamed", { title: "Backup tapes" }],
  ])("a stored batch is not returned once %s", async (_name, patch) => {
    const first = await ingest()
    const patched = await send("PATCH", `/v2/entries/${first.entry_id}`, patch)
    expect(patched.status, await patched.clone().text()).toBeLessThan(300)
    await processUntilIdle(fixture.engine)
    const again = await ingest()
    expect(again.entry_id).not.toBe(first.entry_id)
    expect(again.deduplicated).toBeUndefined()
  })

  test("a superseded batch is not returned: it is hidden from retrieval", async () => {
    const first = await ingest()
    const other = await ingest(batch({ title: "Backup tapes" }))
    await fixture.admin.query("UPDATE entries SET superseded_by = $2 WHERE id = $1", [first.entry_id, other.entry_id])
    const again = await ingest()
    expect(again.entry_id).not.toBe(first.entry_id)
    expect(again.deduplicated).toBeUndefined()
  })

  test("message times that differ only in seconds are different batches", async () => {
    const at = (time: string): Json => batch({ messages: MESSAGES.map((message) => ({ ...message, timestamp: time })) })
    const first = await ingest(at("2026-12-09T10:00:05Z"))
    const other = await ingest(at("2026-12-09T10:00:40Z"))
    expect(other.entry_id).not.toBe(first.entry_id)
    expect((await ingest(at("2026-12-09T10:00:05Z"))).entry_id).toBe(first.entry_id)
  })

  test("a key with a metadata scope matches only batches stamped like its own", async () => {
    const issued = await json<{ token: string }>(await send("POST", "/v2/api-keys", {
      actor_id: "principal-alice", name: "scoped", metadata_scope: { customer: "acme" },
      grant_capabilities: ["knowledge:read", "knowledge:write"],
    }), 201)
    const unscoped = await ingest()
    const scoped = await ingest(batch(), {}, issued.token)
    // The scoped key stamps `customer=acme`, so its batch is stored differently and is its own Entry.
    expect(scoped.entry_id).not.toBe(unscoped.entry_id)
    const again = await ingest(batch(), {}, issued.token)
    expect(again).toMatchObject({ entry_id: scoped.entry_id, deduplicated: true })
    // The unscoped key writing the same labels explicitly is another writer: its own Entry.
    const explicit = await ingest(batch({ metadata: { customer: "acme" } }))
    expect(explicit.entry_id).not.toBe(scoped.entry_id)
    expect(explicit.deduplicated).toBeUndefined()
  })

  test("attachments: the stored attachment Entries come back; other bytes or a deleted attachment store anew", async () => {
    const withImage = (bytes: Buffer): Json => batch({
      messages: [{ role: "user", content: [{ type: "text", text: "备份磁带的照片。" }, { type: "image_url", image_url: { url: `data:image/png;base64,${bytes.toString("base64")}` } }] }],
    })
    const first = await ingest(withImage(PNG))
    expect(first.attachments).toHaveLength(1)
    const writes = await usage("writes")
    const again = await ingest(withImage(PNG))
    expect(again).toMatchObject({ entry_id: first.entry_id, deduplicated: true, attachments: first.attachments })
    expect(await usage("writes")).toBe(writes)

    // Same text and placeholder, other image bytes: a different batch.
    const other = await ingest(withImage(OTHER_PNG))
    expect(other.entry_id).not.toBe(first.entry_id)

    // The stored batch lost its attachment: it is not intact, so the batch is stored again.
    expect((await send("DELETE", `/v2/entries/${first.attachments?.[0]?.entry_id ?? ""}`)).status).toBeLessThan(300)
    const stored = await ingest(withImage(PNG))
    expect(stored.entry_id).not.toBe(first.entry_id)
    expect(stored.deduplicated).toBeUndefined()
  })

  test("a batch stored before deduplication (no fingerprint) is not matched", async () => {
    const first = await ingest()
    await fixture.admin.query(
      "UPDATE captures SET provenance = provenance - 'ingestFingerprint' WHERE version_id = $1", [first.version_id],
    )
    const again = await ingest()
    expect(again.entry_id).not.toBe(first.entry_id)
  })
})
