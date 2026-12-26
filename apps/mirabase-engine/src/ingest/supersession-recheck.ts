import { runAcrossAllTenants, runInTenantScope } from "@mirabase/database"

import { withEngineTenant, type Engine } from "../engine.js"
import { earlierVersionsOf } from "../entries/revision-evidence.js"
import { log } from "../observability/logger.js"
import { scheduleProjectionRestore } from "../search-projection/refresh.js"

const PAGE_SIZE = 200
const MAX_FAILURES = 10
/** Holds when the last complete pass began, so that a later pass reads only marks set since then. */
const CHECKED_KEY = "supersession-recheck:v1"

type MarkedRow = {
  readonly tenant: string
  readonly entry_id: string
  readonly version_id: string
  readonly newer_id: string
  readonly newer_version_id: string
}

/**
 * Runs in the background when a worker starts. Releases (0.11.8 and earlier) marked an entry as superseded from vector
 * similarity alone, which hid the older of two files made from one template. This checks the stored marks with the rule
 * `runRelate` uses now and makes the entries without evidence retrievable again.
 *
 * Left alone: marks between entries with one declared identity, and every memory. A memory is superseded by a user's
 * correction, and releasing it would bring the corrected statement back. Deleted entries are not read, nor is a tenant
 * being deleted: its rows refuse every write, and those failures would end each pass before the tenants behind it.
 *
 * The first pass reads all marks. Workers of the previous release may still set marks during a rolling upgrade; the
 * next start covers them, because it begins at the time of the last complete pass (with a margin for transactions
 * that were open then). Several workers may run it at once: each release rechecks its row.
 */
export async function recheckSupersessions(engine: Engine): Promise<{ readonly checked: number; readonly released: number }> {
  const started = (await engine.db.query<{ readonly at: string }>("SELECT (now() - interval '1 hour')::text AS at")).rows[0]?.at ?? "-infinity"
  const since = (await engine.db.query<{ readonly value: string }>("SELECT value FROM meta WHERE key = $1", [CHECKED_KEY])).rows[0]?.value ?? "-infinity"
  let checked = 0
  let released = 0
  let failures = 0
  let cursor = ""
  for (;;) {
    const page = await runAcrossAllTenants("due-work-scan", () => engine.db.query<MarkedRow>(
      `SELECT older.tenant, older.id AS entry_id, older.current_version_id AS version_id,
              newer.id AS newer_id, newer.current_version_id AS newer_version_id
         FROM entries older
         JOIN entries newer ON newer.tenant = older.tenant AND newer.id = older.superseded_by
        WHERE older.id > $1 AND older.updated_at >= $2::timestamptz
          AND older.deleted = FALSE AND older.tier <> 'memory' AND older.memory_kind IS NULL AND newer.memory_kind IS NULL
          AND older.current_version_id IS NOT NULL AND newer.current_version_id IS NOT NULL
          AND (older.external_id = newer.external_id) IS NOT TRUE
          AND (older.canonical_url = newer.canonical_url) IS NOT TRUE
          AND NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state lifecycle WHERE lifecycle.tenant = older.tenant AND lifecycle.state <> 'active')
        ORDER BY older.id LIMIT $3`,
      [cursor, since, PAGE_SIZE],
    ))
    for (const row of page.rows) {
      cursor = row.entry_id
      try {
        checked += 1
        if (await releaseWithoutEvidence(withEngineTenant(engine, row.tenant), row)) released += 1
      } catch (error) {
        failures += 1
        log.warn("supersession.recheck_failed", { entry_id: row.entry_id }, error)
        if (failures >= MAX_FAILURES) return { checked, released }
      }
    }
    if (page.rows.length < PAGE_SIZE) break
  }
  // After a failure the next start begins from the same point again.
  if (failures === 0) {
    await engine.db.query("INSERT INTO meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2", [CHECKED_KEY, started])
  }
  if (released > 0) log.info("supersession.rechecked", { checked, released })
  return { checked, released }
}

async function releaseWithoutEvidence(engine: Engine, row: MarkedRow): Promise<boolean> {
  return runInTenantScope(row.tenant, async () => {
    const older = { entryId: row.entry_id, versionId: row.version_id }
    const newer = { entryId: row.newer_id, versionId: row.newer_version_id }
    if ((await earlierVersionsOf(engine.db, { tenant: row.tenant, newer, candidates: [older] })).length > 0) return false
    return engine.db.transaction(async (tx) => {
      // The mark and both versions must still be the ones that were compared.
      const updated = await tx.query<{ readonly id: string }>(
        `UPDATE entries older SET superseded_by = NULL, updated_at = now()
           FROM entries newer
          WHERE older.tenant = $1 AND older.id = $2 AND older.current_version_id = $3 AND older.deleted = FALSE
            AND older.superseded_by = $4 AND newer.tenant = $1 AND newer.id = $4 AND newer.current_version_id = $5
        RETURNING older.id`,
        [row.tenant, row.entry_id, row.version_id, row.newer_id, row.newer_version_id],
      )
      await scheduleProjectionRestore(tx, engine, { tenant: row.tenant, entryIds: updated.rows.map((entry) => entry.id) })
      return updated.rows.length > 0
    })
  })
}
