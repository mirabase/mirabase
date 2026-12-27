import { auditGovernance, type GovernanceTx, type LockedPrincipals } from "./tx.js"

/**
 * Space memberships (`space_acl`). The owner row is never removed here: it follows `owner_principal_id` by trigger, so
 * every statement keeps `role <> 'owner'`. Each removed row is audited `acl.remove` (resource: the member, Space: the
 * Space). Permission is the caller's.
 */

/** One membership; returns whether a row was removed. */
export async function removeMembership(
  g: GovernanceTx, spaceId: string, principalId: string, detail?: Readonly<Record<string, unknown>>,
): Promise<boolean> {
  const row = (await g.tx.query<{ readonly principal_id: string }>(
    `DELETE FROM space_acl WHERE tenant = $1 AND space_id = $2 AND principal_id = $3 AND role <> 'owner'
     RETURNING principal_id`,
    [g.tenant, spaceId, principalId],
  )).rows[0]
  if (row === undefined) return false
  await auditGovernance(g, "acl.remove", "principal", principalId, spaceId, detail)
  return true
}

/** Every non-owner membership of one principal; returns the Space ids in order. */
export async function removeAllMembershipsOf(g: GovernanceTx, principals: LockedPrincipals, principal: string): Promise<readonly string[]> {
  if (!principals.includes(principal)) throw new Error(`governance: principal ${principal} is not locked`)
  const spaces = (await g.tx.query<{ readonly space_id: string }>(
    `DELETE FROM space_acl WHERE tenant = $1 AND principal_id = $2 AND role <> 'owner' RETURNING space_id`,
    [g.tenant, principal],
  )).rows.map((row) => row.space_id).sort()
  for (const spaceId of spaces) await auditGovernance(g, "acl.remove", "principal", principal, spaceId)
  return spaces
}

/** The memberships of these principals in these Spaces; returns how many. */
export async function removeMembershipsIn(
  g: GovernanceTx, principals: LockedPrincipals, spaceIds: readonly string[],
): Promise<number> {
  if (principals.length === 0 || spaceIds.length === 0) return 0
  const removed = (await g.tx.query<{ readonly principal_id: string; readonly space_id: string }>(
    `DELETE FROM space_acl WHERE tenant = $1 AND principal_id = ANY($2::text[]) AND space_id = ANY($3::text[]) AND role <> 'owner'
       RETURNING principal_id, space_id`,
    [g.tenant, principals, spaceIds],
  )).rows.toSorted((a, b) => `${a.space_id}/${a.principal_id}`.localeCompare(`${b.space_id}/${b.principal_id}`))
  for (const row of removed) await auditGovernance(g, "acl.remove", "principal", row.principal_id, row.space_id)
  return removed.length
}

/**
 * A person's memberships on Spaces neither she nor her agents own whose last write was made by her or with a key she
 * issued: the last `acl.set` audit row at the row's `updated_at` (same transaction time) names her principal or one of
 * `issuedKeyIds`. A row without such an audit row is kept: nobody can tell who set it.
 */
export async function pruneSelfGrantedMemberships(
  g: GovernanceTx, person: string, agents: readonly string[], issuedKeyIds: readonly string[],
): Promise<number> {
  const removed = (await g.tx.query<{ readonly space_id: string }>(
    `DELETE FROM space_acl AS acl
      USING collections AS space
      WHERE acl.tenant = $1 AND space.tenant = $1 AND space.id = acl.space_id
        AND acl.principal_id = $2 AND acl.role <> 'owner'
        AND space.owner_principal_id IS DISTINCT FROM $2
        AND (space.owner_principal_id IS NULL OR space.owner_principal_id <> ALL($3::text[]))
        AND EXISTS (
          SELECT 1 FROM access_events AS grant_event
           WHERE grant_event.tenant = $1 AND grant_event.action = 'acl.set' AND grant_event.outcome = 'allowed'
             AND grant_event.resource_id = $2 AND grant_event.space_id = acl.space_id
             AND grant_event.created_at = acl.updated_at
             AND (grant_event.principal_id = $2 OR grant_event.key_id = ANY($4::text[])))
      RETURNING acl.space_id`,
    [g.tenant, person, agents, issuedKeyIds],
  )).rows.map((row) => row.space_id).sort()
  for (const spaceId of removed) await auditGovernance(g, "acl.remove", "principal", person, spaceId)
  return removed.length
}

/**
 * Whether her own row covers an agent's row: at least the agent's role; a read root on hers only if the agent's read
 * root is the same node or below it; for an editor agent, the same for the effective write root
 * (`write_root ?? read_root`, `paths/read-root.ts`). `write_mode` binds only agents and is not compared.
 */
const ROOT_WITHIN = (agentRoot: string, ownRoot: string): string => `(${ownRoot} IS NULL
    OR ${agentRoot} = ${ownRoot}
    OR EXISTS (SELECT 1 FROM path_nodes AS node
                WHERE node.tenant = $1 AND node.space_id = acl.space_id AND node.id = ${agentRoot}
                  AND ${ownRoot} = ANY(node.ancestor_ids)))`

const OWN_COVERS_AGENT_SQL = `(own.role = 'editor' OR acl.role = 'viewer')
    AND ${ROOT_WITHIN("acl.read_root_node_id", "own.read_root_node_id")}
    AND (acl.role = 'viewer' OR
      ${ROOT_WITHIN("COALESCE(acl.write_root_node_id, acl.read_root_node_id)", "COALESCE(own.write_root_node_id, own.read_root_node_id)")})`

/**
 * The memberships of a person's agents on Spaces neither she nor they own that her own membership does not cover
 * (`OWN_COVERS_AGENT_SQL`). The agents' principal rows must be locked.
 */
export async function pruneUncoveredAgentMemberships(g: GovernanceTx, person: string, agents: LockedPrincipals): Promise<number> {
  if (agents.length === 0) return 0
  const removed = (await g.tx.query<{ readonly principal_id: string; readonly space_id: string }>(
    `DELETE FROM space_acl AS acl
      USING collections AS space
      WHERE acl.tenant = $1 AND space.tenant = $1 AND space.id = acl.space_id
        AND acl.principal_id = ANY($2::text[]) AND acl.role <> 'owner'
        AND space.owner_principal_id IS DISTINCT FROM $3
        AND (space.owner_principal_id IS NULL OR space.owner_principal_id <> ALL($2::text[]))
        AND NOT EXISTS (
          SELECT 1 FROM space_acl AS own
           WHERE own.tenant = $1 AND own.space_id = acl.space_id AND own.principal_id = $3
             AND ${OWN_COVERS_AGENT_SQL})
      RETURNING acl.principal_id, acl.space_id`,
    [g.tenant, agents, person],
  )).rows.toSorted((a, b) => `${a.space_id}/${a.principal_id}`.localeCompare(`${b.space_id}/${b.principal_id}`))
  for (const row of removed) await auditGovernance(g, "acl.remove", "principal", row.principal_id, row.space_id)
  return removed.length
}
