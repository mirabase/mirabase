/**
 * Core migration `extraction-settings` (`EXTRACTION_SETTINGS_VERSION`): a Space's extraction settings, and the custom
 * type of a fact.
 *
 * A Space owner can give distillation standing guidance and define the Space's own fact types
 * (`memory-model/extraction-settings.ts`, `PATCH /v2/spaces/{id}` with `extraction`).
 *
 * - `collections.extraction_settings`: `{"instructions": …, "types": […]}`, NULL while the Space set nothing. Read and
 *   written only with the statements in `cloud-api/space-extraction.ts`, `cloud-api/space-external-id.ts` and the
 *   distillation target (`ingest/stage-distill.ts`), never by the Space statements shared with `/v1`.
 * - `facts.custom_type`: the name of the Space-defined type a distilled fact was given, NULL for every other fact.
 * - `facts.custom_attributes`: the attribute values of that type, `{"<attribute>": <string | number | boolean>}`.
 *
 * Backward compatible, so a rolling upgrade can run it: three nullable columns without default or constraint, and none
 * narrows anything (a type is a label, the settings only add guidance). An older engine during the rollout distils a
 * Space without its settings, which is what a Space that set nothing gets. Its fact upsert does not name the two fact
 * columns, so a fact it writes again keeps the type it had and a fact it writes first has none; the next distillation
 * by a newer engine sets both to what that run gives.
 *
 * The number: another branch may land a core migration first. Versions of a track are consecutive, so whichever merges
 * second takes the next number. Here that is `EXTRACTION_SETTINGS_VERSION`, the pins in `core-baseline.test.ts`,
 * `ledger-adoption.test.ts` and `core-extraction-settings.test.ts`, the order in `open-registry.ts` and
 * `testing/rollback-track-migrations.ts`, and the changelog entry. The checksum covers the SQL alone and does not change.
 */
import type { Transaction } from "../db/db-contract.js"
import { MigrationVerificationError, type Migration } from "./types.js"

export const EXTRACTION_SETTINGS_VERSION = 5

const COLUMNS = [
  { table: "collections", column: "extraction_settings", type: "jsonb" },
  { table: "facts", column: "custom_type", type: "text" },
  { table: "facts", column: "custom_attributes", type: "jsonb" },
] as const

export const EXTRACTION_SETTINGS_SQL = `
ALTER TABLE collections ADD COLUMN extraction_settings JSONB;
ALTER TABLE facts ADD COLUMN custom_type TEXT;
ALTER TABLE facts ADD COLUMN custom_attributes JSONB;
`

/**
 * Undoes this migration's schema changes, for the test drills that take a database back to the moment of the ledger
 * split (`testing/rollback-track-migrations.ts`). Never run against a database that serves.
 */
export const EXTRACTION_SETTINGS_ROLLBACK_SQL = COLUMNS
  .map(({ table, column }) => `ALTER TABLE IF EXISTS ${table} DROP COLUMN IF EXISTS ${column};`)
  .join("\n")

// Frozen by core-extraction-settings.test.ts.
export const EXTRACTION_SETTINGS_CHECKSUM = "ba1a9168f48ac8dc53eb4ae78ff01052ff473caec51acefcad387d9ff8cf73ef"

async function verifyExtractionSettings(tx: Transaction): Promise<void> {
  const columns = await tx.query<{ readonly table_name: string; readonly column_name: string; readonly data_type: string; readonly is_nullable: string }>(
    `SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ANY($1::text[]) AND column_name = ANY($2::text[])`,
    [COLUMNS.map(({ table }) => table), COLUMNS.map(({ column }) => column)],
  )
  for (const { table, column, type } of COLUMNS) {
    const found = columns.rows.find((row) => row.table_name === table && row.column_name === column)
    if (found?.data_type !== type || found.is_nullable !== "YES") {
      throw new MigrationVerificationError(EXTRACTION_SETTINGS_VERSION, `${table}.${column}`)
    }
  }
}

export const EXTRACTION_SETTINGS_MIGRATION: Migration = {
  version: EXTRACTION_SETTINGS_VERSION,
  name: "extraction-settings",
  sql: EXTRACTION_SETTINGS_SQL,
  checksum: EXTRACTION_SETTINGS_CHECKSUM,
  verify: verifyExtractionSettings,
  backwardCompatible: true,
}
