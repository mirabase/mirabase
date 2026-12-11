import { auditGovernance, type GovernanceTx, type LockedPrincipals } from "./tx.js"

/**
 * Every live delegated write grant (`entry_delegations`) of these principals, revoked; each audited `delegation.revoke`.
 * The single revocation with its own permission check stays in `authority/delegation-grants.ts`.
 */
export async function revokeDelegationsOf(g: GovernanceTx, principals: LockedPrincipals): Promise<number> {
  if (principals.length === 0) return 0
  const revoked = (await g.tx.query<{ readonly principal_id: string }>(
    `UPDATE entry_delegations SET revoked_at = now(), updated_at = now()
      WHERE tenant = $1 AND principal_id = ANY($2::text[]) AND revoked_at IS NULL RETURNING principal_id`,
    [g.tenant, principals],
  )).rows
  for (const row of revoked) await auditGovernance(g, "delegation.revoke", "principal", row.principal_id)
  return revoked.length
}
