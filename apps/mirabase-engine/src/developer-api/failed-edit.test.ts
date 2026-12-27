import { runAcrossAllTenants } from "@mirabase/database"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { markJobDead } from "../jobs/dead-letters.js"
import { PROCESSING_RETRY_DELAYS_SECONDS, retryInterruptedProcessing } from "../jobs/processing-retry.js"
import { reclaimExpiredJobs } from "../jobs/transitions.js"
import { runWatchdogSweep } from "../jobs/watchdog.js"
import { findDroppedEdits, repairDroppedEdit } from "../ops/dropped-edits.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"

// A write that was answered as saved is never replaced by older text because its processing failed. Real routes, a real
// key and a real database; the failure is raised by the database itself.

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient

// The dossier is one of the reads that must not show the replaced text.
const ENV = { ...FILE_ENV, MIRABASE_KNOWLEDGE_MAP: "on", MIRABASE_DEVELOPER_PROCESSING_EVENTS: "on" }

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(ENV)
  files = fileClient(app, () => admin.token)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await fixture.close()
})

const OLD = "The account number is 1111, sapphire."
const NEW = "The account number is removed, emerald."
/** The number in the older text, as a word of its own: a random job id can hold the same four digits. */
const OLD_NUMBER = /\b1111\b/

async function json(method: string, path: string, body?: unknown): Promise<Json> {
  const response = await app.request(path, {
    method, headers: keyHeaders(admin.token), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  expect(response.status, await response.clone().text()).toBeLessThan(300)
  return await response.json() as Json
}

const status = (versionId: string): Promise<Json> => json("GET", `/v2/versions/${versionId}/status`)

async function found(query: string): Promise<readonly Json[]> {
  return (await json("POST", "/v2/retrieval/search", { query }))["data"] as readonly Json[]
}

async function packed(task: string): Promise<string> {
  return JSON.stringify((await json("POST", "/v2/retrieval/context", { task, tier: "fast" }))["items"])
}

/** Every statement that stores a chunk is cancelled by the server (57014), as a statement timeout does. */
function chunkWritesTimeOut(): Promise<() => Promise<void>> {
  return writesFail("chunks", "57014", "canceling statement due to statement timeout")
}

async function writesFail(table: "chunks" | "documents", state: string, message: string): Promise<() => Promise<void>> {
  await fixture.admin.exec(`CREATE FUNCTION test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION '${message}' USING ERRCODE = '${state}'; END $$;
    CREATE TRIGGER test_refuse BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION test_refuse()`)
  return async () => { await fixture.admin.exec(`DROP TRIGGER test_refuse ON ${table}; DROP FUNCTION test_refuse()`) }
}

/** The processing events of a version, in order: the operation, and the code of a failure. */
async function processingEvents(versionId: string): Promise<readonly string[]> {
  const changes = "/v2/spaces/col-default-alice/changes"
  const start = String((await json("GET", changes))["cursor"]).replace(/\.\d+$/u, ".0")
  const page = await json("GET", `${changes}?cursor=${start}&ops=searchable,processed,processing_failed`)
  expect(page["has_more"]).toBe(false)
  return (page["data"] as readonly Json[]).filter((event) => event["version_id"] === versionId)
    .map((event) => [event["op"], event["error_code"]].filter((part) => part !== undefined).join(" "))
}

/** Lets the given time pass for the failed jobs and runs one watchdog sweep. */
async function sweepAfter(seconds: number): Promise<number> {
  await fixture.admin.query("UPDATE jobs SET updated_at = updated_at - make_interval(secs => $1) WHERE status IN ('failed', 'dead')", [seconds])
  return (await runWatchdogSweep(fixture.engine.db)).retriedProcessing
}

/** No read that means "now" returns the older text: search, context, a file card. */
async function expectOldTextGone(): Promise<void> {
  expect(JSON.stringify(await found("sapphire 1111"))).not.toMatch(OLD_NUMBER)
  expect(await packed("sapphire 1111")).not.toMatch(OLD_NUMBER)
  const file = await fixture.admin.query<{ readonly id: string }>("SELECT id FROM entries WHERE deleted = FALSE AND source_type = 'file'")
  for (const { id } of file.rows) {
    for (const view of ["", "/card", "/dossier"]) expect(JSON.stringify(await json("GET", `/v2/entries/${id}${view}`))).not.toMatch(OLD_NUMBER)
  }
}

async function writtenThenFailed(old = OLD, next = NEW): Promise<{ readonly entryId: string; readonly oldVersion: string; readonly newVersion: string; readonly recover: () => Promise<void> }> {
  const first = await files.write("/notes/a.md", old)
  await exhaust()
  const edit = await files.write("/notes/a.md", next)
  // What the summary stage would have written about the older text.
  await fixture.admin.query("UPDATE entries SET summary = 'Account 1111 of sapphire' WHERE id = $1", [first.entry.id])
  const recover = await chunkWritesTimeOut()
  await exhaust()
  expect(await status(edit.version_id)).toMatchObject({ state: "failed" })
  return { entryId: first.entry.id, oldVersion: first.version_id, newVersion: edit.version_id, recover }
}

const latest = async (entryId: string): Promise<unknown> => (await json("GET", `/v2/entries/${entryId}`))["latest_version_id"]

const databaseTime = async (): Promise<string> => (await fixture.admin.query<{ readonly at: string }>(
  "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS at")).rows[0]?.at ?? ""

/** Runs every queued job until none is left, ignoring the retry delays. */
async function exhaust(): Promise<void> {
  for (let round = 0; round < 6; round += 1) {
    await processUntilIdle(fixture.engine)
    await fixture.admin.query("UPDATE jobs SET run_after = now() WHERE status = 'queued'")
  }
}

describe("an edit whose processing fails", () => {
  test("two database timeouts do not bring the older text back", async () => {
    const first = await files.write("/notes/a.md", OLD)
    await exhaust()
    expect(await found("sapphire")).toHaveLength(1)

    const edit = await files.write("/notes/a.md", NEW)
    await chunkWritesTimeOut()
    await exhaust()

    expect(await (await files.get("/notes/a.md")).text()).toBe(NEW)
    expect(await json("GET", `/v2/entries/${first.entry.id}`)).toMatchObject({ latest_version_id: edit.version_id })
    expect(await status(edit.version_id)).toMatchObject({
      state: "failed", retryable: true, searchable: true, error: { code: "indexing_interrupted" },
    })
    expect(JSON.stringify(await found("sapphire 1111"))).not.toMatch(OLD_NUMBER)
    expect(await packed("sapphire 1111")).not.toMatch(OLD_NUMBER)
    expect((await found("emerald")).map((hit) => hit["version_id"])).toEqual([edit.version_id])
  })

  test("while it is tried again the reason is visible and the older text is already gone", async () => {
    await files.write("/notes/a.md", OLD)
    await exhaust()
    const edit = await files.write("/notes/a.md", NEW)
    expect(await status(edit.version_id)).not.toHaveProperty("error")
    await chunkWritesTimeOut()
    await processUntilIdle(fixture.engine)
    expect(await status(edit.version_id)).toMatchObject({ state: "searchable", terminal: false, error: { code: "indexing_interrupted" } })
    await expectOldTextGone()
    const waits = await fixture.admin.query<{ readonly seconds: number }>(
      "SELECT extract(epoch FROM run_after - now())::int AS seconds FROM jobs WHERE version_id = $1 AND status = 'queued'", [edit.version_id])
    expect(waits.rows[0]?.seconds).toBeGreaterThan(20)
  })

  test("it is started again by itself, later each time, and is published once the database answers", async () => {
    const { newVersion, recover } = await writtenThenFailed()
    expect(await sweepAfter(PROCESSING_RETRY_DELAYS_SECONDS[0] - 60)).toBe(0)
    expect(await sweepAfter(90)).toBe(1)
    expect(await sweepAfter(0)).toBe(0)
    await exhaust()
    // One attempt per round, and the second round waits longer than the first.
    expect(await status(newVersion)).toMatchObject({ state: "failed", error: { code: "indexing_interrupted" } })
    expect(await sweepAfter(PROCESSING_RETRY_DELAYS_SECONDS[0] + 60)).toBe(0)
    await recover()
    expect(await sweepAfter(PROCESSING_RETRY_DELAYS_SECONDS[1])).toBe(1)
    await expectOldTextGone()
    await exhaust()
    const done = await status(newVersion)
    expect(done).toMatchObject({ is_current: true, searchable: true })
    expect(done).not.toHaveProperty("error")
    expect((await found("emerald")).map((hit) => hit["version_id"])).toEqual([newVersion])
    await expectOldTextGone()
  })

  test("the change feed reports the failure once, not once per automatic retry", async () => {
    const { entryId, newVersion, recover } = await writtenThenFailed()
    const reported = ["processing_failed indexing_interrupted"]
    expect(await processingEvents(newVersion)).toEqual(reported)
    for (const delay of PROCESSING_RETRY_DELAYS_SECONDS.slice(0, 2)) {
      expect(await sweepAfter(delay + 1)).toBe(1)
      await exhaust()
    }
    // A worker that dies in an automatic round.
    expect(await sweepAfter(PROCESSING_RETRY_DELAYS_SECONDS[2] + 1)).toBe(1)
    await fixture.admin.query(
      `UPDATE jobs SET status = 'running', lease_token = 'dead', worker_id = 'gone', claim_sequence = claim_sequence + 1,
                       heartbeat_at = now() - interval '5 minutes', lease_expires_at = now() - interval '4 minutes'
        WHERE version_id = $1 AND status = 'queued'`, [newVersion])
    await reclaimExpiredJobs(fixture.engine.db)
    // One that is lost before it starts.
    expect(await sweepAfter(PROCESSING_RETRY_DELAYS_SECONDS[3] + 1)).toBe(1)
    const queued = (await fixture.admin.query<{ readonly id: string }>("SELECT id FROM jobs WHERE version_id = $1 AND status = 'queued'", [newVersion])).rows[0]?.id ?? ""
    await fixture.engine.db.transaction((tx) => markJobDead(tx, { id: queued, reason: "stranded_queued", error: "lost" }))
    expect(await status(newVersion)).toMatchObject({ state: "failed" })
    expect(await processingEvents(newVersion)).toEqual(reported)

    // Somebody asks for it and it fails again: that is a new result.
    await json("POST", `/v2/entries/${entryId}/reprocess`)
    await exhaust()
    expect(await processingEvents(newVersion)).toEqual([...reported, ...reported])
    await recover()
    expect(await sweepAfter(PROCESSING_RETRY_DELAYS_SECONDS[0] + 1)).toBe(1)
    await exhaust()
    expect(await processingEvents(newVersion)).toEqual([...reported, ...reported, "searchable", "processed"])
  })

  test("an automatic retry that finds the content at fault reports it", async () => {
    const { newVersion, recover } = await writtenThenFailed()
    await recover()
    await writesFail("chunks", "22021", "invalid byte sequence")
    expect(await sweepAfter(PROCESSING_RETRY_DELAYS_SECONDS[0] + 1)).toBe(1)
    await exhaust()
    expect(await processingEvents(newVersion)).toEqual(["processing_failed indexing_interrupted", "processing_failed job_failed"])
  })

  test("the automatic retries end, and the version stays the latest one", async () => {
    const { entryId, newVersion } = await writtenThenFailed()
    for (const delay of PROCESSING_RETRY_DELAYS_SECONDS) {
      expect(await sweepAfter(delay + 1)).toBe(1)
      await exhaust()
    }
    expect(await sweepAfter(30 * 24 * 3600)).toBe(0)
    expect(await latest(entryId)).toBe(newVersion)
    expect(await status(newVersion)).toMatchObject({ state: "failed", retryable: true })
    await expectOldTextGone()
  })

  test("a reprocess starts it again at once", async () => {
    const { entryId, newVersion, recover } = await writtenThenFailed()
    await recover()
    const receipt = await json("POST", `/v2/entries/${entryId}/reprocess`)
    expect(receipt).toMatchObject({ version_id: newVersion })
    await expectOldTextGone()
    await exhaust()
    expect(await status(newVersion)).toMatchObject({ is_current: true, searchable: true })
  })

  test("a failure before the text was read, and a file too large for the fresh-text buffer", async () => {
    await files.write("/notes/a.md", OLD)
    await exhaust()
    const large = `${NEW}\n\n${"Nothing else here. ".repeat(5_000)}`
    const edit = await files.write("/notes/a.md", large)
    const recover = await writesFail("documents", "53300", "too many connections")
    await exhaust()
    expect(await status(edit.version_id)).toMatchObject({ state: "failed", retryable: true, searchable: false, error: { code: "processing_interrupted" } })
    expect(await (await files.get("/notes/a.md")).text()).toBe(large)
    await expectOldTextGone()
    await recover()
    expect(await sweepAfter(PROCESSING_RETRY_DELAYS_SECONDS[0])).toBe(1)
    await exhaust()
    expect((await found("emerald")).map((hit) => hit["version_id"])).toEqual([edit.version_id])
  })

  test("a failure that is not the service's is not retried, and brings nothing back either", async () => {
    const first = await files.write("/notes/a.md", OLD)
    await exhaust()
    const edit = await files.write("/notes/a.md", NEW)
    // A value the database can never store: the same on every try.
    await writesFail("documents", "22021", "invalid byte sequence")
    await exhaust()
    expect(await status(edit.version_id)).toMatchObject({ state: "failed" })
    expect(await sweepAfter(30 * 24 * 3600)).toBe(0)
    expect(await latest(first.entry.id)).toBe(edit.version_id)
    await expectOldTextGone()
  })

  test("a worker that dies three times", async () => {
    await files.write("/notes/a.md", OLD)
    await exhaust()
    const edit = await files.write("/notes/a.md", NEW)
    for (let round = 0; round < 3; round += 1) {
      await fixture.admin.query(
        `UPDATE jobs SET status = 'running', lease_token = 'dead-' || $2::text, worker_id = 'gone', claim_sequence = claim_sequence + 1,
                         heartbeat_at = now() - interval '5 minutes', lease_expires_at = now() - interval '4 minutes'
          WHERE version_id = $1 AND stage = 'parse'`, [edit.version_id, round])
      await reclaimExpiredJobs(fixture.engine.db)
      expect(await status(edit.version_id)).toMatchObject({ error: { code: "processing_interrupted" } })
      await expectOldTextGone()
    }
    expect(await status(edit.version_id)).toMatchObject({ state: "failed", searchable: true })
    expect(await sweepAfter(PROCESSING_RETRY_DELAYS_SECONDS[0])).toBe(1)
    await exhaust()
    expect(await status(edit.version_id)).toMatchObject({ is_current: true })
  })

  test("a third write that has not failed does not bring back what the second one replaced", async () => {
    const { entryId, recover } = await writtenThenFailed()
    const third = await files.write("/notes/a.md", "The account number is on paper, topaz.")
    await expectOldTextGone()
    expect((await found("topaz")).map((hit) => hit["version_id"])).toEqual([third.version_id])
    // The second write is history now: the watchdog leaves it alone.
    expect(await sweepAfter(30 * 24 * 3600)).toBe(0)
    await recover()
    await exhaust()
    expect(await latest(entryId)).toBe(third.version_id)
    expect(await status(third.version_id)).toMatchObject({ is_current: true })
    await expectOldTextGone()
    expect(await found("emerald")).toHaveLength(0)
  })

  test("moving, deleting and restoring the file keep the new text", async () => {
    const { entryId, newVersion, recover } = await writtenThenFailed()
    await json("POST", "/v2/spaces/col-default-alice/tree/operations", { operations: [{ op: "move", from: "/notes/a.md", to: "/notes/b.md" }] })
    expect(await (await files.get("/notes/b.md")).text()).toBe(NEW)
    await expectOldTextGone()
    await json("DELETE", `/v2/entries/${entryId}`)
    expect(await sweepAfter(30 * 24 * 3600)).toBe(0)
    expect(await found("emerald")).toHaveLength(0)
    await json("POST", `/v2/entries/${entryId}/restore`)
    expect(await (await files.get("/notes/b.md")).text()).toBe(NEW)
    await expectOldTextGone()
    await recover()
    await json("POST", `/v2/entries/${entryId}/reprocess`)
    await exhaust()
    expect((await found("emerald")).map((hit) => hit["entry_id"])).toEqual([entryId])
    expect(await latest(entryId)).toBe(newVersion)
    await expectOldTextGone()
  })

  test("a restore after a cleanup that failed does not bring the older text back", async () => {
    const { entryId, recover } = await writtenThenFailed()
    await json("DELETE", `/v2/entries/${entryId}`)
    await fixture.admin.exec("CREATE TRIGGER test_refuse_delete BEFORE DELETE ON chunks FOR EACH ROW EXECUTE FUNCTION test_refuse()")
    await exhaust()
    // The search data of the older text is still there.
    expect((await fixture.admin.query("SELECT 1 FROM chunks WHERE entry_id = $1", [entryId])).rows).toHaveLength(1)
    await fixture.admin.exec("DROP TRIGGER test_refuse_delete ON chunks")
    await recover()
    await json("POST", `/v2/entries/${entryId}/restore`)
    await expectOldTextGone()
    await exhaust()
    expect((await found("emerald")).map((hit) => hit["entry_id"])).toEqual([entryId])
    await expectOldTextGone()
  })

  test("a third write hides the first text also when the second write's transaction began before the first one's", async () => {
    const { oldVersion, newVersion } = await writtenThenFailed()
    await fixture.admin.query(
      "UPDATE versions SET created_at = (SELECT created_at FROM versions WHERE id = $2) - interval '5 milliseconds' WHERE id = $1", [newVersion, oldVersion])
    await files.write("/notes/a.md", "The account number is on paper, topaz.")
    await expectOldTextGone()
  })

  test("failed jobs of a team being deleted do not use up the retries of the others", async () => {
    const { recover } = await writtenThenFailed()
    await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-bob'")
    const bob = await fixture.seedKey({ principalId: "principal-bob", tenant: "tenant-beta" })
    const theirs = fileClient(app, () => bob.token, "/v2/spaces/col-default-bob/files")
    await theirs.write("/notes/b.md", "The ruby text of another team.")
    await exhaust()
    await recover()
    await fixture.admin.query("UPDATE jobs SET updated_at = now() - (CASE tenant WHEN 'tenant-beta' THEN interval '2 days' ELSE interval '1 day' END) WHERE status = 'failed'")
    await fixture.admin.query(
      "INSERT INTO tenant_lifecycle_state (tenant, state) VALUES ('tenant-beta', 'deleting') ON CONFLICT (tenant) DO UPDATE SET state = 'deleting'")
    expect(await runAcrossAllTenants("test-fixture", () => retryInterruptedProcessing(fixture.engine.db, 1))).toBe(1)
    await exhaust()
    expect(await found("emerald")).toHaveLength(1)
  })

  test("a long replaced text does not take the places of the other files in search", async () => {
    await files.write("/notes/other.md", "Another file names the sapphire once.")
    const long = Array.from({ length: 150 }, (_, index) => `## Part ${String(index)}\n\nThe sapphire account number is 1111. ${"Sapphire account number. ".repeat(40)}`).join("\n\n")
    await writtenThenFailed(long)
    expect((await found("sapphire account number")).map((hit) => hit["path"])).toContain("/notes/other.md")
    await expectOldTextGone()
  })

  test("a search as of a time before the edit still returns the text of that time", async () => {
    await files.write("/notes/a.md", OLD)
    await exhaust()
    const at = await databaseTime()
    await files.write("/notes/a.md", NEW)
    await chunkWritesTimeOut()
    await exhaust()
    expect(JSON.stringify((await json("POST", "/v2/retrieval/search", { query: "sapphire", as_of: at }))["data"])).toMatch(OLD_NUMBER)
    await expectOldTextGone()
  })

  test("the tables of the older text are not listed as current", async () => {
    const url = "/v2/spaces/col-default-alice/knowledge/items?type=table"
    await files.write("/sales/a.csv", "sapphire,units\n1111,2\n", { "content-type": "text/csv" })
    await exhaust()
    expect(JSON.stringify(await json("GET", url))).toContain("sapphire")
    await files.write("/sales/a.csv", "emerald,units\nremoved,2\n", { "content-type": "text/csv" })
    await chunkWritesTimeOut()
    await exhaust()
    const listed = JSON.stringify(await json("GET", url))
    expect(listed).not.toContain("sapphire")
    expect(listed).toContain("emerald")
  })

  test("a cancelled edit stays the text of the file, and is not started again by itself", async () => {
    const first = await files.write("/notes/a.md", OLD)
    await exhaust()
    const edit = await files.write("/notes/a.md", NEW)
    const job = await fixture.admin.query<{ readonly id: string }>("SELECT id FROM jobs WHERE version_id = $1 AND status = 'queued'", [edit.version_id])
    await json("POST", `/v2/jobs/${String(job.rows[0]?.id)}/cancel`)
    await exhaust()
    expect(await latest(first.entry.id)).toBe(edit.version_id)
    expect(await (await files.get("/notes/a.md")).text()).toBe(NEW)
    expect(await status(edit.version_id)).toMatchObject({ state: "failed", error: { code: "cancelled" }, retryable: true })
    expect(await sweepAfter(30 * 24 * 3600)).toBe(0)
    await expectOldTextGone()
    await json("POST", `/v2/entries/${first.entry.id}/reprocess`)
    await exhaust()
    expect(await status(edit.version_id)).toMatchObject({ is_current: true })
  })

  test("a cancelled edit is still the text of its time after a later write", async () => {
    await files.write("/notes/a.md", OLD)
    await exhaust()
    const edit = await files.write("/notes/a.md", NEW)
    const job = await fixture.admin.query<{ readonly id: string }>("SELECT id FROM jobs WHERE version_id = $1 AND status = 'queued'", [edit.version_id])
    await json("POST", `/v2/jobs/${String(job.rows[0]?.id)}/cancel`)
    const at = await databaseTime()
    await files.write("/notes/a.md", "The account number is on paper, topaz.")
    await exhaust()
    expect(await (await files.get("/notes/a.md", `&as_of=${encodeURIComponent(at)}`)).text()).toBe(NEW)
  })

  test("a reprocess alone replaces no text: the file stays searchable while it fails", async () => {
    const first = await files.write("/notes/a.md", OLD)
    await exhaust()
    await chunkWritesTimeOut()
    await json("POST", `/v2/entries/${first.entry.id}/reprocess`)
    await exhaust()
    expect(await found("sapphire")).toHaveLength(1)
  })
})

describe("edits dropped by an earlier release", () => {
  /** The rows as 0.11.8 left them: the edit discarded, the entry on the older version. */
  async function dropped(): Promise<{ readonly entryId: string; readonly oldVersion: string; readonly newVersion: string }> {
    const failed = await writtenThenFailed()
    await failed.recover()
    await fixture.admin.query("UPDATE versions SET status = 'discarded', error = 'canceling statement due to statement timeout' WHERE id = $1", [failed.newVersion])
    await fixture.admin.query("UPDATE entries SET latest_version_id = $2 WHERE id = $1", [failed.entryId, failed.oldVersion])
    await fixture.admin.query("DELETE FROM entry_fresh_text WHERE entry_id = $1", [failed.entryId])
    return failed
  }

  test("are found, pointed at again and processed, once", async () => {
    const { entryId, oldVersion, newVersion } = await dropped()
    expect(await (await files.get("/notes/a.md")).text()).toBe(OLD)
    const list = await findDroppedEdits(fixture.engine.db, { limit: 10 })
    expect(list).toMatchObject([{ entryId, versionId: newVersion, servedVersionId: oldVersion, reason: null }])
    expect(JSON.stringify(list)).not.toContain("canceling")
    const [edit] = list
    if (edit === undefined) throw new Error("no dropped edit")
    expect(await repairDroppedEdit(fixture.engine.db, edit)).toBe(true)
    expect(await (await files.get("/notes/a.md")).text()).toBe(NEW)
    await expectOldTextGone()
    expect(await repairDroppedEdit(fixture.engine.db, edit)).toBe(false)
    expect(await findDroppedEdits(fixture.engine.db, { limit: 10 })).toEqual([])
    await exhaust()
    expect((await found("emerald")).map((hit) => hit["version_id"])).toEqual([newVersion])
    await expectOldTextGone()
  })

  test("an open proposal does not hide one", async () => {
    const { entryId, newVersion } = await dropped()
    await fixture.admin.query("INSERT INTO versions (id, entry_id, status, index_state) VALUES ('ver_held', $1, 'accepted', 'held')", [entryId])
    expect(await findDroppedEdits(fixture.engine.db, { limit: 10 })).toMatchObject([{ versionId: newVersion }])
  })

  test("a reprocess since does not hide one; a write since, a delete and another tenant do", async () => {
    const { entryId } = await dropped()
    await json("POST", `/v2/entries/${entryId}/reprocess`)
    await exhaust()
    const [edit] = await findDroppedEdits(fixture.engine.db, { limit: 10 })
    expect(edit).toMatchObject({ entryId })
    expect(await findDroppedEdits(fixture.engine.db, { limit: 10, tenant: "someone-else" })).toEqual([])
    await files.write("/notes/a.md", "The account number is on paper, topaz.")
    expect(await findDroppedEdits(fixture.engine.db, { limit: 10 })).toEqual([])
    // Read before the write, applied after it: the write wins.
    if (edit === undefined) throw new Error("no dropped edit")
    expect(await repairDroppedEdit(fixture.engine.db, edit)).toBe(false)
    expect(await (await files.get("/notes/a.md")).text()).toContain("topaz")
  })

  /** Sets a version's time to `seconds` before another's: a race of two writes, or a database clock that was set back. */
  const beganBefore = (versionId: string, other: string, seconds = 0.004): Promise<unknown> => fixture.admin.query(
    "UPDATE versions SET created_at = (SELECT created_at FROM versions WHERE id = $2) - make_interval(secs => $3) WHERE id = $1", [versionId, other, seconds])

  const TOPAZ = "The account number is on paper, topaz."

  /** Neither the list nor `--apply` touches the file. */
  async function expectLeftAlone(edit: { readonly entryId: string; readonly newVersion: string }): Promise<void> {
    const row = async (): Promise<unknown> => (await fixture.admin.query(
      "SELECT e.latest_version_id, e.updated_at, v.status FROM entries e JOIN versions v ON v.id = $2 WHERE e.id = $1", [edit.entryId, edit.newVersion])).rows
    const before = await row()
    expect(await findDroppedEdits(fixture.engine.db, { limit: 10 })).toEqual([])
    expect(await repairDroppedEdit(fixture.engine.db, { tenant: "tenant-acme", entryId: edit.entryId, versionId: edit.newVersion })).toBe(false)
    expect(await row()).toEqual(before)
  }

  async function expectRepaired(edit: { readonly entryId: string; readonly newVersion: string }, text: string): Promise<void> {
    const list = await findDroppedEdits(fixture.engine.db, { limit: 10 })
    expect(list).toMatchObject([{ entryId: edit.entryId, versionId: edit.newVersion }])
    expect(await repairDroppedEdit(fixture.engine.db, { tenant: "tenant-acme", entryId: edit.entryId, versionId: edit.newVersion })).toBe(true)
    expect(await (await files.get("/notes/a.md")).text()).toBe(text)
    expect(await findDroppedEdits(fixture.engine.db, { limit: 10 })).toEqual([])
  }

  /** Drops the latest version as 0.11.8 did: the entry returns to `servedVersion`. */
  async function drop(entryId: string, versionId: string, servedVersion: string): Promise<void> {
    await fixture.admin.query("UPDATE versions SET status = 'discarded', error = 'canceling statement due to statement timeout' WHERE id = $1", [versionId])
    await fixture.admin.query("UPDATE jobs SET status = 'failed' WHERE version_id = $1 AND status = 'queued'", [versionId])
    await fixture.admin.query("UPDATE entries SET latest_version_id = $2 WHERE id = $1", [entryId, servedVersion])
    await fixture.admin.query("DELETE FROM entry_fresh_text WHERE entry_id = $1", [entryId])
  }

  test("a write stored over one that began earlier than it wins", async () => {
    await files.write("/notes/a.md", OLD)
    const edit = await files.write("/notes/a.md", NEW)
    const later = await files.write("/notes/a.md", TOPAZ)
    await exhaust()
    await fixture.admin.query("UPDATE versions SET status = 'discarded', error = 'canceling statement due to statement timeout' WHERE id = $1", [edit.version_id])
    await beganBefore(later.version_id, edit.version_id)
    await expectLeftAlone({ entryId: later.entry.id, newVersion: edit.version_id })
    expect(await (await files.get("/notes/a.md")).text()).toBe(TOPAZ)
  })

  test("a write that began before the edit and was stored after it was dropped wins", async () => {
    const edit = await dropped()
    const later = await files.write("/notes/a.md", TOPAZ)
    await beganBefore(later.version_id, edit.newVersion)
    await expectLeftAlone(edit)
    await exhaust()
    await expectLeftAlone(edit)
    expect(await (await files.get("/notes/a.md")).text()).toBe(TOPAZ)
  })

  test.each([
    ["a write", async () => { await files.write("/notes/a.md", TOPAZ) }],
    ["a revert", async (edit: { readonly entryId: string }, first: string) => {
      await json("POST", `/v2/entries/${edit.entryId}/revert`, { version_id: first })
    }],
    ["a write after a reprocess", async (edit: { readonly entryId: string }) => {
      await json("POST", `/v2/entries/${edit.entryId}/reprocess`)
      await exhaust()
      expect(await findDroppedEdits(fixture.engine.db, { limit: 10 })).toHaveLength(1)
      await files.write("/notes/a.md", TOPAZ)
    }],
  ])("%s wins also when the clock was set back before it", async (_, change) => {
    const first = await files.write("/notes/a.md", "The account number is not known yet.")
    const edit = await dropped()
    await change(edit, first.version_id)
    const later = String(await latest(edit.entryId))
    expect(later).not.toBe(edit.oldVersion)
    await beganBefore(later, edit.newVersion, 3600)
    await expectLeftAlone(edit)
    await exhaust()
    await expectLeftAlone(edit)
    expect(await latest(edit.entryId)).toBe(later)
  })

  test("one that began before the version it was stored over is found and repaired", async () => {
    const edit = await dropped()
    await beganBefore(edit.newVersion, edit.oldVersion)
    await expectRepaired(edit, NEW)
  })

  test("one is found also when an older version than the one it was stored over has a later time", async () => {
    const first = await files.write("/notes/a.md", "The account number is not known yet.")
    const edit = await dropped()
    await fixture.admin.query("UPDATE versions SET created_at = (SELECT created_at FROM versions WHERE id = $2) + interval '1 hour' WHERE id = $1", [first.version_id, edit.newVersion])
    await expectRepaired(edit, NEW)
  })

  test("of two dropped edits, the one written over the other is taken, whatever their times", async () => {
    const first = await files.write("/notes/a.md", OLD)
    await exhaust()
    const one = await files.write("/notes/a.md", NEW)
    const two = await files.write("/notes/a.md", TOPAZ)
    await drop(first.entry.id, one.version_id, two.version_id)
    await drop(first.entry.id, two.version_id, first.version_id)
    await beganBefore(two.version_id, one.version_id)
    await expectRepaired({ entryId: first.entry.id, newVersion: two.version_id }, TOPAZ)
  })

  test("of two dropped one after the other the later is taken, and a write after both wins", async () => {
    const one = await dropped()
    const two = await files.write("/notes/a.md", TOPAZ)
    await drop(one.entryId, two.version_id, one.oldVersion)
    expect(await findDroppedEdits(fixture.engine.db, { limit: 10 })).toMatchObject([{ versionId: two.version_id }])
    expect(await repairDroppedEdit(fixture.engine.db, { tenant: "tenant-acme", entryId: one.entryId, versionId: one.newVersion })).toBe(false)
    const later = await files.write("/notes/a.md", "The account number is in the safe, opal.")
    await beganBefore(later.version_id, one.newVersion, 3600)
    await expectLeftAlone(one)
    await expectLeftAlone({ entryId: one.entryId, newVersion: two.version_id })
  })

  test("a later write that is no longer the latest still counts: cancelled, or left behind by a reprocess", async () => {
    const edit = await dropped()
    const later = await files.write("/notes/a.md", TOPAZ)
    await beganBefore(later.version_id, edit.newVersion)
    // 0.11.x: a cancelled write went back to the older version too.
    await drop(edit.entryId, later.version_id, edit.oldVersion)
    await fixture.admin.query("UPDATE versions SET status = 'failed', error = 'cancelled: processing was cancelled' WHERE id = $1", [later.version_id])
    await expectLeftAlone(edit)
    // 0.11.x: a reprocess while a write was processed took the published version and became the latest.
    await fixture.admin.query("UPDATE versions SET status = 'published', error = NULL WHERE id = $1", [later.version_id])
    await json("POST", `/v2/entries/${edit.entryId}/reprocess`)
    await exhaust()
    expect(await latest(edit.entryId)).not.toBe(edit.oldVersion)
    await expectLeftAlone(edit)
  })

  test("when the newest dropped edit is left alone, an older one is not taken in its place", async () => {
    const first = await files.write("/notes/a.md", OLD)
    await exhaust()
    // The first edit was written over one that was cancelled later; the second one over the text both gave way to.
    const cancelled = await files.write("/notes/a.md", "The account number is in the safe, opal.")
    const one = await files.write("/notes/a.md", NEW)
    await drop(first.entry.id, one.version_id, first.version_id)
    await fixture.admin.query("UPDATE versions SET status = 'failed', error = 'cancelled: processing was cancelled' WHERE id = $1", [cancelled.version_id])
    expect(await findDroppedEdits(fixture.engine.db, { limit: 10 })).toMatchObject([{ versionId: one.version_id }])
    const two = await files.write("/notes/a.md", TOPAZ)
    await drop(first.entry.id, two.version_id, first.version_id)
    await expectLeftAlone({ entryId: first.entry.id, newVersion: one.version_id })
    await expectLeftAlone({ entryId: first.entry.id, newVersion: two.version_id })
  })

  test("a version without a parent is a reprocess only when a request made it", async () => {
    const edit = await dropped()
    // A request that was answered with a version that existed already names it as its target too.
    const later = await files.write("/notes/a.md", TOPAZ)
    await fixture.admin.query(
      `INSERT INTO reprocess_requests (id, tenant, entry_id, source_version_id, target_version_id, idempotency_key, request_hash,
         cache_key, source_hash, fingerprint_components, affected_stages, cache_hit)
       VALUES ('rpr_hit', 'tenant-acme', $1, $2, $3, 'hit', repeat('0', 64), repeat('0', 64), repeat('0', 64), '{}', '[]', TRUE)`,
      [edit.entryId, edit.oldVersion, later.version_id])
    await expectLeftAlone(edit)
    await fixture.admin.query("INSERT INTO versions (id, entry_id, status, created_at) VALUES ('ver_unknown', $1, 'published', now() - interval '1 day')", [edit.entryId])
    await fixture.admin.query("UPDATE entries SET latest_version_id = 'ver_unknown' WHERE id = $1", [edit.entryId])
    await expectLeftAlone(edit)
  })

  test("a memory that was corrected since is left alone", async () => {
    const edit = await dropped()
    const correction = await files.write("/notes/b.md", TOPAZ)
    await fixture.admin.query("UPDATE entries SET superseded_by = $2, memory_kind = 'decision', memory_scope = 'project' WHERE id = $1", [edit.entryId, correction.entry.id])
    await expectLeftAlone(edit)
  })
})
