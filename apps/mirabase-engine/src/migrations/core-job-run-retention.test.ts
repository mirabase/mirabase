import { expect, test } from "vitest"

import { openDb } from "../db/db.js"
import { backwardCompatibilityViolations } from "./backward-compatibility.js"
import { HISTORY_RETENTION_VERSION } from "./core-history-retention.js"
import {
  JOB_RUN_RETENTION_CHECKSUM,
  JOB_RUN_RETENTION_MIGRATION,
  JOB_RUN_RETENTION_SETTING,
  JOB_RUN_RETENTION_SQL,
  JOB_RUN_RETENTION_VERSION,
} from "./core-job-run-retention.js"
import { CORE_MIGRATIONS } from "./open-registry.js"
import { migrationChecksum } from "./runner.js"

test("core/7 is frozen, registered right after history-retention, and not declared compatible because it rewrites a trigger function", () => {
  expect(migrationChecksum(JOB_RUN_RETENTION_SQL)).toBe(JOB_RUN_RETENTION_CHECKSUM)
  expect(JOB_RUN_RETENTION_VERSION).toBe(HISTORY_RETENTION_VERSION + 1)
  expect(CORE_MIGRATIONS[JOB_RUN_RETENTION_VERSION - 1]).toBe(JOB_RUN_RETENTION_MIGRATION)
  expect(JOB_RUN_RETENTION_MIGRATION.backwardCompatible).toBeUndefined()
  expect(backwardCompatibilityViolations({ ...JOB_RUN_RETENTION_MIGRATION, backwardCompatible: true })).not.toEqual([])
})

test("protect_job_run carries the retention exception and keeps the teardown one", async () => {
  const db = await openDb()
  try {
    const trigger = await db.query<{ readonly body: string }>(
      `SELECT pg_get_functiondef(p.oid) AS body FROM pg_proc AS p
         JOIN pg_namespace AS n ON n.oid = p.pronamespace
        WHERE n.nspname = current_schema() AND p.proname = 'protect_job_run'`,
    )
    expect(trigger.rows).toHaveLength(1)
    const body = trigger.rows[0]!.body
    expect(body).toContain(`current_setting('${JOB_RUN_RETENTION_SETTING}', true) = 'on'`)
    expect(body).toContain("OLD.status <> 'running' AND OLD.finished_at < now() - interval '1 day' THEN")
    expect(body).toContain("current_setting('mirabase.tenant_teardown', true)")
  } finally {
    await db.close()
  }
}, 120_000)
