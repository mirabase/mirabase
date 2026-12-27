import { stopWorkOfCredentials } from "./credential-work.js"
import { revokeDelegationsOf } from "./delegations.js"
import { revokeKeysOfPrincipals } from "./keys.js"
import { removeAllMembershipsOf } from "./memberships.js"
import { stripPrincipal } from "./principals.js"
import { lockedSubset, type GovernanceTx, type LockedPrincipals } from "./tx.js"

export type Offboarded = {
  readonly keys_revoked: number
  readonly connections_revoked: number
  readonly delegations_revoked: number
  readonly memberships_removed: number
  readonly webhooks_disabled: number
  readonly jobs_cancelled: number
}

/**
 * Everything that lets a principal act, taken away in the caller's transaction: its unrevoked keys (an MCP
 * connection's key takes the connection), delegated write grants, Space memberships other than ownership, `tenant_admin` and every
 * capability, identities other than API keys; then the webhooks and unstarted tree jobs bound to it or to the revoked
 * keys stop. The principal row stays, so what it wrote keeps its author. Spaces it owns stay its own: handing them on
 * is a policy decision (`transferSpaceOwnership`).
 *
 * The hosted team removal is built from the same commands but interleaves its own steps (OAuth grants, invitations,
 * account rows) and so calls them one by one. `DELETE /v2/principals/{id}` (`removeAgent` in
 * `cloud-api/principal-service.ts`) calls it for agents only, which settles the first three points below: an agent is
 * never the tenant root, cannot issue keys and cannot create principals. Any other caller has to decide, before calling
 * it, what this command deliberately does not:
 *
 * - who may not be offboarded: the caller itself, the tenant root, the team Owner, the last `tenant_admin`
 *   (otherwise the tenant can lock itself out);
 * - keys this principal issued to other agents (`issued_by_key_id`, `created_by`): not revoked here; the team removal
 *   settles them separately (`settleIssuedKeys`);
 * - agents it created and still governs (`created_by`): not released here (`releaseToTenantRoot`);
 * - on the hosted build, OAuth grants whose key already expired and invitations it sent: not touched here (the team
 *   removal calls `revokeGrantsOf` and withdraws invitations). An expired key's grant cannot authenticate (the
 *   verifier checks the key is live), but it would stay `active` in listings.
 */
export async function offboardPrincipal(g: GovernanceTx, principals: LockedPrincipals, principal: string): Promise<Offboarded> {
  const one = lockedSubset(principals, [principal])
  const keys = await revokeKeysOfPrincipals(g, one)
  const delegations = await revokeDelegationsOf(g, one)
  const memberships = await removeAllMembershipsOf(g, one, principal)
  await stripPrincipal(g, one, principal)
  const work = await stopWorkOfCredentials(g, { principals: [principal], keys: keys.ids })
  return {
    keys_revoked: keys.static,
    connections_revoked: keys.managed,
    delegations_revoked: delegations,
    memberships_removed: memberships.length,
    webhooks_disabled: work.webhooks,
    jobs_cancelled: work.jobs,
  }
}
