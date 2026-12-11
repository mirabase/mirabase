import type { Queryable } from "@mirabase/database"

import type { AuthContext } from "../../access/auth/index.js"
import { utcTimestampText } from "../../lifecycle/llm-usage-events.js"
import { AS_OF_HISTORY_DAYS } from "../../paths/as-of.js"
import { asOfBeforeHistory, asOfBeforeMemoryLedger, type AsOfHistoryLayer } from "./errors.js"
import type { AsOf } from "./parse.js"

/**
 * How far back a read at a moment reaches. There are two kinds of read and two windows:
 *
 * - **A version read** (an entry's content or content URL by id) asks which version the entry had then. `versions` is
 *   complete and never swept, so any moment works.
 * - **A Space state read** (a file by path, the tree, memories, retrieval, context) asks what the Space looked like then.
 *   Where a file was and whether it was in the trash come from the change feed, kept `AS_OF_HISTORY_DAYS` (the sweep's
 *   own constant), so every such read has the same lower bound. Memories add one more: the provenance ledger's start
 *   (migration 0137), when the tenant had facts before it (`assertWithinMemoryHistory`).
 */

export { AS_OF_HISTORY_DAYS }

/** The earliest moment a Space state read accepts. */
export function historyWindowStart(now = Date.now()): Date {
  return new Date(now - AS_OF_HISTORY_DAYS * 86_400_000)
}

/** Refuses a moment before the history window of a Space state read (422 `as_of_out_of_range`). */
export function assertWithinHistory(asOf: AsOf, layer: AsOfHistoryLayer, field = "as_of"): void {
  const start = historyWindowStart()
  if (asOf.at.getTime() < start.getTime()) throw asOfBeforeHistory(asOf.contract, layer, { days: AS_OF_HISTORY_DAYS, earliest: start }, field)
}

/**
 * The start of the memory ledger for this tenant, when it bounds memory reads: for facts closed before it, the ledger
 * holds the time of its backfill, not of the closing. Undefined when the tenant had no facts before the ledger.
 */
export async function memoryLedgerStart(db: Queryable, auth: AuthContext): Promise<Date | undefined> {
  const row = (await db.query<{ readonly started: string | null; readonly earlier: boolean }>(
    `SELECT ${utcTimestampText("ledger.started")} AS started,
            EXISTS (SELECT 1 FROM facts f WHERE f.tenant = $1 AND f.created_at < ledger.started - interval '1 minute') AS earlier
       FROM (SELECT min(created_at) AS started FROM memory_provenance WHERE tenant = $1) AS ledger`,
    [auth.tenant_id],
  )).rows[0]
  return row?.started == null || !row.earlier ? undefined : new Date(row.started)
}

/**
 * Memory history is the history window intersected with the ledger: a moment must lie within the change feed's
 * retention (which decides trash state) and not before the ledger's first row when the tenant had facts before it.
 */
export async function assertWithinMemoryHistory(db: Queryable, auth: AuthContext, asOf: AsOf): Promise<void> {
  assertWithinHistory(asOf, "memories")
  const started = await memoryLedgerStart(db, auth)
  if (started !== undefined && asOf.at.getTime() < started.getTime()) throw asOfBeforeMemoryLedger(asOf.contract)
}
