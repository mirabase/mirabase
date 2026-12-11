/**
 * Core migration `memory-transitions` (`MEMORY_TRANSITIONS_VERSION`): when a distilled fact changed, and what it was
 * before.
 *
 * Reads at a moment rebuild a fact's status from its provenance rows, which record when a fact was closed but not when
 * a candidate was confirmed, and keep no wording a fact had before a later distillation rewrote it under the same id.
 * So a candidate confirmed since read as confirmed at every moment, and a rewritten fact vanished from every moment
 * before the rewrite. One row here per change of a fact's review state or statement:
 *
 * - `reason`: `review` (candidate confirmed or rejected, a review undone), `rewrite` (the statement changed under the
 *   same id), `close` (corrected, merged or superseded: the review state became `superseded:…`).
 * - `review_state_before` / `review_state_after`: the raw `facts.review_state` around the change (NULL is a fact in
 *   effect that was never reviewed).
 * - `statement_before`: the wording before a `rewrite`, NULL otherwise. It is user content: it goes with the fact
 *   (the foreign key cascades on the physical delete of forgetting and erasure) and with the fact's entry on purge
 *   (`memory/transitions.ts`, `dropMemoryProvenance`, `dropEntryProvenance`).
 * - `change_seq`: the head of the Space's change feed when the change was written, for a later replay keyed on the
 *   change feed (phase 3, not built). NULL when the Space had no change yet.
 * - `at`: `clock_timestamp()`, the instant a read at a moment compares with.
 *
 * Writers: `memory/transitions.ts`, called by `ingestFacts` (the one writer of facts) and by `closeFacts` for the
 * candidates it closes directly. Readers: `cloud-api/memory-view.ts` under the `2026-12` contract of reads at a moment.
 * A fact with no row since a moment, or a moment earlier than this migration ran, is read with the earlier rules, so
 * nothing is read worse than before. Nothing is backfilled.
 *
 * Backward compatible, so a rolling upgrade can run it: a new table nothing older reads, with its own indexes, policy
 * and a cascading foreign key to `facts`, and no trigger. An older engine during the rollout writes facts without rows
 * here; a read at a moment then sees fewer changes for those facts and falls back to the earlier rules for them, which
 * is what every read did before this migration.
 *
 * The number: another branch may land a core migration first (`arch-tenancy-1211` takes the next one). Versions of a
 * track are consecutive, so whichever merges second takes the next number: `MEMORY_TRANSITIONS_VERSION`, the pins in
 * `core-baseline.test.ts`, `ledger-adoption.test.ts` and `core-memory-transitions.test.ts`, the order in
 * `open-registry.ts` and `testing/rollback-track-migrations.ts`, and the changelog entry. The checksum covers the SQL
 * alone and does not change.
 */
import type { Transaction } from "../db/db-contract.js"
import { verifyTablesExist } from "./core-baseline.js"
import type { Migration } from "./types.js"
import { X6_LINEAGE_VERSION } from "./core-x6-lineage.js"
import { policyStatements, tenantPredicate } from "./tenant-rls-sql.js"

export const MEMORY_TRANSITIONS_VERSION = X6_LINEAGE_VERSION + 1

export const MEMORY_TRANSITIONS_TABLE = "memory_transitions"

/** The tenant table this migration adds; the row-level security coverage test reads it. */
export const MEMORY_TRANSITION_TENANT_TABLES: readonly string[] = [MEMORY_TRANSITIONS_TABLE]

export const MEMORY_TRANSITION_REASONS = ["review", "rewrite", "close"] as const
export type MemoryTransitionReason = (typeof MEMORY_TRANSITION_REASONS)[number]

export const MEMORY_TRANSITIONS_SQL = `
CREATE TABLE memory_transitions (
    id bigint GENERATED ALWAYS AS IDENTITY,
    tenant text NOT NULL,
    fact_id text NOT NULL,
    entry_id text NOT NULL,
    reason text NOT NULL,
    review_state_before text,
    review_state_after text,
    statement_before text,
    change_seq bigint,
    at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT memory_transitions_pkey PRIMARY KEY (id),
    CONSTRAINT memory_transitions_reason_ck CHECK (reason IN ('review', 'rewrite', 'close')),
    CONSTRAINT memory_transitions_statement_ck CHECK ((reason = 'rewrite') = (statement_before IS NOT NULL)),
    CONSTRAINT memory_transitions_fact_id_fkey FOREIGN KEY (fact_id) REFERENCES facts(id) ON DELETE CASCADE
);

CREATE INDEX memory_transitions_fact_ix ON memory_transitions USING btree (tenant, fact_id, at);
CREATE INDEX memory_transitions_entry_ix ON memory_transitions USING btree (tenant, entry_id);

${policyStatements(MEMORY_TRANSITIONS_TABLE, tenantPredicate())}
`

/**
 * Undoes this migration's schema changes, for the test drills that take a database back to the moment of the ledger
 * split (`testing/rollback-track-migrations.ts`). Never run against a database that serves.
 */
export const MEMORY_TRANSITIONS_ROLLBACK_SQL = "DROP TABLE IF EXISTS memory_transitions;"

// Frozen by core-memory-transitions.test.ts.
export const MEMORY_TRANSITIONS_CHECKSUM = "f0a2eda8ec3143b44852fec90eee290c592a9189ff63b7ca2e4e5e4ca18ea50a"

export const MEMORY_TRANSITIONS_MIGRATION: Migration = {
  version: MEMORY_TRANSITIONS_VERSION,
  name: "memory-transitions",
  sql: MEMORY_TRANSITIONS_SQL,
  checksum: MEMORY_TRANSITIONS_CHECKSUM,
  verify: (tx: Transaction) => verifyTablesExist(tx, MEMORY_TRANSITIONS_VERSION, MEMORY_TRANSITION_TENANT_TABLES),
  backwardCompatible: true,
}
