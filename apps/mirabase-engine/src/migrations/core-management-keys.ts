/**
 * Core migration `management-keys` (`MANAGEMENT_KEYS_VERSION`): API keys that administer Spaces and access and hold no
 * content capability (`cloud-api/management-key.ts`), and the before and after of a governance action in the audit log.
 *
 * - `api_keys.management`: true for a management key (`mb_manage_…`). NULL is an ordinary key, so no existing row is
 *   rewritten. The verifier refuses a row whose value does not match the prefix of the token presented.
 * - `api_keys.agent_use`: true when the Owner allowed an AI agent to use the management key, which opens `/mcp` to it.
 * - `access_events.detail`: before and after of a role, write mode, folder, capability or expiry. Never a token, never
 *   content. NULL for rows from before and for actions without a change to describe.
 *
 * Backward compatible: nullable columns without defaults or constraints. An engine from before never writes them; it
 * does not know the prefix, so it answers a management key 401, also after a rollback. Rolling back leaves the
 * columns in place and the management keys unusable until the engine is upgraded again; ordinary keys are unaffected.
 *
 * Renumbering: as in `core-capture-size-columns.ts`.
 */
import type { Transaction } from "../db/db-contract.js"
import { MEMORY_CHANGE_EVENTS_VERSION } from "./core-memory-change-events.js"
import { MigrationVerificationError, type Migration } from "./types.js"

export const MANAGEMENT_KEYS_VERSION = MEMORY_CHANGE_EVENTS_VERSION + 1

export const MANAGEMENT_KEYS_SQL = `
ALTER TABLE api_keys ADD COLUMN management BOOLEAN;
ALTER TABLE api_keys ADD COLUMN agent_use BOOLEAN;
ALTER TABLE access_events ADD COLUMN detail JSONB;
`

// Frozen by core-management-keys.test.ts.
export const MANAGEMENT_KEYS_CHECKSUM = "a6d59d909bc45635b04a4cb2b5546cae2c0d6d40fe7e1b7f46c6ee5a3fd01bec"

async function verifyManagementKeys(tx: Transaction): Promise<void> {
  const rows = (await tx.query<{ readonly present: string }>(
    `SELECT table_name || '.' || column_name AS present FROM information_schema.columns
      WHERE table_schema = current_schema() AND is_nullable = 'YES'
        AND (table_name, column_name) IN (('api_keys', 'management'), ('api_keys', 'agent_use'), ('access_events', 'detail'))`,
  )).rows
  if (rows.length !== 3) throw new MigrationVerificationError(MANAGEMENT_KEYS_VERSION, "management-keys")
}

export const MANAGEMENT_KEYS_MIGRATION: Migration = {
  version: MANAGEMENT_KEYS_VERSION,
  name: "management-keys",
  sql: MANAGEMENT_KEYS_SQL,
  checksum: MANAGEMENT_KEYS_CHECKSUM,
  backwardCompatible: true,
  verify: verifyManagementKeys,
}
