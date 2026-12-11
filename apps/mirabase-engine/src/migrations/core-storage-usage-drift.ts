/**
 * Core migration `storage-usage-drift`: the record of every difference
 * the storage reconciler found between a Space's `storage_bytes` counter and what the Space holds
 * (`lifecycle/storage-usage.ts`).
 *
 * One row per episode: a difference of the same size, with the counter row untouched, seen on one or more runs in a row.
 * `runs` counts the runs that saw it, `first_seen_at` / `last_seen_at` bound it, `repaired_at` says the reconciler (or the
 * operator command) corrected the counter, `resolved_at` that the episode ended (repaired, gone back to no difference,
 * or replaced by a different difference). This is what back-charging and refund decisions read: how far off, since
 * when, repaired or not. The reconciler also reads the open episode of a Space to decide whether a difference is
 * stable, so stability survives a restart or a deployment and is shared by every worker.
 *
 * `space_state` is `active` for a Space that serves, `gone` for a counter row whose Space is deleted or missing (its
 * expected figure is 0: billing sums every counter row of a tenant).
 *
 * Backward compatible, so a rolling upgrade can run it: a new table nothing older reads, with its own index and policy,
 * no foreign key (a counter row may outlive its Space) and no trigger. An older engine never writes it; after a
 * rollback it is ignored.
 *
 * Renumbering: as in `core-capture-size-columns.ts`.
 */
import { ERROR_CODE_COLUMNS_VERSION } from "./core-error-code-columns.js"
import type { Transaction } from "../db/db-contract.js"
import { verifyTablesExist } from "./core-baseline.js"
import type { Migration } from "./types.js"
import { policyStatements, tenantPredicate } from "./tenant-rls-sql.js"

export const STORAGE_USAGE_DRIFT_VERSION = ERROR_CODE_COLUMNS_VERSION + 1

export const STORAGE_USAGE_DRIFT_TABLE = "storage_usage_drift"

/** The tenant table this migration adds; the row-level security coverage test reads it. */
export const STORAGE_USAGE_DRIFT_TENANT_TABLES: readonly string[] = [STORAGE_USAGE_DRIFT_TABLE]

export const STORAGE_USAGE_DRIFT_SQL = `
CREATE TABLE storage_usage_drift (
    tenant text NOT NULL,
    id text NOT NULL,
    space_id text NOT NULL,
    space_state text NOT NULL,
    counter_bytes bigint NOT NULL,
    expected_bytes bigint NOT NULL,
    delta_bytes bigint NOT NULL,
    counter_updated_at timestamp with time zone,
    runs integer DEFAULT 1 NOT NULL,
    first_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    repaired_at timestamp with time zone,
    resolved_at timestamp with time zone,
    CONSTRAINT storage_usage_drift_pkey PRIMARY KEY (id),
    CONSTRAINT storage_usage_drift_space_state_ck CHECK (space_state IN ('active', 'gone')),
    CONSTRAINT storage_usage_drift_runs_ck CHECK (runs >= 1)
);

CREATE INDEX storage_usage_drift_space_ix ON storage_usage_drift USING btree (tenant, space_id, first_seen_at);

${policyStatements(STORAGE_USAGE_DRIFT_TABLE, tenantPredicate())}
`

/** For the test drills of `testing/rollback-track-migrations.ts` only. Never run against a database that serves. */
export const STORAGE_USAGE_DRIFT_ROLLBACK_SQL = `DROP TABLE IF EXISTS ${STORAGE_USAGE_DRIFT_TABLE};`

// Frozen by core-storage-usage-drift.test.ts.
export const STORAGE_USAGE_DRIFT_CHECKSUM = "5c671e213d40d28353fb28e0100a13f347784773a941e4747d67462b735e150a"

export const STORAGE_USAGE_DRIFT_MIGRATION: Migration = {
  version: STORAGE_USAGE_DRIFT_VERSION,
  name: "storage-usage-drift",
  sql: STORAGE_USAGE_DRIFT_SQL,
  checksum: STORAGE_USAGE_DRIFT_CHECKSUM,
  verify: (tx: Transaction) => verifyTablesExist(tx, STORAGE_USAGE_DRIFT_VERSION, STORAGE_USAGE_DRIFT_TENANT_TABLES),
  backwardCompatible: true,
}
