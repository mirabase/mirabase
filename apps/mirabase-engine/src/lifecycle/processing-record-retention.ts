import { TENANT_TEARDOWN_GUC, runAcrossAllTenants, runInTenantScope, type Queryable, type Transaction } from "@mirabase/database"

import { guardTenantLifecycleWrite, isTenantLifecycleWriteRejected } from "../db/tenant-lifecycle-fence.js"
import type { Engine } from "../engine.js"
import { log } from "../observability/logger.js"
import { readSweepCursor, writeSweepCursor, type SweepCursor } from "./sweep-cursor.js"

/**
 * Retention of processing records: what processing a file version leaves in `artifacts`, `artifact_derivations`,
 * `processing_runs` and `jobs`. Every edit of a file writes a full set, so without it the tables grow with each edit.
 *
 * `MIRABASE_PROCESSING_RETENTION_DAYS` sets the window: an integer from 7 to 3650, 30 when not set; `0` or `off` keeps
 * everything. A wrong value stops the worker at startup.
 *
 * Only versions that have been replaced are touched, and only on a settled entry: not in the trash, and its current
 * version is also its latest. A version is left alone while something still uses it (`VERSION_IN_USE_SQL`): work in
 * flight or a failed main step, chunk rows, the search projection, a branch or checkpoint, an open proposal, a Space
 * snapshot, a reprocess request or the processing cache. The version itself, its text and its original are not touched.
 *
 * Deleted once older than the window, which starts when the version was replaced (the next version was published), not
 * when it was written: a file left alone for a year keeps its last records for the whole window after an edit.
 *
 * - `artifacts`: chunk, embedding and publication records. Their chunk and embedding rows went when the version was
 *   replaced (`pruneSupersededVersionSearchData`).
 * - `artifact_derivations`: the edges that lead to those artifacts.
 * - `processing_runs`: `index` and `publish` runs that nothing points at any more.
 * - `jobs`: done or cancelled ones, when a newer done job of the same entry and stage finished longer ago than the
 *   window. Their `job_runs` go with them, also inside the longer window of `history-retention.ts`: a run cannot outlive
 *   its job.
 *
 * Kept whatever the age:
 *
 * - capture and document artifacts, their runs and the edge between them: reprocessing an old version, checking an
 *   original, a purge and the lineage backfill read them. A swept version keeps this short lineage.
 * - snapshots and their runs (object keys are derived from the run id), and records of generated files, memories,
 *   traces and citations. If one of those was derived from a chunk of the version, the whole version is kept.
 * - failed, dead, `not_configured`, queued and running jobs, `cleanup` and `purge` jobs, and jobs an upload, a memory
 *   candidate or a reprocess request names.
 * - jobs with `moved_from_version_id`: moved to another version, or ended without doing their work (relate above the
 *   vector-scan limit, one job per edit). The status of the version reads `skipped` from the row and nowhere else;
 *   without it the version would read as `succeeded`.
 *
 * How it deletes: the immutability triggers let rows go only for a tenant named in the teardown setting, which tenant
 * deletion uses. Each batch is a short transaction of one tenant that sets it for itself. The setting also switches off
 * the lifecycle fence for that tenant, so the batch first takes the fence itself: a tenant in deletion is skipped, and
 * a deletion that starts meanwhile waits for the batch. Entries are locked `FOR KEY SHARE`, skipping locked ones, which
 * holds off trash and publish for one batch and nothing else.
 *
 * Finding old rows: entries are walked by id, a page at a time. A run is capped and the next one continues where it
 * stopped, also after a restart (`sweep-cursor.ts`).
 */
export const PROCESSING_RETENTION_ENV = "MIRABASE_PROCESSING_RETENTION_DAYS"
export const DEFAULT_PROCESSING_RETENTION_DAYS = 30
const MIN_DAYS = 7
const MAX_DAYS = 3650

const ENTRY_PAGE = 1_000
const MAX_PAGES = 200
/** Rows of one table that one transaction deletes at most. */
const RETENTION_BATCH = 1_000
const RETENTION_MAX_BATCHES = 500
/** Versions or jobs that one transaction considers. */
const GROUP = 100

/** The window in days, or undefined when processing records are kept for good. */
export function processingRetentionDays(env: Readonly<Record<string, string | undefined>>): number | undefined {
  const raw = env[PROCESSING_RETENTION_ENV]?.trim()
  if (raw === undefined || raw === "") return DEFAULT_PROCESSING_RETENTION_DAYS
  if (raw === "0" || raw === "off") return undefined
  const days = /^\d{1,4}$/u.test(raw) ? Number(raw) : Number.NaN
  if (!(days >= MIN_DAYS && days <= MAX_DAYS)) {
    throw new Error(`${PROCESSING_RETENTION_ENV} must be 0, off or an integer between ${String(MIN_DAYS)} and ${String(MAX_DAYS)}`)
  }
  return days
}

interface SweepInput {
  readonly signal?: AbortSignal
  readonly retentionDays?: number
  readonly batchSize?: number
  readonly pageSize?: number
}

type SweepEngine = Pick<Engine, "db" | "env">

const SWEPT_KINDS = "('chunk', 'embedding', 'publication')"
const SWEPT_OPERATIONS = "('index', 'publish')"

/** `e` is a settled entry of an active tenant. */
const SETTLED_ENTRY_SQL = `e.deleted = FALSE AND e.current_version_id IS NOT NULL AND e.current_version_id = e.latest_version_id
  AND NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = e.tenant AND state.state <> 'active')`

/** Whether something outside the jobs of the version `version` (an SQL expression) of entry `e` still names it. */
const namedElsewhereSql = (version: string): string => `(
  EXISTS (SELECT 1 FROM search_projection_outbox AS o WHERE o.entry_id = e.id AND ${version} IN (o.source_version_id, o.work_id))
  OR EXISTS (SELECT 1 FROM branch_nodes AS n WHERE n.tenant = e.tenant AND n.base_entry_id = e.id AND n.base_version_id = ${version})
  OR EXISTS (SELECT 1 FROM branch_checkpoint_nodes AS n WHERE n.tenant = e.tenant AND n.base_entry_id = e.id AND n.base_version_id = ${version})
  OR EXISTS (SELECT 1 FROM change_proposals AS p WHERE p.tenant = e.tenant AND p.entry_id = e.id AND p.status = 'open'
    AND ${version} IN (p.base_version_id, p.proposed_version_id))
  OR EXISTS (SELECT 1 FROM space_snapshot_files AS f WHERE f.tenant = e.tenant AND f.entry_id = e.id AND f.version_id = ${version})
  OR EXISTS (SELECT 1 FROM reprocess_requests AS r WHERE r.tenant = e.tenant AND r.entry_id = e.id
    AND ${version} IN (r.source_version_id, r.target_version_id))
)`

const VERSION_IN_USE_SQL = `(
  ${namedElsewhereSql("v.id")}
  OR EXISTS (SELECT 1 FROM jobs AS j WHERE j.entry_id = e.id AND j.version_id = v.id
    AND (j.status IN ('queued', 'running') OR (j.stage IN ('parse', 'index', 'publish') AND j.status NOT IN ('done', 'cancelled'))))
  OR EXISTS (SELECT 1 FROM chunks AS c WHERE c.version_id = v.id)
  OR EXISTS (SELECT 1 FROM search_projection_points AS p WHERE p.tenant = e.tenant AND p.entry_id = e.id AND p.source_version_id = v.id)
  OR EXISTS (SELECT 1 FROM processing_cache AS cache JOIN artifacts AS a ON a.id = cache.artifact_id
    WHERE cache.tenant = e.tenant AND cache.entry_id = e.id AND a.version_id = v.id)
  OR EXISTS (SELECT 1 FROM artifacts AS a
    JOIN artifact_derivations AS d ON d.input_artifact_id = a.id
    JOIN artifacts AS output ON output.id = d.output_artifact_id
    WHERE a.tenant = e.tenant AND a.version_id = v.id AND a.kind IN ${SWEPT_KINDS}
      AND (output.version_id <> v.id OR output.kind NOT IN ${SWEPT_KINDS}))
)`

/** `a` is an artifact row of a replaced version that may go by itself; $1 is the window in days. */
const EXPIRED_ARTIFACT_SQL = `a.kind IN ${SWEPT_KINDS} AND a.created_at < now() - make_interval(days => $1)`

const EXPIRED_RUN_SQL = `run.operation IN ${SWEPT_OPERATIONS} AND run.status <> 'running' AND run.finished_at < now() - make_interval(days => $1)`

/**
 * `replaced.at`: the last publication of entry `e` older than $1 days. What was published before it had been replaced by
 * then. A file that was emptied has a current version without a publication; its last change counts instead.
 *
 * One rare case is early: a version that was published although a newer one was already written never became current,
 * yet counts. The version before it then loses its records up to one window too soon; nothing reads them.
 */
const REPLACED_SQL = `CROSS JOIN LATERAL (SELECT max(p.at) AS at
     FROM (SELECT CASE WHEN every.id = e.current_version_id AND every.status = 'no_recallable_content' THEN every.updated_at
         ELSE every.published_at END AS at FROM versions AS every WHERE every.entry_id = e.id) AS p
    WHERE p.at < now() - make_interval(days => $1)) AS replaced`

/** Whether the version `v` had been replaced by `replaced.at`; NULL when nothing had been. */
const REPLACED_BY_THEN_SQL = "COALESCE(v.published_at, v.created_at) < replaced.at"

/** Versions of the entries `scope` selects (`e`) that were replaced more than $1 days ago and still have records. */
const dueVersionsSql = (scope: string): string => `
  SELECT e.tenant, e.id AS entry_id, v.id
    FROM entries AS e
   ${REPLACED_SQL}
    JOIN versions AS v ON v.entry_id = e.id
   WHERE ${scope} AND ${SETTLED_ENTRY_SQL}
     AND v.id <> e.current_version_id AND ${REPLACED_BY_THEN_SQL}
     AND (EXISTS (SELECT 1 FROM artifacts AS a WHERE a.tenant = e.tenant AND a.version_id = v.id AND ${EXPIRED_ARTIFACT_SQL})
       OR EXISTS (SELECT 1 FROM processing_runs AS run WHERE run.tenant = e.tenant AND run.version_id = v.id AND ${EXPIRED_RUN_SQL}))
     AND NOT ${VERSION_IN_USE_SQL}`

/**
 * Finished jobs of the entries `scope` selects (`e`) that a newer job of the same stage replaced more than $1 days ago.
 * That job is newer by creation and by last change: readers of "the last job" order by one or the other. The version of the job
 * must have been replaced as long ago, too: a newer version can be parsed long before it is published. A projection job
 * carries the id of its projection work in `version_id`; the work the outbox holds counts as named.
 */
const dueJobsSql = (scope: string): string => `
  SELECT e.tenant, e.id AS entry_id, job.id
    FROM entries AS e
   ${REPLACED_SQL}
    JOIN jobs AS job ON job.entry_id = e.id AND job.tenant = e.tenant
   WHERE ${scope} AND ${SETTLED_ENTRY_SQL}
     AND job.status IN ('done', 'cancelled')
     AND job.stage NOT IN ('cleanup', 'purge') AND job.moved_from_version_id IS NULL
     AND job.version_id <> e.current_version_id
     AND NOT EXISTS (SELECT 1 FROM versions AS v WHERE v.id = job.version_id AND v.entry_id = e.id
       AND (${REPLACED_BY_THEN_SQL}) IS NOT TRUE)
     AND EXISTS (SELECT 1 FROM jobs AS newer WHERE newer.entry_id = job.entry_id AND newer.stage = job.stage
       AND newer.status = 'done' AND newer.created_at > job.created_at AND newer.updated_at >= job.updated_at
       AND newer.updated_at < now() - make_interval(days => $1))
     AND NOT ${namedElsewhereSql("job.version_id")}
     AND NOT EXISTS (SELECT 1 FROM job_runs AS run WHERE run.job_id = job.id AND run.finished_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM reprocess_jobs AS link WHERE link.job_id = job.id)
     AND NOT EXISTS (SELECT 1 FROM upload_ledger AS upload WHERE upload.job_id = job.id)
     AND NOT EXISTS (SELECT 1 FROM memory_candidates AS candidate WHERE candidate.confirmed_job_id = job.id)`

interface DueRow {
  readonly tenant: string
  readonly entry_id: string
  readonly id: string
}

interface BatchResult {
  readonly deleted: number
  /** The batch reached its row limit, so the same group has more. */
  readonly more: boolean
}

interface SweepKind {
  readonly failedEvent: string
  /** Where the last run stopped: the last entry of the last full page. */
  readonly cursor: SweepCursor
  readonly dueSql: (scope: string) => string
  readonly removeBatch: (tx: Transaction, input: { readonly tenant: string; readonly ids: readonly string[]; readonly days: number; readonly limit: number }) => Promise<BatchResult>
}

const count = async (tx: Queryable, sql: string, params: readonly unknown[]): Promise<number> =>
  (await tx.query<{ readonly id: string }>(sql, [...params])).rows.length

/**
 * Derivations first, then the artifacts nothing points at, then the runs nothing points at. A step that reaches the
 * limit ends the batch: what is left still counts as due, so the next batch goes on from there.
 */
async function removeVersionRecords(
  tx: Transaction,
  { tenant, ids, days, limit }: Parameters<SweepKind["removeBatch"]>[1],
): Promise<BatchResult> {
  const params = [days, tenant, ids, limit]
  const derivations = await count(tx, `
    WITH doomed AS (
      SELECT d.id FROM artifacts AS a JOIN artifact_derivations AS d ON d.output_artifact_id = a.id
       WHERE a.tenant = $2 AND a.version_id = ANY($3::text[]) AND ${EXPIRED_ARTIFACT_SQL}
       LIMIT $4 FOR UPDATE OF d SKIP LOCKED
    )
    DELETE FROM artifact_derivations AS d USING doomed WHERE d.id = doomed.id RETURNING d.id`, params)
  if (derivations >= limit) return { deleted: derivations, more: true }
  const artifacts = await count(tx, `
    WITH doomed AS (
      SELECT a.id FROM artifacts AS a
       WHERE a.tenant = $2 AND a.version_id = ANY($3::text[]) AND ${EXPIRED_ARTIFACT_SQL}
         AND NOT EXISTS (SELECT 1 FROM artifact_derivations AS d WHERE d.input_artifact_id = a.id)
         AND NOT EXISTS (SELECT 1 FROM artifact_derivations AS d WHERE d.output_artifact_id = a.id)
         AND NOT EXISTS (SELECT 1 FROM artifact_invalidations AS i WHERE i.artifact_id = a.id)
         AND NOT EXISTS (SELECT 1 FROM processing_dependencies AS p WHERE p.artifact_id = a.id)
         AND NOT EXISTS (SELECT 1 FROM processing_cache AS cache WHERE cache.artifact_id = a.id)
       LIMIT $4 FOR UPDATE OF a SKIP LOCKED
    )
    DELETE FROM artifacts AS a USING doomed WHERE a.id = doomed.id RETURNING a.id`, params)
  if (artifacts >= limit) return { deleted: derivations + artifacts, more: true }
  const runs = await count(tx, `
    WITH doomed AS (
      SELECT run.id FROM processing_runs AS run
       WHERE run.tenant = $2 AND run.version_id = ANY($3::text[]) AND ${EXPIRED_RUN_SQL}
         AND NOT EXISTS (SELECT 1 FROM artifacts AS a WHERE a.created_by_run_id = run.id)
         AND NOT EXISTS (SELECT 1 FROM artifact_derivations AS d WHERE d.run_id = run.id)
         AND NOT EXISTS (SELECT 1 FROM artifact_invalidations AS i WHERE i.invalidated_by_run_id = run.id)
         AND NOT EXISTS (SELECT 1 FROM processing_dependencies AS p WHERE p.consumer_run_id = run.id)
         AND NOT EXISTS (SELECT 1 FROM processing_cache AS cache WHERE cache.run_id = run.id)
       LIMIT $4 FOR UPDATE OF run SKIP LOCKED
    )
    DELETE FROM processing_runs AS run USING doomed WHERE run.id = doomed.id RETURNING run.id`, params)
  return { deleted: derivations + artifacts + runs, more: runs >= limit }
}

/** The runs of the jobs, then the jobs: the job must still exist while its runs go (their tenant is read from it). */
async function removeJobs(tx: Transaction, { tenant, ids, limit }: Parameters<SweepKind["removeBatch"]>[1]): Promise<BatchResult> {
  const runs = await count(tx, `
    WITH doomed AS (SELECT run.id FROM job_runs AS run WHERE run.job_id = ANY($1::text[]) LIMIT $2 FOR UPDATE SKIP LOCKED)
    DELETE FROM job_runs AS run USING doomed WHERE run.id = doomed.id RETURNING run.id`, [ids, limit])
  if (runs >= limit) return { deleted: 0, more: true }
  const deleted = await count(tx, `
    WITH doomed AS (
      SELECT job.id FROM jobs AS job
       WHERE job.tenant = $1 AND job.id = ANY($2::text[]) AND NOT EXISTS (SELECT 1 FROM job_runs AS run WHERE run.job_id = job.id)
         FOR UPDATE OF job SKIP LOCKED
    )
    DELETE FROM jobs AS job USING doomed WHERE job.id = doomed.id RETURNING job.id`, [tenant, ids])
  return { deleted, more: false }
}

const RECORDS: SweepKind = {
  failedEvent: "processing_records.batch_failed", cursor: "retention:processing_records", dueSql: dueVersionsSql, removeBatch: removeVersionRecords,
}
const JOBS: SweepKind = {
  failedEvent: "jobs.retention_batch_failed", cursor: "retention:jobs", dueSql: dueJobsSql, removeBatch: removeJobs,
}

/** One transaction of one tenant. Everything the page scan saw is checked again under the locks. */
async function sweepGroup(
  engine: SweepEngine,
  kind: SweepKind,
  input: { readonly tenant: string; readonly rows: readonly DueRow[]; readonly days: number; readonly limit: number },
): Promise<BatchResult> {
  const { tenant, rows, days, limit } = input
  return runInTenantScope(tenant, () => engine.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, tenant)
    const entries = (await tx.query<{ readonly id: string }>(
      "SELECT id FROM entries WHERE tenant = $1 AND id = ANY($2::text[]) ORDER BY id FOR KEY SHARE SKIP LOCKED",
      [tenant, [...new Set(rows.map((row) => row.entry_id))]],
    )).rows.map((row) => row.id)
    if (entries.length === 0) return { deleted: 0, more: false }
    const wanted = new Set(rows.map((row) => row.id))
    const ids = (await tx.query<DueRow>(kind.dueSql("e.tenant = $2 AND e.id = ANY($3::text[])"), [days, tenant, entries])).rows
      .map((row) => row.id).filter((id) => wanted.has(id))
    if (ids.length === 0) return { deleted: 0, more: false }
    await tx.query("SELECT set_config($1, $2, TRUE)", [TENANT_TEARDOWN_GUC, tenant])
    return kind.removeBatch(tx, { tenant, ids, days, limit })
  }))
}

function groups(rows: readonly DueRow[]): readonly { readonly tenant: string; readonly rows: readonly DueRow[] }[] {
  const byTenant = new Map<string, DueRow[]>()
  for (const row of rows) {
    const known = byTenant.get(row.tenant)
    if (known === undefined) byTenant.set(row.tenant, [row])
    else known.push(row)
  }
  return [...byTenant].flatMap(([tenant, all]) =>
    Array.from({ length: Math.ceil(all.length / GROUP) }, (_, index) => ({ tenant, rows: all.slice(index * GROUP, (index + 1) * GROUP) })))
}

/** A group that fails is logged and left for the next pass; the others go on. Returns the rows deleted. */
async function sweep(engine: SweepEngine, kind: SweepKind, input: SweepInput): Promise<number> {
  const days = input.retentionDays ?? processingRetentionDays(engine.env)
  if (days === undefined) return 0
  const pageSize = input.pageSize ?? ENTRY_PAGE
  const limit = input.batchSize ?? RETENTION_BATCH
  const { db } = engine
  const aborted = (): boolean => input.signal?.aborted === true
  let batches = 0
  let deleted = 0
  if (aborted()) return deleted
  let cursor = await readSweepCursor(db, kind.cursor)
  for (let page = 0; page < MAX_PAGES; page += 1) {
    if (aborted()) return deleted
    const from = cursor ?? ""
    const { ids, due } = await runAcrossAllTenants("retention-sweep", async () => {
      const ids = (await db.query<{ readonly id: string }>("SELECT id FROM entries WHERE id > $1 ORDER BY id LIMIT $2", [from, pageSize])).rows
      const last = ids.at(-1)
      return { ids, due: last === undefined ? [] : (await db.query<DueRow>(kind.dueSql("e.id > $2 AND e.id <= $3"), [days, from, last.id])).rows }
    })
    for (const group of groups(due)) {
      try {
        for (let more = true; more;) {
          // The cursor stays on this page: the next run takes it up again.
          if (aborted() || batches >= RETENTION_MAX_BATCHES) return deleted
          batches += 1
          const result = await sweepGroup(engine, kind, { ...group, days, limit })
          deleted += result.deleted
          more = result.more
        }
      } catch (error) {
        // The tenant started its deletion after the scan; its rows go with it.
        if (!isTenantLifecycleWriteRejected(error)) log.error(kind.failedEvent, { tenant: group.tenant }, error)
      }
    }
    const last = ids.at(-1)
    if (last === undefined || ids.length < pageSize) {
      if (cursor !== undefined) await writeSweepCursor(db, kind.cursor, undefined)
      return deleted
    }
    cursor = last.id
    await writeSweepCursor(db, kind.cursor, cursor)
  }
  return deleted
}

/** Deletes index and publication records of replaced versions, across tenants. Returns the number of rows deleted. */
export async function sweepExpiredProcessingRecords(engine: SweepEngine, input: SweepInput = {}): Promise<number> {
  return sweep(engine, RECORDS, input)
}

/** Deletes finished jobs of replaced versions with their runs, across tenants. Returns the number of jobs deleted. */
export async function sweepExpiredJobs(engine: SweepEngine, input: SweepInput = {}): Promise<number> {
  return sweep(engine, JOBS, input)
}
