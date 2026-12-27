import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { afterEach, expect, test } from "vitest"

import { createEngine, type Engine } from "../engine.js"
import { bindDbToScope } from "@mirabase/database"
import type { Db } from "@mirabase/database"
import { L0Store } from "../entries/l0.js"
import { hashParts } from "./lineage-hash.js"
import { backfillLegacyLineage } from "./lineage-backfill.js"
import type { LineageDb } from "./lineage-types.js"

let engine: Engine | undefined
let root: string | undefined

/**
 * A cross-tenant handle for fixture inserts and assertions. The backfill spans tenants, while `engine.db` is bound to
 * the process tenant and RLS would reject or hide rows of other tenants.
 */
function admin(): Db {
  if (engine === undefined) throw new Error("fixture: engine not created yet")
  return bindDbToScope(engine.db, { kind: "all", reason: "test-fixture" })
}

afterEach(async () => {
  await engine?.db.close()
  if (root !== undefined) rmSync(root, { force: true, recursive: true })
  engine = undefined
  root = undefined
})

async function seedVersion(versionId: string, suffix: string, tenant = "tenant_local"): Promise<void> {
  if (engine === undefined || root === undefined) throw new Error("fixture is not initialized")
  const entryId = `entry-${suffix}`
  const captureId = `capture-${suffix}`
  const documentId = `document-${suffix}`
  const chunkId = `chunk-${suffix}`
  const capturePath = `captures/${captureId}.txt`
  const snapshotPath = `snapshots/${versionId}.html`
  const l0 = new L0Store(join(root, "l0"))
  await l0.put(capturePath, `RAW-${suffix}`, { kind: "content", version_id: versionId })
  await l0.put(snapshotPath, `<html>RAW-${suffix}</html>`, { kind: "snapshot", version_id: versionId })
  await admin().query(
    `INSERT INTO entries (id, tenant, source_type, input_hash, write_intent)
     VALUES ($1, $3, 'api', $2, 'publish')`,
    [entryId, hashParts(["entry", entryId]), tenant],
  )
  await admin().query(
    `INSERT INTO versions (id, entry_id, status, capture_id, published_at)
     VALUES ($1, $2, 'published', $3, now())`,
    [versionId, entryId, captureId],
  )
  await admin().query(
    `INSERT INTO captures (id, version_id, kind, l0_path, meta)
     VALUES ($1, $2, 'content', $3, '{"mime":"api_key=SECRET-LINEAGE-CANARY"}'::jsonb)`,
    [captureId, versionId, capturePath],
  )
  await admin().query(
    `INSERT INTO documents (id, version_id, title, content, content_format)
     VALUES ($1, $2, $3, $4, 'text')`,
    [documentId, versionId, `Title ${suffix}`, `Document ${suffix}`],
  )
  await admin().query(
    `INSERT INTO chunks (id, entry_id, version_id, document_id, seq, text, fts)
     VALUES ($1, $2, $3, $4, 0, $5, to_tsvector('simple', $5))`,
    [chunkId, entryId, versionId, documentId, `Chunk ${suffix}`],
  )
  await admin().query(
    `INSERT INTO embeddings (chunk_id, model, vec_f32)
     VALUES ($1, 'qa-model', $2::real[])`,
    [chunkId, `{${new Array(1024).fill("0").join(",")}}`],
  )
}

test("resumes one-version transactions with stable idempotent state", async () => {
  root = mkdtempSync(join(tmpdir(), "mirabase-lineage-backfill-"))
  engine = await createEngine({ dataDir: join(root, "db"), l0Dir: join(root, "l0"), env: {} })
  await seedVersion("version-a", "a")
  await seedVersion("version-b", "b")

  const interrupted = await backfillLegacyLineage(engine, { maxVersions: 1 })
  expect(interrupted).toMatchObject({ processed: 1, totalProcessed: 1, completed: false })
  expect((await admin().query<{ readonly count: number }>("SELECT COUNT(*)::int AS count FROM artifacts")).rows[0]?.count).toBe(6)

  await engine.db.close()
  engine = await createEngine({ dataDir: join(root, "db"), l0Dir: join(root, "l0"), env: {} })
  const resumed = await backfillLegacyLineage(engine)
  expect(resumed).toMatchObject({ processed: 1, totalProcessed: 2, completed: true })
  const rerun = await backfillLegacyLineage(engine)
  expect(rerun).toEqual({ processed: 0, totalProcessed: 2, completed: true, stateHash: resumed.stateHash })
  expect((await admin().query<{ readonly count: number }>("SELECT COUNT(*)::int AS count FROM artifacts")).rows[0]?.count).toBe(12)
  const serialized = (
    await admin().query<{ readonly value: string }>(
      "SELECT row_to_json(a)::text AS value FROM artifacts a UNION ALL SELECT row_to_json(r)::text FROM processing_runs r",
    )
  ).rows.map((row) => row.value).join("\n")
  expect(serialized).not.toContain("RAW-a")
  expect(serialized).not.toContain("RAW-b")
  expect(serialized).not.toContain("SECRET-LINEAGE-CANARY")
}, 30000)

test("the backfill covers all tenants and keeps a cursor per tenant", async () => {
  // The process tenant is a third value, and two tenants each have one existing version. The version id of alpha sorts
  // after that of beta: with a shared `cursor_version_id`, finishing alpha would move the cursor past beta's version,
  // which would then be skipped silently.
  root = mkdtempSync(join(tmpdir(), "mirabase-lineage-tenancy-"))
  engine = await createEngine({
    dataDir: join(root, "db"),
    l0Dir: join(root, "l0"),
    env: { MIRABASE_TENANT: "tenant_process" },
  })
  await seedVersion("ver_ffff0001", "alpha", "tenant_alpha")
  await seedVersion("ver_00000001", "beta", "tenant_beta")

  const result = await backfillLegacyLineage(engine)

  expect(result).toMatchObject({ processed: 2, totalProcessed: 2, completed: true })
  const perVersion = await admin().query<{ readonly version_id: string; readonly count: number }>(
    "SELECT version_id, COUNT(*)::int AS count FROM artifacts GROUP BY version_id ORDER BY version_id",
  )
  expect(perVersion.rows).toEqual([
    { version_id: "ver_00000001", count: 6 },
    { version_id: "ver_ffff0001", count: 6 },
  ])
}, 30000)

test("a version costs the same number of rows and statements however many were done before", async () => {
  root = mkdtempSync(join(tmpdir(), "mirabase-lineage-cost-"))
  engine = await createEngine({ dataDir: join(root, "db"), l0Dir: join(root, "l0"), env: {} })
  for (const suffix of ["a", "b", "c", "d", "e"]) await seedVersion(`version-${suffix}`, suffix)
  const base = engine.db
  let rows = 0
  let statements = 0
  const counted = (db: LineageDb): LineageDb["query"] => async (sql, params) => {
    const result = await db.query<never>(sql, params)
    statements += 1
    // The page of versions still to check gets shorter with every call; it is not what this test measures.
    if (!sql.includes("WITH page AS")) rows += result.rows.length
    return result
  }
  const db: Db = { ...base, query: counted(base), transaction: (work) => base.transaction((tx) => work({ ...tx, query: counted(tx) })) }

  const costs: { readonly rows: number; readonly statements: number }[] = []
  for (let call = 0; call < 4; call += 1) {
    rows = 0
    statements = 0
    expect(await backfillLegacyLineage({ ...engine, db }, { maxVersions: 1 })).toMatchObject({ processed: 1, completed: false })
    costs.push({ rows, statements })
  }

  // The first call finds no checkpoint row, the later ones one row each time they load it.
  expect(costs.slice(2)).toEqual([costs[1], costs[1]])
}, 30000)

test("a direct upload that parse has not verified yet is left alone", async () => {
  // Its capture artifact is missing on purpose. Recording one here would store a placeholder where parse expects the
  // hash of the original.
  root = mkdtempSync(join(tmpdir(), "mirabase-lineage-upload-"))
  engine = await createEngine({ dataDir: join(root, "db"), l0Dir: join(root, "l0"), env: {} })
  await admin().query(
    `INSERT INTO entries (id, tenant, source_type, input_hash, write_intent)
     VALUES ('entry-upload', 'tenant_local', 'upload', $1, 'publish')`,
    [hashParts(["entry-upload"])],
  )
  await admin().query("INSERT INTO versions (id, entry_id, status, capture_id) VALUES ('version-upload', 'entry-upload', 'accepted', 'capture-upload')")
  await admin().query("INSERT INTO captures (id, version_id, kind, object_ref) VALUES ('capture-upload', 'version-upload', 'file', 'objects/upload')")

  expect(await backfillLegacyLineage(engine)).toMatchObject({ processed: 0, completed: true })
  expect((await admin().query("SELECT id FROM artifacts")).rows).toEqual([])
}, 30000)

test("continues a checkpoint saved before versions with complete lineage were passed over", async () => {
  root = mkdtempSync(join(tmpdir(), "mirabase-lineage-continue-"))
  engine = await createEngine({ dataDir: join(root, "db"), l0Dir: join(root, "l0"), env: {} })
  await seedVersion("version-a", "a")
  await seedVersion("version-b", "b")
  await admin().query(
    `INSERT INTO backfill_checkpoints (name, cursor_version_id, processed_count, state_hash, completed)
     VALUES ('legacy-lineage-v1#tenant_local', 'version-a', 1, $1, FALSE)`,
    [hashParts(["saved by 0.11"])],
  )

  expect(await backfillLegacyLineage(engine)).toMatchObject({ processed: 1, totalProcessed: 2, completed: true })
  expect((await admin().query("SELECT DISTINCT version_id FROM artifacts")).rows).toEqual([{ version_id: "version-b" }])
}, 30000)

test("two workers that start together backfill each version once", async () => {
  root = mkdtempSync(join(tmpdir(), "mirabase-lineage-workers-"))
  const config = { dataDir: join(root, "db"), l0Dir: join(root, "l0"), env: {} }
  engine = await createEngine(config)
  const suffixes = ["a", "b", "c", "d", "e", "f"]
  for (const suffix of suffixes) await seedVersion(`version-${suffix}`, suffix)
  const other = await createEngine(config)
  try {
    const results = await Promise.all([backfillLegacyLineage(engine), backfillLegacyLineage(other)])
    expect(results.reduce((sum, result) => sum + result.processed, 0)).toBe(suffixes.length)
    expect(await backfillLegacyLineage(engine)).toMatchObject({ processed: 0, totalProcessed: suffixes.length, completed: true })
    expect((await admin().query("SELECT version_id FROM processing_runs WHERE status = 'succeeded'")).rows).toHaveLength(suffixes.length)
  } finally {
    await other.db.close()
  }
}, 30000)
