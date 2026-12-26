/**
 * Core migration `principal-removed` (`PRINCIPAL_REMOVED_VERSION`): when an AI agent was removed
 * (`DELETE /v2/principals/{id}`, `cloud-api/principal-service.ts`). The row stays, because what the agent wrote keeps
 * its author, and until now nothing told it from an agent without capabilities.
 *
 * - `principals.removed_at`: NULL for everybody who was not removed, and again once the agent is given capabilities. It
 *   also decides who may hand over the agent's default Space (`administeredSpacePredicate`).
 *
 * Backward compatible: one nullable column without default or constraint. An engine from before neither reads nor
 * writes it, so it can give a removed agent capabilities and leave the mark: read it with
 * `removedPrincipalExpression`. After a rollback a removed agent stays without keys, memberships and capabilities; only the mark is not
 * shown, and an agent removed meanwhile gets it by being removed once more.
 *
 * Renumbering: as in `core-capture-size-columns.ts`.
 */
import type { Transaction } from "../db/db-contract.js"
import { MANAGEMENT_KEYS_VERSION } from "./core-management-keys.js"
import { MigrationVerificationError, type Migration } from "./types.js"

export const PRINCIPAL_REMOVED_VERSION = MANAGEMENT_KEYS_VERSION + 1

export const PRINCIPAL_REMOVED_SQL = `
ALTER TABLE principals ADD COLUMN removed_at TIMESTAMPTZ;
`

// Frozen by core-principal-removed.test.ts.
export const PRINCIPAL_REMOVED_CHECKSUM = "6ddd95601bc5dda0ef2c04e76897be9b0b135ff55bc5587eb863a98a003f28da"

async function verifyPrincipalRemoved(tx: Transaction): Promise<void> {
  const rows = (await tx.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND is_nullable = 'YES' AND table_name = 'principals' AND column_name = 'removed_at'`,
  )).rows
  if (rows.length !== 1) throw new MigrationVerificationError(PRINCIPAL_REMOVED_VERSION, "principal-removed")
}

export const PRINCIPAL_REMOVED_MIGRATION: Migration = {
  version: PRINCIPAL_REMOVED_VERSION,
  name: "principal-removed",
  sql: PRINCIPAL_REMOVED_SQL,
  checksum: PRINCIPAL_REMOVED_CHECKSUM,
  backwardCompatible: true,
  verify: verifyPrincipalRemoved,
}
