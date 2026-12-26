import { z } from "zod"

import type { Queryable, Transaction } from "@mirabase/database"

import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { developerAccountRolesSql } from "../developer-api/account-state.js"
import type { DeveloperApiLimits } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { auditGovernanceAttempt, recordGovernanceEvent } from "../access/access-events.js"
import { continueGovernance, heldLocks, insertPrincipal, offboardPrincipal, PRINCIPAL_VIEW_COLUMNS } from "../governance/index.js"
import { assertPrincipalAuthority, assertTenantAdminReader, lockTenantAdmin, TENANT_ADMIN_ROLE, type ApiKeyPageQuery } from "./api-key-service.js"
import {
  AGENT_ROLE,
  CapabilitySchema,
  DEFAULT_AGENT_CAPABILITIES,
  managementKeyOf,
  type AuthContext,
  type Capability,
} from "../access/auth/index.js"
import { assertNotSpaceBoundKey } from "./delegation-bounds.js"
import { assertManagementReach } from "./management-key.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../requests/idempotency.js"
import { administeredSpacePredicate, removedPrincipalExpression } from "../access/space-access.js"
import { scopeEngine } from "../access/tenant-scope.js"
import { assertTenantResourceRoom } from "./usage-counters.js"

/**
 * `/v2/principals`. Only `human` and `agent` principals are created here. The `tenant_admin` tag is written only by
 * `developer-bootstrap`; otherwise one admin could create another admin not bound by its own capabilities.
 */
export const PrincipalViewSchema = z.object({
  id: z.string(),
  kind: z.enum(["human", "agent"]),
  roles: z.array(z.string()),
  capabilities: z.array(CapabilitySchema),
  // Defaults to null so that a response recorded in an idempotency ledger before the field existed still replays.
  display_name: z.string().nullable().default(null),
  created_at: z.string(),
  // Never in the idempotency ledger (`ledgerView`), so a replay of a create gets the default.
  removed: z.boolean().default(false),
}).strict()

export type PrincipalView = Readonly<z.infer<typeof PrincipalViewSchema>>

/** A Space a removed agent still owns, for whoever can hand it over (`readPrincipal`). */
export type OwnedSpace = { readonly id: string; readonly name: string; readonly is_default: boolean }

type PrincipalRow = {
  readonly id: string
  readonly roles: readonly string[]
  readonly capabilities: readonly Capability[]
  readonly display_name?: string | null
  readonly removed?: boolean
  readonly created_text: string
}

// The governance command's columns stay as they are (its statements are pinned); the view reads the rest beside them.
const PRINCIPAL_COLUMNS = `${PRINCIPAL_VIEW_COLUMNS}, display_name, ${removedPrincipalExpression("principals")} AS removed`

/** Longest display name, in code points, after trimming. */
export const PRINCIPAL_DISPLAY_NAME_MAX = 64

/**
 * A principal's display name: trimmed, 1–64 code points, no control or format characters (it is shown in other
 * agents' context and in logs of who changed what, so a line break or a direction override would forge structure).
 */
export const PrincipalDisplayNameSchema = z.string()
  .transform((value) => value.trim())
  .refine((value) => value.length > 0, "display_name must not be empty")
  .refine((value) => [...value].length <= PRINCIPAL_DISPLAY_NAME_MAX, `display_name must be at most ${PRINCIPAL_DISPLAY_NAME_MAX} characters`)
  .refine((value) => !/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\u2028\u2029]/u.test(value), "display_name must not contain control or format characters")

function principalView(row: PrincipalRow): PrincipalView {
  return {
    id: row.id,
    kind: row.roles.includes(AGENT_ROLE) ? "agent" : "human",
    roles: [...row.roles],
    capabilities: [...row.capabilities],
    display_name: row.display_name ?? null,
    created_at: row.created_text,
    removed: row.removed ?? false,
  }
}

/**
 * The response as the idempotency ledger keeps it. 0.11.8 refuses a stored response with a field it does not know, so a
 * retry that reached such an instance during a rolling upgrade, or after going back to it, would be a 500.
 */
function ledgerView(view: PrincipalView): PrincipalView {
  const { removed: _removed, ...recorded } = view
  return recorded as PrincipalView
}

function assertGrantable(capabilities: readonly string[], grantable: readonly string[]): void {
  if (capabilities.some((capability) => !grantable.includes(capability))) {
    throw new EngineError("forbidden", 403, "A principal's capabilities cannot exceed the caller's")
  }
}

export type CreatePrincipalInput = {
  readonly kind: "human" | "agent"
  readonly capabilities?: readonly Capability[]
  readonly displayName?: string
}

export async function createPrincipal(
  engine: Engine,
  auth: AuthContext,
  input: CreatePrincipalInput,
  idempotencyKey: string | undefined,
  limits: DeveloperApiLimits,
): Promise<PrincipalView> {
  const scoped = scopeEngine(engine, auth)
  const attempt = { action: "principal.create", resourceKind: "principal" } as const
  return auditGovernanceAttempt(scoped, auth, attempt, async () => {
    assertNotSpaceBoundKey(auth, "create a principal")
    if (managementKeyOf(auth) !== undefined && input.kind !== "agent") {
      throw new EngineError("forbidden", 403, "A management key creates AI agents only; invite a person in the console", "kind")
    }
    return scoped.db.transaction(async (tx) => {
      await guardTenantLifecycleWrite(tx, auth.tenant_id)
      const { grantable } = await lockTenantAdmin(tx, auth, "create principals")
      await assertManagementReach(tx, auth, undefined, "extend")
      const capabilities = [...new Set(input.capabilities ?? (input.kind === "agent" ? DEFAULT_AGENT_CAPABILITIES : []))]
      const decision = await beginOptionalIdempotentCommand(tx, {
        auth,
        key: idempotencyKey,
        operation: "v2:principal:create",
        // The name joins the ledger input only when given, so keys recorded before the field existed still match.
        input: {
          kind: input.kind,
          capabilities: capabilities.toSorted(),
          ...(input.displayName === undefined ? {} : { display_name: input.displayName }),
        },
        responseSchema: PrincipalViewSchema,
      })
      if (decision?.kind === "replay") return decision.body
      assertGrantable(capabilities, grantable)
      await assertTenantResourceRoom(tx, limits, auth.tenant_id, "principals")
      // Record the creator: a team Admin may manage only the agents and end users it created
      // (`assertPrincipalAuthority`).
      const inserted: PrincipalRow = await insertPrincipal(tx, {
        tenant: auth.tenant_id,
        roles: input.kind === "agent" ? [AGENT_ROLE] : ["member"],
        capabilities,
        createdBy: auth.principal_id,
      })
      const row = input.displayName === undefined ? inserted : await writeDisplayName(tx, auth.tenant_id, inserted.id, input.displayName)
      const view = principalView(row)
      await recordGovernanceEvent(tx, scoped, auth, { ...attempt, resourceId: view.id })
      await completeOptionalIdempotentCommand({ tx, decision, status: 201, body: ledgerView(view) })
      return view
    })
  })
}

/** Each field is optional; at least one is given (the route checks). `displayName: null` clears the name. */
export type UpdatePrincipalInput = {
  readonly capabilities?: readonly Capability[]
  readonly displayName?: string | null
}

async function writeDisplayName(tx: Transaction, tenant: string, principalId: string, displayName: string | null): Promise<PrincipalRow> {
  const row = (await tx.query<PrincipalRow>(
    `UPDATE principals SET display_name = $3, updated_at = now()
      WHERE tenant = $1 AND id = $2 RETURNING ${PRINCIPAL_COLUMNS}`,
    [tenant, principalId, displayName],
  )).rows[0]
  if (row === undefined) throw new EngineError("internal_error", 500, "principal update returned no row")
  return row
}

/**
 * Changes the capability ceiling of a principal, its display name, or both. Keys of the principal use the new intersection from the next request,
 * without touching key rows. The caller must cover both the current capabilities of the principal and the new set, as
 * for key revocation and rotation.
 */
export async function updatePrincipal(
  engine: Engine,
  auth: AuthContext,
  principalId: string,
  input: UpdatePrincipalInput,
  idempotencyKey: string | undefined,
): Promise<PrincipalView> {
  const scoped = scopeEngine(engine, auth)
  const attempt = { action: "principal.update", resourceKind: "principal", resourceId: principalId } as const
  return auditGovernanceAttempt(scoped, auth, attempt, async () => {
    assertNotSpaceBoundKey(auth, "update a principal")
    return scoped.db.transaction(async (tx) => {
      await guardTenantLifecycleWrite(tx, auth.tenant_id)
      const { grantable, target } = await lockTenantAdmin(tx, auth, "update principals", principalId, "FOR NO KEY UPDATE")
      await assertManagementReach(tx, auth, target, "extend")
      const capabilities = input.capabilities === undefined ? undefined : [...new Set(input.capabilities)]
      const decision = await beginOptionalIdempotentCommand(tx, {
        auth,
        key: idempotencyKey,
        operation: "v2:principal:update",
        input: {
          principal_id: principalId,
          ...(capabilities === undefined ? {} : { capabilities: capabilities.toSorted() }),
          ...(input.displayName === undefined ? {} : { display_name: input.displayName }),
        },
        responseSchema: PrincipalViewSchema,
      })
      if (decision?.kind === "replay") {
        const marked = await tx.query(`SELECT 1 FROM principals WHERE tenant = $1 AND id = $2 AND ${removedPrincipalExpression("principals")}`, [auth.tenant_id, principalId])
        return { ...decision.body, removed: marked.rows.length > 0 }
      }
      if (target === undefined) throw new EngineError("not_found", 404, "Principal not found", "principal_id")
      // A team Admin cannot change the capabilities of the Owner, other Admins or agents created by others; otherwise
      // it could clear the capabilities of the Owner.
      await assertPrincipalAuthority(tx, auth, target, "govern")
      if (capabilities !== undefined) assertGrantable(capabilities, grantable)
      // Reducing capabilities is also a governance write: a read-only key must not clear the capabilities of a
      // principal (including root), since nobody could add them back. Renaming is held to the same bar: a key that
      // could not change the principal's capabilities cannot change how other agents see it either.
      assertGrantable(target.capabilities, grantable)
      let row: PrincipalRow | undefined
      if (capabilities !== undefined) {
        // A removed agent that is given a capability works again.
        row = (await tx.query<PrincipalRow>(
          `UPDATE principals SET capabilities = $3::text[], updated_at = now(),
                  removed_at = CASE WHEN cardinality($3::text[]) > 0 THEN NULL ELSE removed_at END
            WHERE tenant = $1 AND id = $2 RETURNING ${PRINCIPAL_COLUMNS}`,
          [auth.tenant_id, principalId, capabilities],
        )).rows[0]
      }
      if (input.displayName !== undefined) row = await writeDisplayName(tx, auth.tenant_id, principalId, input.displayName)
      if (row === undefined) throw new EngineError("internal_error", 500, "principal update returned no row")
      const view = principalView(row)
      await recordGovernanceEvent(tx, scoped, auth, attempt)
      await completeOptionalIdempotentCommand({ tx, decision, status: 200, body: ledgerView(view) })
      return view
    })
  })
}

export const RemovedAgentSchema = z.object({
  id: z.string(),
  removed: z.literal(true),
  keys_revoked: z.number().int().nonnegative(),
  memberships_removed: z.number().int().nonnegative(),
  /** Spaces the agent owns. They stay as they are; transfer or delete them separately. */
  owned_spaces: z.number().int().nonnegative(),
}).strict()

export type RemovedAgent = Readonly<z.infer<typeof RemovedAgentSchema>>

/**
 * Takes everything away that lets an agent act (`offboardPrincipal`): its keys, memberships and capabilities. What it
 * wrote keeps its author, so the agent stays in the list, marked `removed`. Agents only: a person leaves through
 * the team page. Repeating it is harmless and answers the same.
 */
export async function removeAgent(engine: Engine, auth: AuthContext, principalId: string, idempotencyKey: string | undefined): Promise<RemovedAgent> {
  const scoped = scopeEngine(engine, auth)
  const attempt = { action: "principal.remove", resourceKind: "principal", resourceId: principalId } as const
  return auditGovernanceAttempt(scoped, auth, attempt, async () => {
    assertNotSpaceBoundKey(auth, "remove an agent")
    return scoped.db.transaction(async (tx) => {
      await guardTenantLifecycleWrite(tx, auth.tenant_id)
      const { grantable, target } = await lockTenantAdmin(tx, auth, "remove agents", principalId, "FOR NO KEY UPDATE")
      await assertManagementReach(tx, auth, target, "reduce")
      const decision = await beginOptionalIdempotentCommand(tx, {
        auth, key: idempotencyKey, operation: "v2:principal:remove", input: { principal_id: principalId }, responseSchema: RemovedAgentSchema,
      })
      if (decision?.kind === "replay") return decision.body
      if (target === undefined) throw new EngineError("not_found", 404, "Principal not found", "principal_id")
      if (!target.roles.includes(AGENT_ROLE) || target.roles.includes(TENANT_ADMIN_ROLE)) {
        throw new EngineError("forbidden", 403, "Only an AI agent can be removed here; a person is removed on the team page", "principal_id")
      }
      await assertPrincipalAuthority(tx, auth, target, "revoke")
      // The bar of key revocation: a key that could not grant what the agent has cannot take it away.
      if (managementKeyOf(auth) === undefined) assertGrantable(target.capabilities, grantable)
      // Locked by `lockTenantAdmin` above, FOR NO KEY UPDATE.
      const removed = await offboardPrincipal(
        continueGovernance(tx, auth.tenant_id, { engine: scoped, actor: auth }), heldLocks.principals([principalId]), principalId,
      )
      await tx.query("UPDATE principals SET removed_at = COALESCE(removed_at, now()) WHERE tenant = $1 AND id = $2", [auth.tenant_id, principalId])
      const owned = (await tx.query<{ readonly count: number }>(
        "SELECT count(*)::int AS count FROM collections WHERE tenant = $1 AND owner_principal_id = $2 AND state = 'active' AND deleted = FALSE",
        [auth.tenant_id, principalId],
      )).rows[0]?.count ?? 0
      const body: RemovedAgent = {
        id: principalId, removed: true, keys_revoked: removed.keys_revoked + removed.connections_revoked,
        memberships_removed: removed.memberships_removed, owned_spaces: owned,
      }
      await recordGovernanceEvent(tx, scoped, auth, {
        ...attempt, detail: { before: { capabilities: target.capabilities }, after: { capabilities: [] }, keys_revoked: body.keys_revoked, memberships_removed: body.memberships_removed },
      })
      await completeOptionalIdempotentCommand({ tx, decision, status: 200, body })
      return body
    })
  })
}

async function selectPrincipal(engine: Engine, auth: AuthContext, principalId: string): Promise<PrincipalView | undefined> {
  const row = (await scopeEngine(engine, auth).db.query<PrincipalRow>(
    `SELECT ${PRINCIPAL_COLUMNS} FROM principals WHERE tenant = $1 AND id = $2`,
    [auth.tenant_id, principalId],
  )).rows[0]
  return row === undefined ? undefined : principalView(row)
}

/** Of these principals, the people removed from the team: their account says so, not the principal row. */
async function removedPeople(db: Queryable, tenantId: string, principalIds: readonly string[]): Promise<ReadonlySet<string>> {
  if (principalIds.length === 0) return new Set()
  const accounts = await db.query<{ readonly principal_id: string; readonly status: string | null }>(developerAccountRolesSql(), [tenantId, principalIds])
  return new Set(accounts.rows.filter((row) => row.status === "removed").map((row) => row.principal_id))
}

/** Most Spaces `GET /v2/principals/{id}` names; handing some over shows the rest. */
const OWNED_SPACES_SHOWN = 100

/**
 * One principal. For a removed agent also the Spaces it still owns, when the caller can hand them to a person: a
 * management key, or the account's Owner in person (`administers`). Nobody else learns their names.
 */
export async function readPrincipal(
  engine: Engine, auth: AuthContext, principalId: string, administers: (tx: Transaction) => Promise<boolean>,
): Promise<PrincipalView & { readonly owned_spaces?: readonly OwnedSpace[] }> {
  assertTenantAdminReader(auth, "read principals")
  const view = await selectPrincipal(engine, auth, principalId)
  if (view === undefined) throw new EngineError("not_found", 404, "Principal not found", "principal_id")
  const db = scopeEngine(engine, auth).db
  if (!view.removed) return { ...view, removed: (await removedPeople(db, auth.tenant_id, [principalId])).has(principalId) }
  const managementKey = managementKeyOf(auth) !== undefined
  if (!managementKey && !await db.transaction(administers)) return view
  const owned = (await db.query<OwnedSpace>(
    `SELECT space.id, space.name, space.is_default FROM collections AS space
      WHERE space.tenant = $1 AND space.owner_principal_id = $2 AND space.state = 'active' AND space.deleted = FALSE
        AND ${administeredSpacePredicate("space", "$3", managementKey)}
      ORDER BY space.is_default DESC, space.created_at, space.id LIMIT ${OWNED_SPACES_SHOWN}`,
    [auth.tenant_id, principalId, auth.principal_id],
  )).rows
  return { ...view, owned_spaces: owned }
}

/** For `whoami`: callers read themselves and need no capability. */
export function readOwnPrincipal(engine: Engine, auth: AuthContext): Promise<PrincipalView | undefined> {
  return selectPrincipal(engine, auth, auth.principal_id)
}

export async function listPrincipals(engine: Engine, auth: AuthContext, query: ApiKeyPageQuery) {
  assertTenantAdminReader(auth, "read principals")
  const params: unknown[] = [auth.tenant_id]
  const cursor = query.cursor === undefined ? "" : ` AND id > $${params.push(query.cursor)}`
  const rows = (await scopeEngine(engine, auth).db.query<PrincipalRow>(
    `SELECT ${PRINCIPAL_COLUMNS} FROM principals
      WHERE tenant = $1${cursor} ORDER BY id LIMIT $${params.push(query.limit + 1)}`,
    params,
  )).rows
  const page = rows.slice(0, query.limit)
  const last = page.at(-1)
  const gone = await removedPeople(scopeEngine(engine, auth).db, auth.tenant_id, page.map((row) => row.id))
  return {
    data: page.map((row) => principalView(gone.has(row.id) ? { ...row, removed: true } : row)),
    ...(rows.length > query.limit && last !== undefined ? { next_cursor: last.id } : {}),
  }
}
