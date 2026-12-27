import type { Queryable } from "@mirabase/database"
import { hasCapability, type AuthContext } from "../access/auth/index.js"
import { spaceAccessMode, spaceAccessPredicate, spaceAccessRoleExpression, type SpaceAccessRole } from "../access/space-access.js"

/**
 * The names of Spaces a request reads, by id. `spaceIds` are Spaces the caller was already found to see
 * (`resolveCloudSpaceScope`); this decides nothing about access.
 *
 * Retrieval names the Space of a result only when it reads more than one: with a single Space there is nothing to tell
 * apart, so nothing is read here and the result is unchanged.
 */
export async function readSpaceNames(queryable: Queryable, tenant: string, spaceIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
  if (spaceIds.length < 2) return new Map()
  const { rows } = await queryable.query<{ readonly id: string; readonly name: string }>(
    "SELECT id, name FROM collections WHERE tenant = $1 AND id = ANY($2::text[])",
    [tenant, spaceIds],
  )
  return new Map(rows.map((row) => [row.id, row.name]))
}

/** A Space the caller can see, as an agent has to know it: what to call it, whose it is, and whether to write there. */
export type VisibleSpace = {
  readonly id: string
  readonly name: string
  /**
   * The caller's own Space: their default Space, and they own it. `is_default` alone does not say so, because it is the
   * owner's mark: a colleague's default Space that is shared with the caller carries it too.
   */
  readonly own: boolean
  /** The caller's own Space that others have been let into: `own` alone would read as private. Set only when it is so. */
  readonly shared?: true
  readonly access_role: SpaceAccessRole
}

/** Whether anyone but the caller has been let into a Space. The arguments are SQL constants, never request input. */
function sharedWithOthersSql(tenant: string, spaceId: string, principalPlaceholder: string): string {
  return `EXISTS (SELECT 1 FROM space_acl AS others WHERE others.tenant = ${tenant} AND others.space_id = ${spaceId} AND others.principal_id <> ${principalPlaceholder})`
}

export async function isSharedWithOthers(queryable: Queryable, auth: AuthContext, spaceId: string): Promise<boolean> {
  const { rows } = await queryable.query<{ readonly shared: boolean }>(`SELECT ${sharedWithOthersSql("$1", "$2", "$3")} AS shared`, [auth.tenant_id, spaceId, auth.principal_id])
  return rows[0]?.shared === true
}

export type VisibleSpaces = { readonly spaces: readonly VisibleSpace[]; readonly total: number }

/**
 * The Spaces the caller can see, at most `limit`, and how many there are: the own one first, then those they can write
 * in, then those they can only read, each group by name. `writable` keeps the first two groups. Who sees what is decided
 * by `spaceAccessPredicate`, as everywhere.
 */
export async function listVisibleSpaces(
  queryable: Queryable, auth: AuthContext, options: { readonly limit: number; readonly writable?: boolean },
): Promise<VisibleSpaces> {
  const { rows } = await queryable.query<Omit<VisibleSpace, "shared"> & { readonly shared: boolean; readonly total: number }>(
    `WITH visible AS (
       SELECT l.id, l.tenant, l.name, ${spaceAccessRoleExpression("l", "$2")} AS access_role, l.is_default
         FROM collections AS l
        WHERE l.tenant = $1 AND l.deleted = FALSE AND l.state = 'active'
          AND ${spaceAccessPredicate("l", "$2", spaceAccessMode(auth))}
     )
     SELECT id, name, access_role, (is_default AND access_role = 'owner') AS own,
            (is_default AND access_role = 'owner' AND ${sharedWithOthersSql("visible.tenant", "visible.id", "$2")}) AS shared, (count(*) OVER ())::int AS total
       FROM visible
      WHERE NOT $4::boolean OR access_role IN ('owner', 'editor')
      ORDER BY (is_default AND access_role = 'owner') DESC, (access_role IN ('owner', 'editor')) DESC, lower(name), id
      LIMIT $3`,
    [auth.tenant_id, auth.principal_id, options.limit, options.writable === true],
  )
  return {
    spaces: rows.map(({ id, name, own, shared, access_role }) => ({ id, name, own, ...(shared ? { shared } : {}), access_role })),
    total: rows[0]?.total ?? 0,
  }
}

/** Those of them the caller can write in: a key without `knowledge:write` writes nowhere, whatever its owner may do. */
export async function listWritableSpaces(queryable: Queryable, auth: AuthContext, limit: number): Promise<VisibleSpaces> {
  if (!hasCapability(auth, "knowledge:write")) return { spaces: [], total: 0 }
  return listVisibleSpaces(queryable, auth, { limit, writable: true })
}
