import type { Transaction } from "@mirabase/database"

import { recordGovernanceEvent, type GovernanceAction } from "../../access/access-events.js"
import type { AuthContext } from "../../access/auth/index.js"
import { guardTenantLifecycleWrite } from "../../db/tenant-lifecycle-fence.js"
import type { Engine } from "../../engine.js"

/**
 * The transaction a governance command runs in, and the proof that the tenant's lifecycle row was checked in it.
 *
 * Commands never open, retry or commit a transaction: the caller does, so several commands compose into one atomic
 * change (a team removal is a dozen of them). A deadlock is the caller's to turn into a retryable 409
 *.
 *
 * Lock order: tenant lifecycle row (shared) → anything
 * the caller adds (the hosted team lock and account rows) → principal rows → key rows → Space rows → the rest. The
 * branded `Locked*` types below carry "this set is locked" from the lock function to the command that needs it. They
 * are a reminder, not a proof: `lockPrincipals` and `lockKeys` return only the rows they actually locked, but
 * `heldLocks.*` is a plain assertion by the caller, checked by nobody (review of the call sites, not the compiler,
 * keeps the lock order).
 */
declare const governed: unique symbol

export type GovernanceTx = {
  readonly tx: Transaction
  readonly tenant: string
  /** Who acts, for the audit rows the commands write (`recordGovernanceEvent`); never a permission check. */
  readonly engine: Pick<Engine, "env">
  readonly actor: AuthContext
  readonly [governed]: true
}

export type GovernanceAudit = { readonly engine: Pick<Engine, "env">; readonly actor: AuthContext }

/** Checks the tenant's lifecycle row (a deleted or deleting tenant refuses writes) and opens the governance scope. */
export async function beginGovernance(tx: Transaction, tenant: string, audit: GovernanceAudit): Promise<GovernanceTx> {
  await guardTenantLifecycleWrite(tx, tenant)
  return continueGovernance(tx, tenant, audit)
}

/**
 * The governance scope of a transaction that already called `guardTenantLifecycleWrite(tx, tenant)` itself (most
 * existing callers do it first, before their own policy checks). Calling it without that is a bug the type cannot see.
 *
 * The commands write with `tenant` and audit with `actor.tenant_id` (`recordGovernanceEvent`); the two must be the
 * same tenant, or the change and its audit row would land in different tenants. A mismatch throws.
 */
export function continueGovernance(tx: Transaction, tenant: string, audit: GovernanceAudit): GovernanceTx {
  if (audit.actor.tenant_id !== tenant) {
    throw new Error(`governance: the actor's tenant ${audit.actor.tenant_id} is not the tenant written (${tenant})`)
  }
  return { tx, tenant, engine: audit.engine, actor: audit.actor } as GovernanceTx
}

export type AuditedResource = "developer_account" | "api_key" | "principal" | "space" | "webhook" | "invitation" | "memory" | "job"

/** One governance audit row in the command's transaction (it rolls back with it). */
export async function auditGovernance(
  g: GovernanceTx, action: GovernanceAction, resourceKind: AuditedResource, resourceId: string, spaceId?: string,
  /** Before and after of the change (`AccessEvent.detail`); never a token or content. */
  detail?: Readonly<Record<string, unknown>>,
): Promise<void> {
  await recordGovernanceEvent(g.tx, g.engine, g.actor, { action, resourceKind, resourceId, ...(spaceId === undefined ? {} : { spaceId }), ...(detail === undefined ? {} : { detail }) })
}

declare const lockedPrincipals: unique symbol
declare const lockedKeys: unique symbol
declare const lockedSpaces: unique symbol

/** Principal ids whose rows this transaction holds `FOR NO KEY UPDATE` (or stronger). */
export type LockedPrincipals = readonly string[] & { readonly [lockedPrincipals]: true }
/** Key ids whose rows this transaction holds `FOR UPDATE`. */
export type LockedKeys = readonly string[] & { readonly [lockedKeys]: true }
/** Space ids whose `collections` rows this transaction holds `FOR UPDATE`. */
export type LockedSpaces = readonly string[] & { readonly [lockedSpaces]: true }

/**
 * Declares rows the caller locked with its own statement (a policy lock that reads more columns, such as
 * `lockKeyGovernance` in `cloud-api/api-key-service.ts`). The statement must be one of the lock modes above. Nothing
 * checks this at run time: the call site says in a comment where the lock was taken, and review keeps it true.
 */
export const heldLocks = {
  principals: (ids: readonly string[]): LockedPrincipals => ids as LockedPrincipals,
  keys: (ids: readonly string[]): LockedKeys => ids as LockedKeys,
  spaces: (ids: readonly string[]): LockedSpaces => ids as LockedSpaces,
}

/** The subset of a locked set; throws on an id outside it (a lock-order bug, not a user error). */
export function lockedSubset<T extends LockedPrincipals | LockedKeys | LockedSpaces>(locked: T, ids: readonly string[]): T {
  const held = new Set<string>(locked)
  const outside = ids.find((id) => !held.has(id))
  if (outside !== undefined) throw new Error(`governance: ${outside} is not in the locked set`)
  return ids as T
}

export type DirectoryRow = {
  readonly id: string
  readonly roles: readonly string[]
  readonly capabilities: readonly string[]
  readonly created_by: string | null
}

/**
 * Principal rows in id order, `FOR NO KEY UPDATE`: it conflicts with the `FOR SHARE` of key issue and Space writes
 * (`authority/write-authority.ts`), so neither runs on a principal being governed.
 */
export async function lockPrincipals(g: GovernanceTx, ids: readonly string[]): Promise<{
  readonly rows: ReadonlyMap<string, DirectoryRow>
  readonly locked: LockedPrincipals
}> {
  const rows = (await g.tx.query<DirectoryRow>(
    `SELECT id, roles, capabilities, created_by FROM principals
      WHERE tenant = $1 AND id = ANY($2::text[]) ORDER BY id FOR NO KEY UPDATE`,
    [g.tenant, [...new Set(ids)].sort()],
  )).rows
  return { rows: new Map(rows.map((row) => [row.id, row])), locked: rows.map((row) => row.id) as unknown as LockedPrincipals }
}

/**
 * Key rows in id order, `FOR UPDATE`: after the principal rows, before any Space row. Returns the ids it found and
 * locked (an id that does not exist or is another tenant's is left out, as `lockPrincipals` does).
 */
export async function lockKeys(g: GovernanceTx, ids: readonly string[]): Promise<LockedKeys> {
  const rows = (await g.tx.query<{ readonly id: string }>(
    "SELECT id FROM api_keys WHERE tenant = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE", [g.tenant, ids],
  )).rows
  return rows.map((row) => row.id) as unknown as LockedKeys
}
