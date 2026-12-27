import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { sweepDeveloperRetention } from "../lifecycle/change-event-retention.js"
import {
  DEFAULT_PROCESSING_RETENTION_DAYS, PROCESSING_RETENTION_ENV, processingRetentionDays, sweepExpiredJobs, sweepExpiredProcessingRecords,
} from "../lifecycle/processing-record-retention.js"
import { captureLogs } from "../observability/logger.js"
import { backfillLegacyLineage } from "../processing/lineage-backfill.js"
import { PgDenseScopeTooLargeError } from "../search-projection/pg-candidate-index.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILES, FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"
import { TREE_TENANT } from "./tree-test-support.js"

// Retention of processing records: what processing a file version leaves behind goes 30 days after the version was
// replaced; the current version keeps everything.

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient
let logs: ReturnType<typeof captureLogs>

beforeEach(async () => {
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex() })
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
  files = fileClient(app, () => admin.token)
  logs = captureLogs()
})

afterEach(async () => {
  logs.restore()
  await fixture.close()
})

const text = (edit: number): string =>
  Array.from({ length: 12 }, (_, index) => `## Part ${String(index)}\n\nThe harbour plan, part ${String(index)}. ${"Boats leave at noon. ".repeat(40)}`)
    .join("\n\n") + `\n\n## Status\n\nEdit number ${String(edit)} of the harbour plan.\n`

interface File { readonly entryId: string; readonly versions: readonly string[] }

/** One file written `writes` times, each version processed before the next write. */
async function writeFile(path: string, writes: number): Promise<File> {
  const versions: string[] = []
  let entryId = ""
  for (let edit = 1; edit <= writes; edit += 1) {
    const receipt = await files.write(path, text(edit))
    entryId = receipt.entry.id
    versions.push(receipt.version_id)
    await processUntilIdle(fixture.engine)
  }
  return { entryId, versions }
}

/** Moves everything processing has recorded so far `days` into the past. The records are immutable, hence the triggers. */
async function age(days: number): Promise<void> {
  const back = (table: string, columns: readonly string[]): string =>
    `ALTER TABLE ${table} DISABLE TRIGGER USER;
     UPDATE ${table} SET ${columns.map((column) => `${column} = ${column} - interval '${String(days)} days'`).join(", ")};
     ALTER TABLE ${table} ENABLE TRIGGER USER;`
  await fixture.admin.exec([
    back("versions", ["created_at", "updated_at", "published_at"]),
    back("artifacts", ["created_at"]),
    back("processing_runs", ["started_at", "finished_at"]),
    back("jobs", ["created_at", "updated_at"]),
    back("job_runs", ["started_at", "heartbeat_at", "lease_expires_at", "finished_at"]),
  ].join("\n"))
}

const sweepAll = async (): Promise<number> => await sweepExpiredProcessingRecords(fixture.engine) + await sweepExpiredJobs(fixture.engine)

async function ids(sql: string, params: readonly unknown[] = []): Promise<readonly string[]> {
  return (await fixture.admin.query<{ readonly id: string }>(sql, params)).rows.map((row) => row.id)
}

const TABLES = ["artifacts", "artifact_derivations", "processing_runs", "jobs", "job_runs"] as const

async function counts(): Promise<Readonly<Record<string, number>>> {
  const found = await Promise.all(TABLES.map(async (table) =>
    [table, (await fixture.admin.query<{ readonly n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n ?? -1] as const))
  return Object.fromEntries(found)
}

/** Every record of one version, by table. */
async function recordsOf(version: string): Promise<Readonly<Record<string, readonly string[]>>> {
  return {
    artifacts: await ids("SELECT id FROM artifacts WHERE version_id = $1 ORDER BY id", [version]),
    derivations: await ids("SELECT d.id FROM artifact_derivations d JOIN artifacts a ON a.id = d.output_artifact_id WHERE a.version_id = $1 ORDER BY d.id", [version]),
    runs: await ids("SELECT id FROM processing_runs WHERE version_id = $1 ORDER BY id", [version]),
    jobs: await ids("SELECT id FROM jobs WHERE version_id = $1 ORDER BY id", [version]),
  }
}

async function kindsOf(version: string): Promise<readonly string[]> {
  return ids("SELECT DISTINCT kind AS id FROM artifacts WHERE version_id = $1 ORDER BY 1", [version])
}

const get = (path: string): Promise<Response> => Promise.resolve(app.request(path, { headers: keyHeaders(admin.token) }))
const post = (path: string, body: Json = {}): Promise<Response> =>
  Promise.resolve(app.request(path, { method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify(body) }))

/** The body as text; the request must have succeeded. */
async function ok(response: Response): Promise<string> {
  const body = await response.text()
  expect(response.status, body).toBeLessThan(300)
  return body
}

test("the window is 30 days by default, 0 or off keeps everything, and a wrong value is refused", () => {
  const days = (value: string): number | undefined => processingRetentionDays({ [PROCESSING_RETENTION_ENV]: value })
  expect(processingRetentionDays({})).toBe(DEFAULT_PROCESSING_RETENTION_DAYS)
  expect(DEFAULT_PROCESSING_RETENTION_DAYS).toBe(30)
  expect(days(" 90 ")).toBe(90)
  expect(days("7")).toBe(7)
  expect(days("0")).toBeUndefined()
  expect(days("off")).toBeUndefined()
  for (const wrong of ["6", "3651", "-1", "1.5", "thirty", "30d"]) expect(() => days(wrong)).toThrow(/MIRABASE_PROCESSING_RETENTION_DAYS/u)
})

describe("what goes and what stays", () => {
  test("old records of replaced versions go, the current version keeps all of its own", async () => {
    const { versions } = await writeFile("/plan.md", 4)
    const current = versions.at(-1) ?? ""
    await age(31)
    const kept = await recordsOf(current)
    const before = await counts()
    expect(await kindsOf(versions[0] ?? "")).toEqual(["capture", "chunk", "document", "embedding", "publication"])

    await sweepDeveloperRetention(fixture.engine, new AbortController().signal)

    expect(await recordsOf(current)).toEqual(kept)
    for (const version of versions.slice(0, -1)) {
      // The original and the parsed text keep their record and the edge between them.
      expect(await kindsOf(version)).toEqual(["capture", "document"])
      expect((await recordsOf(version))["derivations"]).toHaveLength(1)
      expect((await recordsOf(version))["jobs"]).toEqual([])
      expect(await ids("SELECT DISTINCT operation AS id FROM processing_runs WHERE version_id = $1 ORDER BY 1", [version])).toEqual(["capture", "normalize"])
    }
    const after = await counts()
    for (const table of TABLES) expect(after[table], table).toBeLessThan(before[table] ?? 0)
    expect(logs.lines().map((line) => line["event"])).toEqual(expect.arrayContaining(["processing_records.retention_swept", "jobs.retention_swept"]))

    // A second run has nothing to do.
    expect(await sweepAll()).toBe(0)
    expect(await counts()).toEqual(after)
  })

  test("records younger than the window stay, and a file written once keeps everything", async () => {
    await writeFile("/plan.md", 3)
    await age(29)
    const once = await writeFile("/once.md", 1)
    const before = await counts()
    expect(await sweepAll()).toBe(0)
    expect(await counts()).toEqual(before)
    await age(400)
    const kept = await recordsOf(once.versions[0] ?? "")
    expect(await sweepAll()).toBeGreaterThan(0)
    expect(await recordsOf(once.versions[0] ?? "")).toEqual(kept)
  })

  test("the window starts when a version is replaced, not when it was written", async () => {
    const { versions: [first = ""] } = await writeFile("/plan.md", 1)
    await age(60)
    const kept = await recordsOf(first)
    const edited = await files.write("/plan.md", text(2))
    await processUntilIdle(fixture.engine)
    expect(await sweepAll()).toBe(0)
    await age(29)
    expect(await sweepAll()).toBe(0)
    expect(await recordsOf(first)).toEqual(kept)
    expect((await get(`/v2/jobs/${kept["jobs"]?.[0] ?? ""}`)).status).toBe(200)

    await age(2)
    const current = await recordsOf(edited.version_id)
    expect(await sweepAll()).toBeGreaterThan(0)
    expect(await kindsOf(first)).toEqual(["capture", "document"])
    expect((await recordsOf(first))["jobs"]).toEqual([])
    expect(await recordsOf(edited.version_id)).toEqual(current)
  })

  test("the version before a file was emptied goes as well, and the empty version stays as it is", async () => {
    const { versions: [first = ""] } = await writeFile("/plan.md", 1)
    await age(60)
    const emptied = await files.write("/plan.md", "")
    await processUntilIdle(fixture.engine)
    expect(await ids("SELECT status AS id FROM versions WHERE id = $1", [emptied.version_id])).toEqual(["no_recallable_content"])
    expect(await sweepAll()).toBe(0)
    await age(31)
    const current = await recordsOf(emptied.version_id)
    expect(await sweepAll()).toBeGreaterThan(0)
    expect(await kindsOf(first)).toEqual(["capture", "document"])
    expect(await recordsOf(emptied.version_id)).toEqual(current)
  })

  test("a version replaced today keeps its jobs, also when the new version was parsed long ago", async () => {
    const { versions: [first = ""] } = await writeFile("/plan.md", 2)
    await age(60)
    await fixture.admin.exec("UPDATE versions SET published_at = now() WHERE status = 'published'")
    const kept = await recordsOf(first)
    expect(kept["jobs"]).not.toEqual([])
    // A finished job of the vector projection belongs to no version and may go.
    await sweepAll()
    expect(await recordsOf(first)).toEqual(kept)
  })

  test("off keeps everything", async () => {
    await writeFile("/plan.md", 3)
    await age(80)
    const before = await counts()
    for (const value of ["0", "off"]) {
      await sweepDeveloperRetention({ ...fixture.engine, env: { ...fixture.engine.env, [PROCESSING_RETENTION_ENV]: value } }, new AbortController().signal)
      expect(await counts()).toEqual(before)
    }
  })

  test.each(["queued", "running", "failed", "dead", "not_configured"])("a version whose main job is %s keeps its records and that job", async (status) => {
    const { versions } = await writeFile("/plan.md", 3)
    const [held = "", freed = ""] = versions
    await age(60)
    const job = (await ids("SELECT id FROM jobs WHERE version_id = $1 AND stage = 'index'", [held]))[0] ?? ""
    await fixture.admin.exec(`ALTER TABLE jobs DISABLE TRIGGER USER; UPDATE jobs SET status = '${status}' WHERE id = '${job}'; ALTER TABLE jobs ENABLE TRIGGER USER;`)
    const before = await recordsOf(held)
    expect(await sweepAll()).toBeGreaterThan(0)
    const after = await recordsOf(held)
    expect({ ...after, jobs: [] }).toEqual({ ...before, jobs: [] })
    expect(after["jobs"]).toContain(job)
    expect(await kindsOf(freed)).toEqual(["capture", "document"])
  })

  test("a relate job skipped in a large library is kept: the status of the replaced version is read from it", async () => {
    Object.assign(fixture.engine, { entryCentroidCandidateIndex: { searchCentroids: () => Promise.reject(new PgDenseScopeTooLargeError(50_000)) } })
    const { versions: [first = ""] } = await writeFile("/plan.md", 3)
    await age(31)
    const status = async (): Promise<unknown> => JSON.parse(await ok(await get(`/v2/versions/${first}/status`)))
    const before = await status()
    expect(before).toMatchObject({ state: "processed", degraded: true, enrichments: { relations: "skipped" } })

    expect(await sweepAll()).toBeGreaterThan(0)

    expect(await ids("SELECT stage AS id FROM jobs WHERE version_id = $1", [first])).toEqual(["relate"])
    expect(await status()).toEqual(before)
  })

  test("a version that a branch, a snapshot, a proposal, the projection or a reprocess request names keeps its records", async () => {
    const { entryId, versions } = await writeFile("/plan.md", 3)
    const [held = ""] = versions
    await age(60)
    const before = await recordsOf(held)
    const names: readonly (readonly [string, string])[] = [
      ["branch_nodes", `INSERT INTO branch_nodes (SELECT (jsonb_populate_record(NULL::branch_nodes, jsonb_build_object('tenant', $1::text, 'base_entry_id', $2::text, 'base_version_id', $3::text))).*)`],
      ["space_snapshot_files", `INSERT INTO space_snapshot_files (SELECT (jsonb_populate_record(NULL::space_snapshot_files, jsonb_build_object('tenant', $1::text, 'entry_id', $2::text, 'version_id', $3::text))).*)`],
      ["change_proposals", `INSERT INTO change_proposals (SELECT (jsonb_populate_record(NULL::change_proposals, jsonb_build_object('tenant', $1::text, 'entry_id', $2::text, 'base_version_id', $3::text, 'status', 'open'))).*)`],
      ["reprocess_requests", `INSERT INTO reprocess_requests (SELECT (jsonb_populate_record(NULL::reprocess_requests, jsonb_build_object('tenant', $1::text, 'entry_id', $2::text, 'source_version_id', $3::text))).*)`],
      ["search_projection_points", `INSERT INTO search_projection_points (SELECT (jsonb_populate_record(NULL::search_projection_points, jsonb_build_object('tenant', $1::text, 'entry_id', $2::text, 'source_version_id', $3::text))).*)`],
    ]
    for (const [table, insert] of names) {
      // Only the names matter here; the constraints of the row are the business of the table's own tests.
      await relax(table)
      await fixture.admin.query(insert, [TREE_TENANT, entryId, held])
      await sweepAll()
      expect((await recordsOf(held))["artifacts"], table).toEqual(before["artifacts"])
      expect((await recordsOf(held))["runs"], table).toEqual(before["runs"])
      await fixture.admin.query(`DELETE FROM ${table}`)
    }
    await sweepAll()
    expect(await kindsOf(held)).toEqual(["capture", "document"])
  })

  test("a file in the trash is left alone, and so is a tenant in deletion", async () => {
    await writeFile("/plan.md", 3)
    await age(60)
    const before = await counts()
    await fixture.admin.query("UPDATE entries SET deleted = TRUE")
    expect(await sweepAll()).toBe(0)
    await fixture.admin.query("UPDATE entries SET deleted = FALSE")
    await fixture.admin.query("INSERT INTO tenant_lifecycle_state (tenant, state) VALUES ($1, 'deleting') ON CONFLICT (tenant) DO UPDATE SET state = 'deleting'", [TREE_TENANT])
    expect(await sweepAll()).toBe(0)
    expect(await counts()).toEqual(before)
    await fixture.admin.query("UPDATE tenant_lifecycle_state SET state = 'active' WHERE tenant = $1", [TREE_TENANT])
    expect(await sweepAll()).toBeGreaterThan(0)
  })
})

/** Drops the checks, keys and NOT NULLs of a table, so that a row can hold nothing but the names a test is about. */
async function relax(table: string): Promise<void> {
  const constraints = await ids("SELECT conname AS id FROM pg_constraint WHERE conrelid = $1::regclass AND contype <> 'n'", [table])
  for (const name of constraints) await fixture.admin.exec(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS "${name}" CASCADE`)
  for (const column of await ids("SELECT attname AS id FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND attnotnull AND NOT attisdropped", [table])) {
    await fixture.admin.exec(`ALTER TABLE ${table} ALTER COLUMN "${column}" DROP NOT NULL`)
  }
  await fixture.admin.exec(`ALTER TABLE ${table} DISABLE TRIGGER USER`)
}

describe("how it deletes", () => {
  test("small batches and pages reach the same end, and an aborted run stops between batches", async () => {
    const first = await writeFile("/plan.md", 3)
    const second = await writeFile("/other.md", 3)
    await age(60)
    const aborted = new AbortController()
    aborted.abort()
    const before = await counts()
    expect(await sweepExpiredProcessingRecords(fixture.engine, { signal: aborted.signal })).toBe(0)
    expect(await counts()).toEqual(before)

    expect(await sweepExpiredProcessingRecords(fixture.engine, { batchSize: 5, pageSize: 1 })).toBeGreaterThan(0)
    expect(await sweepExpiredJobs(fixture.engine, { batchSize: 2, pageSize: 1 })).toBeGreaterThan(0)
    for (const version of [...first.versions.slice(0, -1), ...second.versions.slice(0, -1)]) {
      expect(await kindsOf(version)).toEqual(["capture", "document"])
      expect((await recordsOf(version))["jobs"]).toEqual([])
    }
  })

  test("a run that was stopped is continued by another process where it stopped, and a finished pass starts over", async () => {
    const written = [await writeFile("/plan.md", 2), await writeFile("/other.md", 2)]
    await age(60)
    const entries = await ids("SELECT id FROM entries ORDER BY id")
    /** One run in a process of its own (nothing in memory is shared); returns where each page started. */
    const run = async (stopAtPage?: number): Promise<readonly unknown[]> => {
      const stop = new AbortController()
      const pages: unknown[] = []
      const db = new Proxy(fixture.engine.db, {
        get(target, key) {
          const value: unknown = Reflect.get(target, key)
          if (key !== "query" || typeof value !== "function") return value
          return (sql: string, params?: readonly unknown[]): unknown => {
            if (sql.startsWith("SELECT id FROM entries")) pages.push(params?.[0])
            if (pages.length === stopAtPage) stop.abort()
            return Reflect.apply(value, target, [sql, params])
          }
        },
      })
      await sweepExpiredJobs({ ...fixture.engine, db }, { pageSize: 1, signal: stop.signal })
      return pages
    }
    // Stopped while on its second page: that page is taken up again.
    expect(await run(2)).toEqual(["", entries[0]])
    expect(await run()).toEqual([entries[0], entries[1]])
    expect(await run()).toEqual(["", entries[0], entries[1]])
    for (const file of written) expect((await recordsOf(file.versions[0] ?? ""))["jobs"]).toEqual([])
  })

  test("a batch that fails is logged, the other tenants and the other step go on, and the next run finishes", async () => {
    await writeFile("/plan.md", 3)
    // A second tenant, copied from the first by its ids only: entry, two versions, one old artifact.
    await fixture.admin.exec(`
      INSERT INTO entries (id, tenant, source_type, input_hash, write_intent) VALUES ('0-entry-b', 'tenant-b', 'api', 'h', 'publish');
      INSERT INTO versions (id, entry_id, status, published_at) VALUES ('vb1', '0-entry-b', 'archived', now() - interval '1 day'), ('vb2', '0-entry-b', 'published', now());
      UPDATE entries SET current_version_id = 'vb2', latest_version_id = 'vb2' WHERE id = '0-entry-b';
      INSERT INTO processing_runs (id, tenant, entry_id, version_id, operation, status, input_hash, output_hash, processor_name, processor_version, config_hash, finished_at)
        VALUES ('run-b', 'tenant-b', '0-entry-b', 'vb1', 'index', 'succeeded', repeat('a', 64), repeat('b', 64), 'p', '1', repeat('c', 64), now());
      INSERT INTO artifacts (id, tenant, entry_id, version_id, kind, boundary, content_hash, source_table, source_id, created_by_run_id)
        VALUES ('art-b', 'tenant-b', '0-entry-b', 'vb1', 'chunk', 'l2_index', repeat('d', 64), 'chunks', 'cb', 'run-b');`)
    await age(60)
    await fixture.admin.exec(`
      CREATE FUNCTION refuse_b() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.tenant = 'tenant-b' THEN RAISE EXCEPTION 'refused'; END IF; RETURN OLD; END $$;
      CREATE TRIGGER refuse_b BEFORE DELETE ON artifacts FOR EACH ROW EXECUTE FUNCTION refuse_b();`)
    const before = await counts()
    await sweepDeveloperRetention(fixture.engine, new AbortController().signal)
    expect(logs.lines().map((line) => line["event"])).toContain("processing_records.batch_failed")
    expect(await ids("SELECT id FROM artifacts WHERE tenant = 'tenant-b'")).toEqual(["art-b"])
    expect((await counts())["artifacts"]).toBeLessThan(before["artifacts"] ?? 0)
    expect((await counts())["jobs"]).toBeLessThan(before["jobs"] ?? 0)

    await fixture.admin.exec("DROP TRIGGER refuse_b ON artifacts")
    expect(await sweepAll()).toBe(2)
    expect(await ids("SELECT id FROM artifacts WHERE tenant = 'tenant-b' UNION ALL SELECT id FROM processing_runs WHERE tenant = 'tenant-b'")).toEqual([])
  })

  test("the records stay immutable for everyone else", async () => {
    await writeFile("/plan.md", 2)
    await expect(fixture.admin.query("DELETE FROM artifact_derivations")).rejects.toThrow()
    await expect(fixture.admin.query("DELETE FROM processing_runs")).rejects.toThrow()
  })
})

describe("after the sweep", () => {
  test("search, context, old versions, diff, lineage, the job of the current version, reprocess and purge still work", async () => {
    const { entryId, versions } = await writeFile("/plan.md", 4)
    const [old = ""] = versions
    const oldJob = (await ids("SELECT id FROM jobs WHERE version_id = $1 AND stage = 'parse'", [old]))[0] ?? ""
    const currentJob = (await ids("SELECT id FROM jobs WHERE version_id = $1 AND stage = 'parse'", [versions.at(-1)]))[0] ?? ""
    await age(60)
    const paths = [
      `/v2/entries/${entryId}/lineage`, `/v2/entries/${entryId}/versions`, `/v2/entries/${entryId}/processing`,
      `/v2/entries/${entryId}/diff?from=${old}`, `/v2/entries/${entryId}/content?version=${old}`, `/v2/jobs/${currentJob}`,
    ]
    const read = (): Promise<readonly Json[]> => Promise.all(paths.map(async (path) => ({ path, body: await ok(await get(path)) })))
    const before = await read()
    expect((await get(`/v2/jobs/${oldJob}`)).status).toBe(200)
    expect(await sweepAll()).toBeGreaterThan(0)

    expect(await read()).toEqual(before)
    expect(before.at(-2)?.["body"]).toContain("Edit number 1")
    // The job of a replaced version answers like an unknown id.
    const gone = await get(`/v2/jobs/${oldJob}`)
    const unknown = await get("/v2/jobs/job_unknown")
    expect(gone.status).toBe(404)
    expect((await gone.json() as { error: Json }).error["code"]).toBe((await unknown.json() as { error: Json }).error["code"])

    expect(await ok(await post("/v2/retrieval/search", { query: "harbour plan" }))).toContain(entryId)
    expect(await ok(await post("/v2/retrieval/context", { task: "harbour plan" }))).toContain("harbour")

    await ok(await post(`/v2/entries/${entryId}/reprocess`))
    await processUntilIdle(fixture.engine)
    expect(await ok(await get(`/v2/entries/${entryId}/processing`))).toContain("\"ready\"")

    // Going back to the oldest version writes and processes its text again.
    await ok(await post(`/v2/entries/${entryId}/revert`, { version_id: old }))
    await processUntilIdle(fixture.engine)
    expect(await ok(await files.get("/plan.md", "&view=text"))).toContain("Edit number 1")

    await age(60)
    await sweepAll()
    await ok(await files.remove("/plan.md"))
    await ok(await post(`/v2/entries/${entryId}/purge`))
    await processUntilIdle(fixture.engine)
    // A purge erases the content and marks the records that are left as invalid; none of them is missed.
    expect(await ids("SELECT id FROM documents WHERE version_id IN (SELECT id FROM versions WHERE entry_id = $1)", [entryId])).toEqual([])
    expect(await ids("SELECT a.id FROM artifacts a WHERE a.entry_id = $1 AND NOT EXISTS (SELECT 1 FROM artifact_invalidations i WHERE i.artifact_id = a.id)", [entryId])).toEqual([])
    expect((await get(`${FILES}?path=${encodeURIComponent("/plan.md")}`)).status).toBe(404)
  })

  test("the lineage backfill does not record again what the sweep deleted", async () => {
    await writeFile("/plan.md", 4)
    await age(60)
    await sweepAll()
    const swept = await ids("SELECT id FROM artifacts ORDER BY id")
    const edges = await ids("SELECT id FROM artifact_derivations ORDER BY id")
    expect((await backfillLegacyLineage(fixture.engine)).completed).toBe(true)
    expect(await ids("SELECT id FROM artifacts ORDER BY id")).toEqual(swept)
    expect(await ids("SELECT id FROM artifact_derivations ORDER BY id")).toEqual(edges)
    // A restart finds the backfill done and the sweep finds nothing.
    expect((await backfillLegacyLineage(fixture.engine)).processed).toBe(0)
    expect(await sweepAll()).toBe(0)
  })
})
