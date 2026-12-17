/**
 * Core migration `version-writer` (`VERSION_WRITER_VERSION`): who wrote each version, on what base, and why.
 *
 * - `versions.principal_id`, `versions.connection_id`, `versions.writer_name`: the principal, the connection (MCP
 *   OAuth grant, delegation grant or key) and the display name frozen at write time (`entries/version-writer.ts`).
 *   Several agents connected as one person share the principal; the connection and its name tell them apart.
 * - `versions.base_version_id`: the version the writer said it read (`If-Match`, or `base_version_id`). Recorded, not
 *   enforced; a base that is not the version the write replaced (`parent_version_ids[1]`) reads as `stale_base`.
 * - `versions_message_by_check` admits `agent`: a change message sent with the write by its writer, beside `user` (the
 *   Space owner's note, written later) and `pi`. The length check (120) is unchanged.
 *
 * Writers fill the columns in the statement that inserts the version (`entries/entry-version.ts`). Nothing is
 * backfilled: versions from before keep NULL and read as "writer not recorded".
 *
 * Not backward compatible, so it needs a downtime upgrade (`node dist/migrate.js`, not `migrate-rolling.js`): the
 * check is dropped and added again, and an engine from before it reads `message_by` as `user` or `pi` only. The check
 * is added `NOT VALID` and validated in a second transaction, so the scan of existing rows holds only `SHARE UPDATE
 * EXCLUSIVE`; every existing row passes, since the new check only adds a value. `versions` has the metadata
 * immutability trigger, which guards other columns only.
 *
 * Renumbering: as in `core-capture-size-columns.ts`.
 */
import { KNOWLEDGE_ONTOLOGY_VERSION } from "./core-knowledge-ontology.js"
import type { Transaction } from "../db/db-contract.js"
import { MigrationVerificationError, type Migration } from "./types.js"

export const VERSION_WRITER_VERSION = KNOWLEDGE_ONTOLOGY_VERSION + 1

const SCHEMA = `
ALTER TABLE versions ADD COLUMN principal_id TEXT;
ALTER TABLE versions ADD COLUMN connection_id TEXT;
ALTER TABLE versions ADD COLUMN writer_name TEXT;
ALTER TABLE versions ADD COLUMN base_version_id TEXT;
ALTER TABLE versions DROP CONSTRAINT versions_message_by_check;
ALTER TABLE versions ADD CONSTRAINT versions_message_by_check CHECK (message_by = ANY (ARRAY['user'::text, 'pi'::text, 'agent'::text])) NOT VALID;
`

const VALIDATE = `
ALTER TABLE versions VALIDATE CONSTRAINT versions_message_by_check;
`

export const VERSION_WRITER_SQL = SCHEMA + VALIDATE

// Frozen by core-version-writer.test.ts.
export const VERSION_WRITER_CHECKSUM = "daa00292b7fefa5d03ad9780bc3a6ff2d618e8c5fa49e166856759c3eb82f7e4"

async function verifyVersionWriter(tx: Transaction): Promise<void> {
  const row = (await tx.query<{ readonly columns: number; readonly check: string | null }>(`
    SELECT
      (SELECT count(*)::int FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'versions' AND is_nullable = 'YES' AND data_type = 'text'
          AND column_name IN ('principal_id', 'connection_id', 'writer_name', 'base_version_id')) AS columns,
      (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c
        WHERE c.conrelid = 'versions'::regclass AND c.conname = 'versions_message_by_check' AND c.convalidated) AS check
  `)).rows[0]
  if (row?.columns !== 4 || row.check?.includes("'agent'") !== true) throw new MigrationVerificationError(VERSION_WRITER_VERSION, "version-writer")
}

export const VERSION_WRITER_MIGRATION: Migration = {
  version: VERSION_WRITER_VERSION,
  name: "version-writer",
  sql: VERSION_WRITER_SQL,
  checksum: VERSION_WRITER_CHECKSUM,
  // Two transactions: the first holds `ACCESS EXCLUSIVE` only for catalog changes, the second scans under
  // `SHARE UPDATE EXCLUSIVE`, so writes to `versions` go on while existing rows are checked.
  steps: [{ kind: "transaction", sql: SCHEMA }, { kind: "transaction", sql: VALIDATE }],
  verify: verifyVersionWriter,
}
