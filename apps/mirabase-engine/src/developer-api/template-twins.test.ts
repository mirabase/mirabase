import { afterEach, expect, test } from "vitest"

import { resolveAuthContext } from "../access/auth/context.js"
import { scopeEngine } from "../access/tenant-scope.js"
import type { AuthContext } from "../access/auth/index.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { createCloudTestAuthServices } from "../cloud-api/test-fixture.js"
import type { Engine } from "../engine.js"
import { entryWriteActor } from "../entries/authorized-entry-writes.js"
import { createEntryWithAuthority } from "../entries/entry-create.js"
import { REVISION_PAIRS, type RevisionPair } from "../entries/revision-pairs-test-support.js"
import { processUntilIdle } from "../ingest.js"
import { scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { recheckSupersessions } from "../ingest/supersession-recheck.js"
import { FakeEntryCentroidCandidateIndex, FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Files made from one template have nearly equal vectors. The engine used to take the older one for an earlier version
// of the newer one and hid it, so a question about September found nothing. Here every entry is as similar to every
// other as two such reports were measured to be with a real embedding model (bge-m3): the texts and names decide.

const ENV = { ...FILE_ENV, MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0", MIRABASE_KNOWLEDGE_MAP: "on" }
const TWIN_SIMILARITY = 0.995

type World = {
  readonly fixture: ApiKeyFixture
  readonly engine: Engine
  readonly owner: SeededApiKey
  readonly files: FileClient
  /** Processes everything queued, then offers every stored entry as a near-duplicate of the next one. */
  readonly settle: () => Promise<void>
  readonly add: (path: string, text: string) => Promise<string>
  readonly post: (route: string, body: Json) => Promise<Json>
  readonly hidden: () => Promise<Readonly<Record<string, string>>>
}

let opened: ApiKeyFixture | undefined

afterEach(async () => {
  await opened?.close()
  opened = undefined
})

async function open(): Promise<World> {
  const similar = new FakeEntryCentroidCandidateIndex()
  const fixture: ApiKeyFixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { entryCentroidCandidateIndex: similar },
  })
  opened = fixture
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  const owner = await fixture.seedKey({ principalId: "principal-alice" })
  const app = fixture.appWithEnv(ENV)
  const files = fileClient(app, () => owner.token)
  const settle = async (): Promise<void> => {
    await processUntilIdle(fixture.engine)
    const stored = await fixture.admin.query<{ id: string; current_version_id: string }>(
      "SELECT id, current_version_id FROM entries WHERE current_version_id IS NOT NULL ORDER BY id")
    similar.returns(stored.rows.map((row) => ({ entryId: row.id, sourceVersionId: row.current_version_id, score: TWIN_SIMILARITY })))
  }
  return {
    fixture, engine: fixture.engine, owner, files, settle,
    add: async (path, text) => {
      const receipt = await files.write(path, text)
      await settle()
      return receipt.entry.id
    },
    post: async (route, body) => {
      const response = await app.request(route, { method: "POST", headers: keyHeaders(owner.token), body: JSON.stringify(body) })
      expect(response.status, await response.clone().text()).toBeLessThan(300)
      return await response.json() as Json
    },
    hidden: async () => Object.fromEntries((await fixture.admin.query<{ id: string; superseded_by: string }>(
      "SELECT id, superseded_by FROM entries WHERE superseded_by IS NOT NULL")).rows.map((row) => [row.id, row.superseded_by])),
  }
}

const pair = (name: string): RevisionPair => {
  const found = REVISION_PAIRS.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`no pair ${JSON.stringify(name)}`)
  return found
}
const REPORTS = pair("monthly reports, period and amount differ")
const COPY = pair("exact copy in one folder")

async function addPair(world: World, { older, newer }: RevisionPair): Promise<readonly [string, string]> {
  return [await world.add(older.path ?? "", older.content), await world.add(newer.path ?? "", newer.content)]
}

async function texts(world: World, route: "search" | "context", question: string): Promise<string> {
  return JSON.stringify(await world.post(`/v2/retrieval/${route}`, route === "search" ? { query: question } : { task: question, tier: "standard" }))
}

async function attention(world: World): Promise<Json> {
  const response = await world.fixture.appWithEnv(ENV).request(`/v2/spaces/${TREE_SPACE}/knowledge`, { headers: keyHeaders(world.owner.token) })
  expect(response.status, await response.clone().text()).toBe(200)
  return (await response.json() as { attention: Json }).attention
}

test("the September report stays in search, context and the knowledge counts when the October report arrives", async () => {
  const world = await open()
  await addPair(world, REPORTS)
  expect(await world.hidden()).toEqual({})
  expect(await attention(world)).toMatchObject({ superseded: 0 })
  for (const route of ["search", "context"] as const) {
    expect(await texts(world, route, "What was the revenue in September 2026?"), route).toContain("610,284")
    expect(await texts(world, route, "What was the revenue in October 2026?"), route).toContain("733,915")
  }
})

test("a copy and an edited version in the same folder still step back for the newer file", async () => {
  const world = await open()
  const [copied, copy] = await addPair(world, COPY)
  expect(await world.hidden()).toEqual({ [copied]: copy })
  const [first, second] = await addPair(world, pair("a Chinese paragraph added"))
  expect(await world.hidden()).toEqual({ [copied]: copy, [first]: second })
  expect(await attention(world)).toMatchObject({ superseded: 2 })
  expect((await texts(world, "search", "Who gets a badge at the front desk?")).match(/handbook[^"]*\.md/gu)).not.toContain("handbook.md")
})

test("a line taken out of a copy does not come back through the file it was copied from", async () => {
  const world = await open()
  const line = "The door code of the archive is 4471."
  const original = await world.add("/hr/handbook.md", `${COPY.older.content}\n\n${line}\n`)
  const copy = await world.add("/hr/handbook (1).md", `${COPY.older.content}\n\n${line}\n`)
  expect(await texts(world, "search", "door code of the archive")).toContain("4471")

  await world.add("/hr/handbook (1).md", COPY.older.content)
  expect(await world.hidden()).toEqual({ [original]: copy })
  expect(await recheckSupersessions(world.engine)).toEqual({ checked: 1, released: 0 })
  for (const route of ["search", "context"] as const) expect(await texts(world, route, "door code of the archive"), route).not.toContain("4471")

  // It stays away when the copy is edited further: a paragraph added, a mark in place of the line, many small edits.
  await world.add("/hr/handbook (1).md", COPY.older.content.replace("New colleagues", "Visitors sign the guest book.\n\nNew colleagues"))
  expect(await world.hidden()).toEqual({ [original]: copy })
  await world.add("/hr/handbook (1).md", `${COPY.older.content}\n\n${line.replace("4471", "[removed]")}\n`)
  expect(await world.hidden()).toEqual({ [original]: copy })
  for (let edit = 1; edit <= 22; edit += 1) await world.add("/hr/handbook (1).md", COPY.older.content + "\n".repeat(edit))
  expect(await world.hidden()).toEqual({ [original]: copy })
  expect(await texts(world, "search", "door code of the archive")).not.toContain("4471")

  // A copy that is filled with other facts becomes a document of its own.
  await world.add("/hr/handbook (1).md", `${COPY.older.content}\n\n${line.replace("4471", "9038")}\n`)
  expect(await world.hidden()).toEqual({})
})

test("marks set by earlier releases are corrected; copies, one identity, memories and deleted files keep theirs", async () => {
  const world = await open()
  const { admin } = world.fixture
  const [september, october] = await addPair(world, REPORTS)
  const [copied, copy] = await addPair(world, COPY)
  const named = await world.add("/named/a.md", pair("contracts with two customers").older.content)
  const renamed = await world.add("/named/b.md", pair("contracts with two customers").newer.content)
  await admin.query("UPDATE entries SET external_id = 'contract-7' WHERE id = ANY($1::text[])", [[named, renamed]])
  const trashed = await world.add("/trash/report.md", REPORTS.older.content)
  expect((await world.files.remove("/trash/report.md")).status).toBe(200)
  await processUntilIdle(world.engine)
  const memory = await world.post("/v2/memories", { space_id: TREE_SPACE, scope: "project", kind: "decision", text: "The launch is on Monday" })
  await processUntilIdle(world.engine)
  const corrected = await world.post(`/v2/memories/${String(memory["id"])}/correct`, { text: "The launch is on Friday" })
  await processUntilIdle(world.engine)

  const mark = (older: string, newer: string): Promise<unknown> =>
    admin.query("UPDATE entries SET superseded_by = $2, updated_at = now() WHERE id = $1", [older, newer])
  await mark(september, october)
  await mark(named, renamed)
  await mark(trashed, october)
  const kept = { [copied]: copy, [named]: renamed, [trashed]: october, [String(memory["id"])]: String(corrected["id"]) }
  expect(await world.hidden()).toEqual({ ...kept, [september]: october })
  expect(await texts(world, "search", "What was the revenue in September 2026?")).not.toContain("610,284")

  expect(await recheckSupersessions(world.engine)).toEqual({ checked: 2, released: 1 })
  await processUntilIdle(world.engine)
  expect(await world.hidden()).toEqual(kept)
  for (const route of ["search", "context"] as const) {
    expect(await texts(world, route, "What was the revenue in September 2026?"), route).toContain("610,284")
    expect(await texts(world, route, "When is the launch?"), route).not.toContain("on Monday")
  }

  // The next start reads only marks set since: an old mark is not compared again, one set in between is.
  await admin.query("UPDATE entries SET updated_at = now() - interval '2 hours'")
  expect(await recheckSupersessions(world.engine)).toEqual({ checked: 0, released: 0 })
  await mark(september, october)
  expect(await recheckSupersessions(world.engine)).toEqual({ checked: 1, released: 1 })
})

test("marks of a team being deleted do not keep the files of the others hidden", async () => {
  const world = await open()
  const { admin } = world.fixture
  await admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-bob'")
  const bob = await world.fixture.seedKey({ principalId: "principal-bob", tenant: "tenant-beta" })
  const theirs = fileClient(world.fixture.appWithEnv(ENV), () => bob.token, "/v2/spaces/col-default-bob/files")
  // More than the failures one pass accepts (10).
  for (let month = 1; month <= 13; month += 1) await theirs.write(`/reports/${String(month)}.md`, `Report ${String(month)}. The revenue was ${String(month * 1_111)}.`)
  const [september, october] = await addPair(world, REPORTS)
  await admin.query(
    `UPDATE entries SET superseded_by = (SELECT max(id) FROM entries WHERE tenant = 'tenant-beta'), updated_at = now()
      WHERE tenant = 'tenant-beta' AND id <> (SELECT max(id) FROM entries WHERE tenant = 'tenant-beta')`)
  await admin.query("UPDATE entries SET superseded_by = $2, updated_at = now() WHERE id = $1", [september, october])
  await admin.query(
    "INSERT INTO tenant_lifecycle_state (tenant, state) VALUES ('tenant-beta', 'deleting') ON CONFLICT (tenant) DO UPDATE SET state = 'deleting'")

  expect(await recheckSupersessions(world.engine)).toEqual({ checked: 1, released: 1 })
  expect(await world.hidden()).not.toHaveProperty(september)
  // The pass is complete: the next one starts where this one began.
  expect((await admin.query("SELECT 1 FROM meta WHERE key = 'supersession-recheck:v1'")).rows).toHaveLength(1)
})

// The write port of hosts that embed the engine; the `/v2` routes skip this check (`pathIdentity`).
test("an agent that adds the October report without a path does not overwrite the September report", async () => {
  const world = await open()
  const session = await resolveAuthContext({ authorization: "Bearer alice" }, createCloudTestAuthServices())
  const agent: AuthContext = { ...session, delegation: {
    marker: "v1", grant_id: "grant-reports", grant_version: 1, actions: ["read", "write"], space_ids: [TREE_SPACE], jti: "jti-reports", client_id: "report-agent",
  } }
  const write = async (title: string, content: string) => {
    const receipt = await createEntryWithAuthority(scopeEngine(world.engine, agent), {
      request: { input: { kind: "content", content }, source: { source_type: "note", collection_id: TREE_SPACE }, options: { dedupe: false } },
      metadata: { title, operation: "create" }, actor: entryWriteActor(agent), authorization: KNOWLEDGE_APPEND_AUTHORIZATION,
    })
    await world.settle()
    return receipt
  }
  const september = await write("Monthly report", REPORTS.older.content)
  const october = await write("Monthly report", REPORTS.newer.content)
  expect(october.entry_id).not.toBe(september.entry_id)
  expect(october).not.toHaveProperty("deduplicated_into")
  expect(await world.hidden()).toEqual({})
  // Control: the check runs, and the same note with a sentence more is a new version of it.
  const note = await write("Onboarding handbook", COPY.older.content)
  expect(await write("Onboarding handbook", `${COPY.newer.content}\nVisitors sign the guest book.\n`)).toMatchObject({
    entry_id: note.entry_id, deduplicated_into: { entry_id: note.entry_id, reason: "near_duplicate" },
  })
})
