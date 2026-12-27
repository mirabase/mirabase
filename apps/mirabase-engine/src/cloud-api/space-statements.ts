// Space and membership statements. Shared by the `/v1` Space routes (`resources/space-routes.ts`) and the developer
// API (`resources/developer-space-routes.ts`).
import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import type { Queryable, Transaction } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { newId } from "../ids.js"
import { recordGovernanceEvent } from "../access/access-events.js"
import { isTenantRoot, lockLiveApiKey, managementKeyOf, type AuthContext } from "../access/auth/index.js"
import {
  administeredSpacePredicate, spaceAccessMode, spaceAccessPredicate, spaceAccessRoleExpression, type SpaceAccessRole,
} from "../access/space-access.js"
import { recheckApiKey } from "../access/tenant-scope.js"
import { continueGovernance, removeMembership } from "../governance/index.js"
import { effectiveWriteRoot, readMemberRoots } from "../paths/read-root.js"
import { outsideWriteRoot } from "../paths/write-root.js"

export type SpaceRow = {
  readonly id: string
  readonly name: string
  readonly description: string | null
  readonly is_default: boolean
  readonly access_role: SpaceAccessRole
  readonly state: "active" | "deleted"
  readonly revision: number
  readonly created_at: string | Date
  readonly updated_at: string | Date
}

/**
 * Which Spaces a statement matches. `visible`: those the caller can read (`spaceAccessPredicate`), for every ordinary
 * credential. `administered`: those the account's Owner administers (`administeredSpacePredicate`), for a management key
 * and only from the Space routes that ask for it by name; such a row says nothing about reading what is in the Space.
 */
export type SpaceReach = "visible" | "administered"

/** A management key administers; every other credential sees. Only the Space routes of `/v2` call this. */
export function spaceReachOf(auth: AuthContext): SpaceReach {
  return managementKeyOf(auth) === undefined ? "visible" : "administered"
}

function spaceReachPredicate(auth: AuthContext, principalPlaceholder: string, reach: SpaceReach): string {
  return reach === "administered"
    ? administeredSpacePredicate("space", principalPlaceholder, managementKeyOf(auth) !== undefined)
    : spaceAccessPredicate("space", principalPlaceholder, spaceAccessMode(auth))
}

/** Takes anything that can run a query: the engine, or `{ db: tx }` to read inside a caller's transaction. */
export async function readSpace(
  engine: { readonly db: Queryable }, auth: AuthContext, spaceId: string, reach: SpaceReach = "visible",
): Promise<SpaceRow | undefined> {
  const result = await engine.db.query<SpaceRow>(
    `SELECT space.id, space.name, space.description, space.is_default, space.state,
            space.revision, ${spaceAccessRoleExpression("space", "$3")} AS access_role,
            space.created_at, space.updated_at
       FROM collections AS space
      WHERE space.id = $1 AND space.tenant = $2 AND space.deleted = FALSE
        AND space.state = 'active' AND ${spaceReachPredicate(auth, "$3", reach)}`,
    [spaceId, auth.tenant_id, auth.principal_id],
  )
  return result.rows[0]
}

/**
 * Checks the key's narrowing against the row returned under FOR SHARE. This path accepts only the current owner and
 * does not go through `spaceAccessPredicate`, so without this check a narrowed key could change members of any Space
 * its owner has.
 */
export async function lockOwnedSpace(
  tx: Queryable,
  auth: AuthContext,
  spaceId: string,
): Promise<void> {
  const key = auth.api_key === undefined ? undefined
    : await lockLiveApiKey(tx, auth.tenant_id, auth.principal_id, auth.api_key.key_id)
  if (key?.allowed_space_ids != null && !key.allowed_space_ids.includes(spaceId)) {
    throw new EngineError("not_found", 404, "Space not found")
  }
  const result = await tx.query<{ readonly id: string }>(
    `SELECT id FROM collections
      WHERE tenant = $1 AND id = $2 AND owner_principal_id = $3
        AND state = 'active' AND deleted = FALSE
        AND COALESCE(metadata ->> 'account_memory', 'false') <> 'true'
      FOR UPDATE`,
    [auth.tenant_id, spaceId, auth.principal_id],
  )
  if (result.rows[0] === undefined) throw new EngineError("not_found", 404, "Space not found")
}

/**
 * `lockOwnedSpace` for a caller that administers the account (`assertAdministersAccount`): any Space it administers, not
 * only its own. Returns the Space's owner, which membership changes compare their target with.
 */
export async function lockAdministeredSpace(tx: Queryable, auth: AuthContext, spaceId: string): Promise<{ readonly owner: string | null }> {
  await recheckApiKey(tx, auth)
  if (!await isTenantRoot(tx, auth.tenant_id, auth.principal_id)) throw new EngineError("not_found", 404, "Space not found")
  const row = (await tx.query<{ readonly owner_principal_id: string | null }>(
    `SELECT space.owner_principal_id FROM collections AS space
      WHERE space.tenant = $1 AND space.id = $2 AND space.state = 'active' AND space.deleted = FALSE
        AND ${administeredSpacePredicate("space", "$3", managementKeyOf(auth) !== undefined)}
      FOR UPDATE OF space`,
    [auth.tenant_id, spaceId, auth.principal_id],
  )).rows[0]
  if (row === undefined) throw new EngineError("not_found", 404, "Space not found")
  return { owner: row.owner_principal_id }
}

/**
 * Agents must say which version they read before they replace a file in a new Space (`governance/policy.ts`); the owner
 * can turn it off. A Space from before keeps NULL, which is off.
 */
export async function insertSpace(
  tx: Transaction,
  auth: AuthContext,
  input: { readonly name: string; readonly description?: string | undefined },
  options: {
    /**
     * Makes this Space the default when the caller has none yet. Only `/v2` passes it: App principals get a default
     * Space at signup (`ensureDefaultSpaceRecord`), while a principal created by `POST /v2/principals` has no Space,
     * and the database requires exactly one default once any Space exists (migration 0043).
     */
    readonly defaultWhenFirst?: boolean
  } = {},
): Promise<SpaceRow> {
  await recheckApiKey(tx, auth)
  // Serializes concurrent creation of a principal's first Spaces; otherwise both see no default and the later commit
  // hits the unique index.
  if (options.defaultWhenFirst === true) await acquireAdvisoryXactLock(tx, ["space-owner-default", auth.tenant_id, auth.principal_id])
  const result = await tx.query<SpaceRow>(
    `INSERT INTO collections (
       id, tenant, name, description, metadata, owner_principal_id,
       require_if_match_for_agents, is_default, state, revision
     ) VALUES ($1, $2, $3, $4, '{}'::jsonb, $5, TRUE,
       $6::boolean AND NOT EXISTS (
         SELECT 1 FROM collections AS owned
          WHERE owned.tenant = $2 AND owned.owner_principal_id = $5 AND owned.is_default AND owned.state = 'active'),
       'active', 1)
     RETURNING id, name, description, is_default, state, revision,
               'owner'::text AS access_role, created_at, updated_at`,
    [newId("col"), auth.tenant_id, input.name, input.description ?? null, auth.principal_id, options.defaultWhenFirst === true],
  )
  const row = result.rows[0]
  if (row === undefined) throw new EngineError("internal_error", 500, "Space creation returned no row")
  return row
}

export async function updateVisibleSpace(
  tx: Transaction,
  auth: AuthContext,
  spaceId: string,
  input: { readonly name?: string | undefined; readonly description?: string | null | undefined },
  reach: SpaceReach = "visible",
): Promise<SpaceRow> {
  await recheckApiKey(tx, auth)
  // Lock the Space first, then read the ACL in a separate statement. Revocation locks the Space before deleting or
  // downgrading the ACL; checking the ACL in the same statement that waits for the lock would use the snapshot from
  // statement start, so a rename could succeed after the revocation committed.
  await tx.query(
    "SELECT space.id FROM collections AS space WHERE space.id = $1 AND space.tenant = $2 FOR UPDATE OF space",
    [spaceId, auth.tenant_id],
  )
  const current = await tx.query<SpaceRow>(
    `SELECT space.id, space.name, space.description, space.is_default, space.state,
            space.revision, ${spaceAccessRoleExpression("space", "$3")} AS access_role,
            space.created_at, space.updated_at
       FROM collections AS space
      WHERE space.id = $1 AND space.tenant = $2 AND space.deleted = FALSE
        AND space.state = 'active' AND ${spaceReachPredicate(auth, "$3", reach)}`,
    [spaceId, auth.tenant_id, auth.principal_id],
  )
  const visible = current.rows[0]
  if (visible === undefined) throw new EngineError("not_found", 404, "Space not found")
  if (reach === "visible" && visible.access_role === "viewer") {
    throw new EngineError("forbidden", 403, "Space role does not permit changes", "space_id")
  }
  // Name, description and `external_id` belong to the whole Space. A member confined to a directory (a write root, or a
  // read root alone) must not change them: clearing `external_id` makes the integrator's next `PUT ext:<id>` create a
  // new, empty Space. A management key administers the Space instead of being a member of it: a folder limit on its
  // Owner's own membership says nothing about it.
  if (reach === "visible" && effectiveWriteRoot(await readMemberRoots(tx, { tenantId: auth.tenant_id, spaceId }, auth.principal_id)) !== undefined) {
    throw outsideWriteRoot("space_id")
  }
  const result = await tx.query<SpaceRow>(
    `UPDATE collections
        SET name = COALESCE($1, name),
            description = CASE WHEN $2 THEN $3 ELSE description END,
            revision = revision + 1,
            updated_at = now()
      WHERE tenant = $4 AND id = $5
      RETURNING id, name, description, is_default, state, revision,
                $6::text AS access_role, created_at, updated_at`,
    [
      input.name ?? null,
      Object.hasOwn(input, "description"),
      input.description ?? null,
      auth.tenant_id,
      spaceId,
      visible.access_role,
    ],
  )
  const row = result.rows[0]
  if (row === undefined) throw new EngineError("internal_error", 500, "Space update returned no row")
  return row
}

/**
 * Precondition for membership changes: the caller is the current owner and the target is not the owner. With
 * `administers` (a management key, or the account's Owner signed in as a person) the caller may also change members of a
 * Space it administers; the target is then compared with the Space's owner, not with the caller, so the Owner can be
 * added to a colleague's Space and nobody can write a membership over its owner.
 */
export async function lockSpaceForMembershipChange(
  tx: Transaction,
  auth: AuthContext,
  spaceId: string,
  principalId: string,
  verb: "changed" | "removed",
  administers: () => Promise<boolean> = async () => false,
): Promise<void> {
  const owner = await lockSpaceToShare(tx, auth, spaceId, administers)
  if (String(principalId) === owner) {
    throw new EngineError(
      "owner_membership_immutable",
      409,
      `The Space owner membership cannot be ${verb}`,
      "principal_id",
    )
  }
}

/** Locks the Space as its owner, or else as an administrator of the account. Returns the principal that owns it. */
export async function lockSpaceToShare(tx: Transaction, auth: AuthContext, spaceId: string, administers: () => Promise<boolean>): Promise<string | null> {
  if (managementKeyOf(auth) === undefined) {
    try {
      await lockOwnedSpace(tx, auth, spaceId)
      return String(auth.principal_id)
    } catch (error) {
      if (!(error instanceof EngineError) || error.status !== 404 || !await administers()) throw error
    }
  }
  return (await lockAdministeredSpace(tx, auth, spaceId)).owner
}

export type SpaceMembershipRow = {
  readonly space_id: string
  readonly principal_id: string
  readonly role: "editor" | "viewer"
  readonly created_at: string | Date
  readonly updated_at: string | Date
}

export async function upsertSpaceMembership(
  tx: Transaction,
  engine: Engine,
  auth: AuthContext,
  input: { readonly spaceId: string; readonly principalId: string; readonly role: "editor" | "viewer" },
  /** `caller`: the caller records `acl.set` itself, once it knows every setting that changed (`/v2`). */
  audit: "here" | "caller" = "here",
): Promise<SpaceMembershipRow> {
  const { spaceId, principalId, role } = input
  const principal = await tx.query<{ readonly id: string }>(
    "SELECT id FROM principals WHERE tenant = $1 AND id = $2",
    [auth.tenant_id, principalId],
  )
  if (principal.rows[0] === undefined) throw new EngineError("not_found", 404, "principal not found")
  const result = await tx.query<SpaceMembershipRow>(
    `INSERT INTO space_acl (tenant, space_id, principal_id, role)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant, space_id, principal_id) DO UPDATE
       SET role = EXCLUDED.role, updated_at = now()
     RETURNING space_id, principal_id, role, created_at, updated_at`,
    [auth.tenant_id, spaceId, principalId, role],
  )
  const row = result.rows[0]
  if (row === undefined) throw new EngineError("internal_error", 500, "membership write returned no row")
  if (audit === "here") {
    await recordGovernanceEvent(tx, engine, auth, {
      action: "acl.set", resourceKind: "principal", resourceId: principalId, spaceId,
    })
  }
  return row
}

export async function deleteSpaceMembership(
  tx: Transaction,
  engine: Engine,
  auth: AuthContext,
  input: { readonly spaceId: string; readonly principalId: string },
  /** What the member had, for the audit row (`/v2`). */
  detail?: Readonly<Record<string, unknown>>,
): Promise<void> {
  const { spaceId, principalId } = input
  const removed = await removeMembership(continueGovernance(tx, auth.tenant_id, { engine, actor: auth }), spaceId, principalId, detail)
  if (!removed) throw new EngineError("not_found", 404, "membership not found")
}

/** Same SQL as `/v1`; `/v2` only changes the response shape. */
export async function listVisibleSpaces(
  engine: { readonly db: Queryable },
  auth: AuthContext,
  query: { readonly limit: number; readonly cursor?: string | undefined },
  reach: SpaceReach = "visible",
): Promise<{ readonly rows: readonly SpaceRow[]; readonly nextCursor?: string }> {
  const params: unknown[] = [auth.tenant_id, auth.principal_id]
  const cursorClause = query.cursor === undefined ? "" : ` AND space.id < $${params.push(query.cursor)}`
  params.push(query.limit + 1)
  const result = await engine.db.query<SpaceRow>(
    `SELECT space.id, space.name, space.description, space.is_default, space.state,
            space.revision, ${spaceAccessRoleExpression("space", "$2")} AS access_role,
            space.created_at, space.updated_at
       FROM collections AS space
      WHERE space.tenant = $1 AND space.deleted = FALSE AND space.state = 'active'
        AND ${spaceReachPredicate(auth, "$2", reach)}${cursorClause}
      ORDER BY space.id DESC LIMIT $${params.length}`,
    params,
  )
  const rows = result.rows.slice(0, query.limit)
  const last = rows.at(-1)
  return {
    rows,
    ...(result.rows.length > query.limit && last !== undefined ? { nextCursor: last.id } : {}),
  }
}
