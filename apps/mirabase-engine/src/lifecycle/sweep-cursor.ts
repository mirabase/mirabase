import { runAcrossAllTenants } from "@mirabase/database"

import type { Engine } from "../engine.js"

/**
 * Where a sweep that walks a whole table stopped, so the next run continues there: also after a restart, and on another
 * worker. Kept in `backfill_checkpoints`, one row per sweep of the installation, only while a pass is under way.
 *
 * Workers that sweep at the same time share the cursor, and the last one to write it wins. Passing a stretch twice
 * costs a scan; a stretch passed over by the other's cursor was walked by the other.
 */
export type SweepCursor = "retention:processing_records" | "retention:jobs" | "retention:storage_live" | "retention:storage_gone"

export async function readSweepCursor(db: Engine["db"], name: SweepCursor): Promise<string | undefined> {
  return runAcrossAllTenants("retention-sweep", async () => (await db.query<{ readonly cursor: string | null }>(
    "SELECT cursor_version_id AS cursor FROM backfill_checkpoints WHERE name = $1", [name],
  )).rows[0]?.cursor ?? undefined)
}

/** Undefined ends the pass: the next run starts at the beginning. */
export async function writeSweepCursor(db: Engine["db"], name: SweepCursor, cursor: string | undefined): Promise<void> {
  await runAcrossAllTenants("retention-sweep", () => cursor === undefined
    ? db.query("DELETE FROM backfill_checkpoints WHERE name = $1", [name])
    : db.query(
      `INSERT INTO backfill_checkpoints (name, cursor_version_id) VALUES ($1, $2)
       ON CONFLICT (name) DO UPDATE SET cursor_version_id = EXCLUDED.cursor_version_id, updated_at = now()`,
      [name, cursor],
    ))
}
