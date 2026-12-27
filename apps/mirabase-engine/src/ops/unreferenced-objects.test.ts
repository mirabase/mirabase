import { mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"

import { HttpResponse } from "@smithy/protocol-http"
import { afterEach, beforeEach, expect, test, vi } from "vitest"

import { createApiKeyFixture, type ApiKeyFixture, type SeededApiKey } from "../developer-api/api-key-test-support.js"
import { branchClient, type BranchClient } from "../developer-api/branch-test-support.js"
import { FILE_ENV, fileClient, type FileClient } from "../developer-api/file-test-support.js"
import { TREE_TENANT } from "../developer-api/tree-test-support.js"
import { processUntilIdle } from "../ingest.js"
import { TenantIdSchema } from "../access/auth/model.js"
import { listS3Objects, listStoredObjects, type StoredObject } from "../object-store/listing.js"
import { createLocalObjectStore, type LocalObjectStore } from "../object-store/local.js"
import { captureObjectRefFor, objectRefFor } from "../object-store/s3-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { CORE_TABLES } from "../lifecycle/registry/core-tables.js"
import { findUnreferencedObjects, referenceColumns } from "./unreferenced-objects.js"

const SECRET = "key-secret"
const tenantId = TenantIdSchema.parse(TREE_TENANT)
const LONG_AGO = new Date("2020-01-01T00:00:00Z")
const BEFORE = new Date("2021-01-01T00:00:00Z")

let root: string
let store: LocalObjectStore
let fixture: ApiKeyFixture
let admin: SeededApiKey
let files: FileClient
let branches: BranchClient

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mirabase-unreferenced-"))
  store = createLocalObjectStore({ root, keySecret: SECRET, publicBaseUrl: "http://127.0.0.1:1" })
  fixture = await createApiKeyFixture({
    objectStore: store, captureOriginStore: "object", engineEnv: FILE_ENV,
    searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  const app = fixture.appWithEnv(FILE_ENV)
  files = fileClient(app, () => admin.token)
  branches = branchClient(() => app, () => admin.token)
})

afterEach(async () => {
  await fixture.close()
  await rm(root, { recursive: true, force: true })
})

const listing = (): AsyncGenerator<readonly StoredObject[]> => listStoredObjects({
  MIRABASE_OBJECT_STORE_DRIVER: "local", MIRABASE_OBJECT_STORE_LOCAL_DIR: root,
  MIRABASE_OBJECT_STORE_KEY_SECRET: SECRET, MIRABASE_PUBLIC_BASE_URL: "http://127.0.0.1:1",
})

async function find() {
  return findUnreferencedObjects(fixture.engine.db, listing(), { keySecret: SECRET, before: BEFORE })
}

const pathOf = (key: string): string => join(root, "objects", ...key.split("/"))

/** Makes everything stored so far older than the cutoff. */
async function age(): Promise<readonly string[]> {
  const keys: string[] = []
  for await (const page of listing()) for (const { key } of page) keys.push(key)
  for (const key of keys) await utimes(pathOf(key), LONG_AGO, LONG_AGO)
  return keys
}

async function put(objectId: string, body = "left"): Promise<string> {
  const key = await store.putObject({ tenantId, objectId, body: Buffer.from(body), mediaType: "text/plain" })
  await utimes(pathOf(key), LONG_AGO, LONG_AGO)
  return key
}

test("originals in use on main, on a branch or held by a checkpoint are not listed; one that outlived its purge is", async () => {
  await files.write("/kept.md", "kept")
  const goneFile = await files.write("/gone.md", "gone text")
  const branch = await branches.create("b")
  await branches.write(branch.id, "/node.md", "node")
  await branches.write(branch.id, "/held.md", "held by the checkpoint")
  await branches.checkpoint(branch.id, "c")
  await branches.remove(branch.id, "/held.md")
  await processUntilIdle(fixture.engine)

  const [gone] = (await fixture.admin.query<{ id: string; object_ref: string }>(
    `SELECT v.entry_id AS id, c.object_ref FROM captures c JOIN versions v ON v.id = c.version_id
      WHERE v.entry_id = $1`, [goneFile.entry.id])).rows
  if (gone === undefined) throw new Error("no original of /gone.md")
  const bytes = await readFile(pathOf(gone.object_ref))
  expect((await branches.post(`/v2/entries/${gone.id}/purge`)).status).toBe(202)
  await processUntilIdle(fixture.engine)
  await age()
  expect(await find()).toMatchObject({ referenced: { objects: 3 }, unreferenced: { objects: 0 }, objects: [] })

  // The purge missed it.
  await writeFile(pathOf(gone.object_ref), bytes)
  await utimes(pathOf(gone.object_ref), LONG_AGO, LONG_AGO)
  const report = await find()
  expect(report.objects).toEqual([{
    tenant: TREE_TENANT, key: gone.object_ref, size: 9, last_modified: LONG_AGO.toISOString(), purged_upload: false,
  }])
  expect(report).toMatchObject({ listed: { objects: 4 }, referenced: { objects: 3 }, unreferenced: { objects: 1, bytes: 9 } })
  // Nothing was changed.
  expect(await readFile(pathOf(gone.object_ref))).toEqual(bytes)
})

test("the upload record tells which leftovers were uploads of a purged file, and does not keep them", async () => {
  await files.write("/kept.md", "kept")
  const purged = await files.write("/upload.pdf", "will be purged")
  await age()
  const key = objectRefFor(SECRET, TREE_TENANT, "principal-alice", "upl_1")
  const left = await put("seed")
  // Move the bytes under the key of an upload.
  const target = pathOf(key)
  await mkdir(join(target, ".."), { recursive: true })
  await rename(pathOf(left), target)
  await fixture.admin.query(
    `INSERT INTO upload_ledger (id, tenant, principal_id, object_ref, library_id, operation, source_type, title, file_name,
                                media_type, content_length, checksum_sha256, status, idempotency_key,
                                completion_idempotency_key, entry_id, expires_at)
     SELECT 'upl_1', $1, 'principal-alice', $2, 'library', 'create', 'pdf', '', '', 'application/pdf', 4, '', 'completed', 'k', 'k', id, now()
       FROM entries WHERE id = $3`, [TREE_TENANT, key, purged.entry.id])
  expect((await find()).objects).toMatchObject([{ key, purged_upload: false }])
  expect((await branches.post(`/v2/entries/${purged.entry.id}/purge`)).status).toBe(202)
  await processUntilIdle(fixture.engine)
  expect((await find()).objects).toMatchObject([{ key, purged_upload: true }])

  // An upload the engine still cleans up itself is not listed.
  await fixture.admin.query("UPDATE upload_ledger SET unused_origin = true WHERE id = 'upl_1'")
  expect(await find()).toMatchObject({ queued_for_deletion: { objects: 1 }, objects: [] })
  // Nor is one that was cancelled after its parts were assembled.
  await fixture.admin.query(
    `UPDATE upload_ledger SET unused_origin = false, status = 'aborted', transfer_mode = 'multipart', completion_idempotency_key = NULL, entry_id = NULL
      WHERE id = 'upl_1'`)
  expect(await find()).toMatchObject({ queued_for_deletion: { objects: 1 }, objects: [] })
})

test("registered snapshots, queued deletions, new objects and other deployments' objects are only counted", async () => {
  await files.write("/kept.md", "kept")
  await age()
  const snapshot = await put("snapshot")
  await fixture.admin.query(
    `INSERT INTO artifacts (id, tenant, entry_id, version_id, kind, boundary, source_table, source_id, content_hash, created_by_run_id)
     SELECT 'art_snapshot', a.tenant, a.entry_id, a.version_id, 'snapshot', a.boundary, 'snapshots', $1, a.content_hash, a.created_by_run_id
       FROM artifacts a WHERE a.kind = 'capture' LIMIT 1`, [snapshot])
  await fixture.admin.query(
    "INSERT INTO branch_released_blobs (tenant, id, object_ref) VALUES ($1, 'released', $2)", [TREE_TENANT, await put("released")])
  const recent = await put("recent")
  await utimes(pathOf(recent), new Date(), new Date())
  const foreign = captureObjectRefFor("another secret", TREE_TENANT, "cap_x")

  async function* pages(): AsyncGenerator<readonly StoredObject[]> {
    yield* listing()
    yield [{ key: foreign, size: 1, lastModified: LONG_AGO }]
  }
  expect(await findUnreferencedObjects(fixture.engine.db, pages(), { keySecret: SECRET, before: BEFORE })).toMatchObject({
    referenced: { objects: 2 }, queued_for_deletion: { objects: 1 }, recent: { objects: 1 }, unknown_tenant: { objects: 1 }, objects: [],
  })
})

test("a reference column of a table this command has never heard of keeps its objects", async () => {
  await files.write("/kept.md", "kept")
  await age()
  const key = await put("later")
  expect((await find()).objects).toHaveLength(1)
  await fixture.admin.query("CREATE TABLE added_later (preview_object_ref text)")
  await fixture.admin.query("INSERT INTO added_later VALUES ($1)", [key])
  expect((await find()).objects).toHaveLength(0)
})

test("every core table that may hold an object key is covered, or left out for a reason", async () => {
  const columns = await referenceColumns(fixture.engine.db)
  const covered = new Set(columns.map((column) => column.table_name))
  const marked = Object.entries(CORE_TABLES).filter(([, table]) => table.holds.includes("objectRef")).map(([name]) => name)
  expect(marked.filter((name) => !covered.has(name)).sort()).toEqual([
    // `artifacts.source_id` is read by a statement of its own.
    "artifacts",
    // Queues of the engine's own deletions; `upload_ledger` is the record of an upload, the file it became is in `captures`.
    "branch_released_blobs", "entries", "host_content_blob_cleanup_outbox",
    // `purge_blob_candidates` holds keys of the disk store only; `entries` and `versions` have no column with a key.
    "purge_blob_candidates", "tenant_deletion_cleanup_outbox", "upload_ledger", "versions",
  ])
})

test("a table the database role may not read stops the run instead of hiding what it names", async () => {
  await files.write("/kept.md", "kept")
  const branch = await branches.create("b")
  await branches.write(branch.id, "/node.md", "node")
  await age()
  await fixture.admin.query(`REVOKE SELECT ON branch_nodes FROM ${
    (await fixture.engine.db.query<{ role: string }>("SELECT quote_ident(current_user) AS role")).rows[0]?.role ?? ""}`)
  await expect(find()).rejects.toThrow("permission denied")
})

test("a database that names none of the objects is refused instead of listing everything", async () => {
  await put("one")
  await expect(find()).rejects.toThrow("names none of the listed objects")
})

test("the command fails and says so when no object belongs to a tenant of the database, and an empty store is fine", async () => {
  const argv = process.argv
  const run = async (env: Record<string, string>) => {
    vi.resetModules()
    vi.doMock("../db/db-pg.js", () => ({
      connectPgClient: () => Promise.resolve({}),
      createClientDb: () => Object.assign(Object.create(fixture.engine.db) as object, { close: () => Promise.resolve() }),
    }))
    for (const [name, value] of Object.entries({
      MIRABASE_MIGRATION_DATABASE_URL: "postgres://user@127.0.0.1:1/unused", MIRABASE_PUBLIC_BASE_URL: "http://127.0.0.1:1",
      MIRABASE_OBJECT_STORE_DRIVER: "local", MIRABASE_OBJECT_STORE_LOCAL_DIR: root, MIRABASE_OBJECT_STORE_KEY_SECRET: SECRET, ...env,
    })) vi.stubEnv(name, value)
    process.argv = ["node", "unreferenced-objects-cli.js"]
    process.exitCode = undefined
    const lines: string[] = []
    const errors: string[] = []
    vi.spyOn(console, "log").mockImplementation((line: string) => { lines.push(line) })
    vi.spyOn(console, "error").mockImplementation((...parts: string[]) => { errors.push(parts.join(" ")) })
    try {
      await import("./unreferenced-objects-cli.js")
      await vi.waitFor(() => { expect(lines.some((line) => line.startsWith('{"totals"')) || errors.length > 0).toBe(true) }, 10_000)
      await new Promise((resolve) => setImmediate(resolve))
      return { exitCode: process.exitCode, output: lines.join("\n"), errors: errors.join("\n") }
    } finally {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      vi.doUnmock("../db/db-pg.js")
      process.argv = argv
      process.exitCode = undefined
    }
  }

  await mkdir(join(root, "objects", "t"), { recursive: true })
  expect(await run({})).toMatchObject({ exitCode: undefined, output: expect.stringContaining('"listed":{"objects":0') as string, errors: "" })

  await files.write("/kept.md", "kept")
  expect(await run({})).toMatchObject({ exitCode: undefined, output: expect.stringContaining('"referenced":{"objects":1') as string, errors: "" })

  const wrong = await run({ MIRABASE_OBJECT_STORE_KEY_SECRET: "another-secret" })
  expect(wrong).toMatchObject({ exitCode: 1, output: expect.stringContaining('"unknown_tenant":{"objects":1') as string })
  expect(wrong.errors).toContain("nothing was checked: none of the 1 listed objects belongs to a tenant of this database")
  expect(wrong.errors).toContain("MIRABASE_OBJECT_STORE_KEY_SECRET is not the secret")
  expect(wrong.errors).not.toContain("another-secret")
})

test("an S3 listing follows every page and refuses an incomplete answer", async () => {
  const queries: (Record<string, unknown> | undefined)[] = []
  const pages = [
    "<IsTruncated>true</IsTruncated><NextContinuationToken>two</NextContinuationToken><Contents><Key>t/a</Key><Size>1</Size><LastModified>2020-01-01T00:00:00.000Z</LastModified></Contents>",
    "<IsTruncated>false</IsTruncated><Contents><Key>t/b</Key><Size>2</Size><LastModified>2020-01-01T00:00:00.000Z</LastModified></Contents>",
    "<IsTruncated>true</IsTruncated><Contents><Key>t/c</Key><Size>2</Size><LastModified>2020-01-01T00:00:00.000Z</LastModified></Contents>",
  ]
  const requestHandler = {
    handle: (request: { readonly query?: Record<string, unknown> }) => {
      queries.push(request.query)
      return Promise.resolve({ response: new HttpResponse({
        statusCode: 200, headers: { "content-type": "application/xml" },
        body: Readable.from([Buffer.from(`<ListBucketResult>${pages[queries.length - 1] ?? ""}</ListBucketResult>`)]),
      }) })
    },
  }
  const config = { bucket: "b", region: "eu-west-1", keySecret: SECRET, accessKeyId: "a", secretAccessKey: "s" }
  const seen: StoredObject[] = []
  for await (const page of listS3Objects(config, { requestHandler })) seen.push(...page)
  expect(seen).toEqual([{ key: "t/a", size: 1, lastModified: LONG_AGO }, { key: "t/b", size: 2, lastModified: LONG_AGO }])
  expect(queries).toMatchObject([{ prefix: "t/" }, { prefix: "t/", "continuation-token": "two" }])
  await expect((async () => { for await (const _ of listS3Objects(config, { requestHandler })); })()).rejects.toThrow("incomplete listing")
})
