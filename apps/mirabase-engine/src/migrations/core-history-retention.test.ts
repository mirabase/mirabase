import { expect, test } from "vitest"

import { openDb } from "../db/db.js"
import { backwardCompatibilityViolations } from "./backward-compatibility.js"
import {
  HISTORY_RETENTION_CHECKSUM,
  HISTORY_RETENTION_MIGRATION,
  HISTORY_RETENTION_SQL,
  HISTORY_RETENTION_VERSION,
  JOB_RUN_RETENTION_INDEX,
  RECALL_TRACE_RETENTION_INDEX,
} from "./core-history-retention.js"
import { CORE_MIGRATIONS } from "./open-registry.js"
import { migrationChecksum } from "./runner.js"

test("core/6 adds the retention indexes and the cancel column, frozen and declared compatible: the static check passes it", () => {
  expect(migrationChecksum(HISTORY_RETENTION_SQL)).toBe(HISTORY_RETENTION_CHECKSUM)
  expect(CORE_MIGRATIONS[HISTORY_RETENTION_VERSION - 1]).toBe(HISTORY_RETENTION_MIGRATION)
  expect(HISTORY_RETENTION_MIGRATION.backwardCompatible).toBe(true)
  expect(backwardCompatibilityViolations(HISTORY_RETENTION_MIGRATION)).toEqual([])
  // Nothing in it touches a function or a trigger: that is `job-run-retention`, the next migration.
  expect(HISTORY_RETENTION_SQL).not.toMatch(/FUNCTION|TRIGGER/iu)
})

test("the cancel column and both retention indexes are in place", async () => {
  const db = await openDb()
  try {
    const column = await db.query<{ readonly is_nullable: string; readonly data_type: string }>(
      `SELECT is_nullable, data_type FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'tree_jobs' AND column_name = 'cancel_requested_at'`,
    )
    expect(column.rows).toEqual([{ is_nullable: "YES", data_type: "timestamp with time zone" }])
    const indexes = await db.query<{ readonly indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = ANY($1::text[]) ORDER BY indexname`,
      [[JOB_RUN_RETENTION_INDEX, RECALL_TRACE_RETENTION_INDEX]],
    )
    expect(indexes.rows.map((row) => row.indexname)).toEqual([JOB_RUN_RETENTION_INDEX, RECALL_TRACE_RETENTION_INDEX])
  } finally {
    await db.close()
  }
}, 120_000)
