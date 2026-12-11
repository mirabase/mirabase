import type { Transaction } from "@mirabase/database"

import type { AuthContext } from "../access/auth/index.js"
import { developerAccountRolesSql } from "../developer-api/account-state.js"
import { EngineError } from "../engine-error.js"

/**
 * Governance policy: who may act on a principal. The commands under `commands/` check no permission; the open routes
 * (`cloud-api/api-key-service.ts`, `principal-service.ts`, `space-statements.ts`) and the hosted team code decide with
 * this and then call a command. Moved here from `cloud-api/api-key-service.ts`, which
 * re-exports it, so the hosted layer no longer imports the delivery layer for it.
 */

/** The directory role of an administrator of the tenant (team Owner and Admins, the root principal). */
export const TENANT_ADMIN_ROLE = "tenant_admin"

function forbiddenIssue(message: string): EngineError {
  return new EngineError("forbidden", 403, message)
}

export type DirectoryFacts = {
  readonly id: string
  readonly roles: readonly string[]
  readonly capabilities: readonly string[]
  /**
   * The principal that created it (migration 0117); NULL is the tenant root. Ignored for people (principals with an
   * account row).
   */
  readonly created_by: string | null
}


export type PrincipalAction = "act_as" | "govern" | "revoke"

/**
 * The single authority check for governance actions aimed at a principal or its keys (issue, rotate, revoke, change
 * capabilities). Authority follows ownership of the principal. New actions of this kind must call it instead of
 * checking in the route.
 *
 * Ownership: a person (has a `developer_accounts` row) owns themselves. Any other principal (agent, end user without an
 * account) belongs to the principal that created it (`principals.created_by`, migration 0117); NULL is the tenant root.
 *
 * Rules:
 * - A caller may do anything to its own principal (narrowed keys are further limited by `assertActsForItself`).
 * - The tenant root may do anything: the team Owner, or a `tenant_admin` without an account row.
 * - A removed member may do nothing, even if the principal still has `tenant_admin`.
 * - Nobody may issue a key for, rotate into or change the capabilities of a removed member; revoking stays allowed.
 * - An Admin is refused for any target with `tenant_admin` (Owner, other Admins, the root principal), including
 *   revoking their keys.
 * - An Admin cannot act as another person (issue or rotate a key), but may change a Member's capabilities and revoke a
 *   Member's keys.
 * - An Admin may act on an agent or end user only if the Admin created it. Otherwise an Admin could issue a key for the
 *   Owner's agent and read the Owner's private Spaces.
 *
 * Account rows are not locked: the principal row is already locked in this transaction, and a role change must update
 * its `roles`, so it waits on that lock.
 */
export async function assertPrincipalAuthority(
  tx: Transaction,
  issuer: AuthContext,
  target: DirectoryFacts,
  action: PrincipalAction,
): Promise<void> {
  if (target.id === issuer.principal_id) return
  const accounts = (await tx.query<{ readonly principal_id: string; readonly role: string; readonly status: string }>(
    developerAccountRolesSql(),
    [issuer.tenant_id, [issuer.principal_id, target.id]],
  )).rows
  const own = accounts.find((row) => row.principal_id === issuer.principal_id)
  // A removed member's principal stays in the directory (what they wrote keeps its author), but nobody may hand it a
  // credential or capabilities again: removal revoked them in one transaction, and a key
  // issued afterwards would undo that. Revoking a key it still has stays allowed.
  if (action !== "revoke" && accounts.some((row) => row.principal_id === target.id && row.status === "removed")) {
    throw forbiddenIssue("A removed team member cannot be given API keys or capabilities")
  }
  if (own === undefined) return
  if (own.status === "removed") throw forbiddenIssue("A removed team member cannot manage principals or API keys")
  if (own.role === "owner") return
  if (target.roles.includes(TENANT_ADMIN_ROLE)) {
    throw forbiddenIssue("A team admin cannot act for or change a principal with equal or greater authority")
  }
  if (accounts.some((row) => row.principal_id === target.id)) {
    if (action === "act_as") throw forbiddenIssue("A team admin cannot issue API keys for another team member")
    return
  }
  if (target.created_by !== issuer.principal_id) {
    throw forbiddenIssue("A team admin can only manage the agents and end users they created")
  }
}

