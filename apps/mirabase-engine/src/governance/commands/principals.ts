import type { Transaction } from "@mirabase/database"

import { API_KEY_ISSUER } from "../../access/auth/index.js"
import { utcTimestampText } from "../../lifecycle/llm-usage-events.js"
import { EngineError } from "../../engine-error.js"
import { newId } from "../../ids.js"
import { TENANT_ADMIN_ROLE } from "../policy.js"
import { auditGovernance, type GovernanceTx, type LockedPrincipals } from "./tx.js"

/** Directory rows (`principals`). Writes no permission check; the caller decided. */

export const PRINCIPAL_VIEW_COLUMNS = `id, roles, capabilities, ${utcTimestampText("created_at")} AS created_text`

export type InsertedPrincipal<C extends string = string> = {
  readonly id: string
  readonly roles: readonly string[]
  readonly capabilities: readonly C[]
  readonly created_text: string
}

/**
 * A new principal. `createdBy` records who governs it (migration 0117: an agent or end user belongs to its creator;
 * NULL is the tenant root, and a person owns themselves whatever it says). Unaudited: the caller audits the action it
 * performs (`principal.create`, a team join, an operator key).
 */
export async function insertPrincipal<C extends string>(tx: Transaction, input: {
  readonly tenant: string
  readonly id?: string | undefined
  readonly roles: readonly string[]
  readonly capabilities: readonly C[]
  readonly createdBy: string | null
}): Promise<InsertedPrincipal<C>> {
  const row = (await tx.query<InsertedPrincipal<C>>(
    `INSERT INTO principals (id, tenant, roles, capabilities, created_by) VALUES ($1, $2, $3::text[], $4::text[], $5)
         RETURNING ${PRINCIPAL_VIEW_COLUMNS}`,
    [input.id ?? newId("prn"), input.tenant, input.roles, input.capabilities, input.createdBy],
  )).rows[0]
  if (row === undefined) throw new EngineError("internal_error", 500, "principal insert returned no row")
  return row
}

function single(principals: LockedPrincipals, id: string): void {
  if (!principals.includes(id)) throw new Error(`governance: principal ${id} is not locked`)
}

/** Replaces one directory role by another (`remove` dropped, `add` present exactly once). Unaudited. */
export async function swapPrincipalRole(
  g: GovernanceTx, principals: LockedPrincipals, id: string, roles: { readonly remove: string; readonly add: string },
): Promise<void> {
  single(principals, id)
  await g.tx.query(
    `UPDATE principals SET roles = array_append(array_remove(array_remove(roles, $3), $4), $4), updated_at = now()
      WHERE tenant = $1 AND id = $2`,
    [g.tenant, id, roles.remove, roles.add],
  )
}

/** Sets a principal's capabilities. Unaudited (the caller's `principal.update` covers the whole change). */
export async function setPrincipalCapabilities(
  g: GovernanceTx, principals: LockedPrincipals, id: string, capabilities: readonly string[],
): Promise<void> {
  single(principals, id)
  await g.tx.query(
    "UPDATE principals SET capabilities = $3::text[], updated_at = now() WHERE tenant = $1 AND id = $2",
    [g.tenant, id, capabilities],
  )
}

/**
 * Agents created by `from` (among `agents`) now belong to the tenant root (`created_by` NULL), so only whoever holds
 * the root (the team owner) governs them. Each is audited `principal.update`, in id order.
 */
export async function releaseToTenantRoot(
  g: GovernanceTx, agents: LockedPrincipals, from: string,
): Promise<readonly string[]> {
  const released = (await g.tx.query<{ readonly id: string }>(
    `UPDATE principals SET created_by = NULL, updated_at = now()
      WHERE tenant = $1 AND created_by = $2 AND id = ANY($3::text[]) RETURNING id`,
    [g.tenant, from, agents],
  )).rows.map((row) => row.id).sort()
  for (const id of released) await auditGovernance(g, "principal.update", "principal", id)
  return released
}

/**
 * These locked principals now belong to the tenant root (`created_by` NULL), whoever created them; the ones already at
 * the root are left alone. Each changed row is audited `principal.update`, in id order. For a policy that selects the
 * agents itself (the hosted one-off sweep `role-exposure-sweep.ts`).
 */
export async function releaseLockedToTenantRoot(g: GovernanceTx, principals: LockedPrincipals): Promise<readonly string[]> {
  if (principals.length === 0) return []
  const released = (await g.tx.query<{ readonly id: string }>(
    `UPDATE principals SET created_by = NULL, updated_at = now()
      WHERE tenant = $1 AND id = ANY($2::text[]) AND created_by IS NOT NULL RETURNING id`,
    [g.tenant, principals],
  )).rows.map((row) => row.id).sort()
  for (const id of released) await auditGovernance(g, "principal.update", "principal", id)
  return released
}

/**
 * A principal that may no longer act: `tenant_admin` and every capability removed (audited `principal.update`), and
 * every identity other than its API keys deleted (OIDC subjects), so no other credential resolves to it. The row stays:
 * what it wrote keeps its author. Revoke its keys first (`revokeKeysOfPrincipals`).
 */
export async function stripPrincipal(g: GovernanceTx, principals: LockedPrincipals, id: string): Promise<void> {
  single(principals, id)
  await g.tx.query(
    `UPDATE principals SET roles = array_remove(roles, '${TENANT_ADMIN_ROLE}'), capabilities = '{}', updated_at = now()
      WHERE tenant = $1 AND id = $2`,
    [g.tenant, id],
  )
  await auditGovernance(g, "principal.update", "principal", id)
  // `principal_identities` has no tenant column; this relies on principal ids being unique across tenants (generated by
  // `newId`, never reused), as the statement did before it moved here. Keep that true, or add the tenant to the table.
  await g.tx.query("DELETE FROM principal_identities WHERE principal_id = $1 AND issuer <> $2", [id, API_KEY_ISSUER])
}
