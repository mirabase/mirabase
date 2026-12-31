import type { Transaction } from "@mirabase/database"

import type { Engine } from "../engine.js"
import { scheduleDistillAfterRelease } from "../ingest/stage-distill.js"
import { scheduleProjectionRestore } from "../search-projection/refresh.js"

/**
 * Brings back what is derived from entries that are visible again because the entry that superseded them is gone: their
 * search projection, and their memories if they were never extracted (`scheduleDistillAfterRelease`, which says why
 * this comes after the transaction's other writes).
 */
export async function restoreReleasedEntries(
  tx: Transaction,
  engine: Engine,
  input: { readonly tenant: string; readonly entryIds: readonly string[] },
): Promise<void> {
  await scheduleProjectionRestore(tx, engine, input)
  await scheduleDistillAfterRelease(tx, engine, input)
}
