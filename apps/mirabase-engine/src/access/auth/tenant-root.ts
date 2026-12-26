import type { Queryable } from "@mirabase/database"

import { developerAccountRolesSql } from "../../developer-api/account-state.js"
import { AGENT_ROLE } from "./model.js"

/** The directory role of an administrator of the tenant; the same value as `TENANT_ADMIN_ROLE` in `governance/policy.ts`. */
const TENANT_ADMIN = "tenant_admin"

/**
 * Whether the principal is the root of its tenant now: the team Owner, or on a server without accounts a `tenant_admin`
 * that has no account row. The same rule as `assertPrincipalAuthority` (`governance/policy.ts`), read for the caller
 * itself. A former Owner, a removed member, an Admin and an agent are not.
 *
 * Management keys work only while this holds (`createApiKeyVerifier`, and again inside each transaction), so they stop
 * when the account's ownership moves.
 */
export async function isTenantRoot(db: Queryable, tenantId: string, principalId: string): Promise<boolean> {
  const principal = (await db.query<{ readonly roles: readonly string[] }>(
    "SELECT roles FROM principals WHERE tenant = $1 AND id = $2", [tenantId, principalId],
  )).rows[0]
  if (principal === undefined || !principal.roles.includes(TENANT_ADMIN) || principal.roles.includes(AGENT_ROLE)) return false
  const account = (await db.query<{ readonly principal_id: string; readonly role: string; readonly status: string }>(
    developerAccountRolesSql(), [tenantId, [principalId]],
  )).rows.find((row) => row.principal_id === principalId)
  return account === undefined || (account.role === "owner" && account.status !== "removed")
}
