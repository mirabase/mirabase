import { z } from "zod"

import type { Transaction } from "@mirabase/database"

import { auditGovernanceAttempt, recordGovernanceEvent } from "../access/access-events.js"
import { unauthorized } from "../access/auth/errors.js"
import { isTenantRoot, lockLiveApiKey, managementKeyOf, type AuthContext, type LiveApiKey } from "../access/auth/index.js"
import { scopeEngine } from "../access/tenant-scope.js"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { API_KEY_VIEW_COLUMNS, continueGovernance, insertKey, lockKeys, lockPrincipals, revokeKey, type ApiKeyRow } from "../governance/index.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../requests/idempotency.js"
import { personalCredentialOf } from "./api-key-reveal.js"
import { assertExpiresWithinIssuer } from "./api-key-service.js"
import { assertNotSpaceBoundKey } from "./delegation-bounds.js"

/**
 * `/v2/management-keys`: the keys described in `management-key.ts`. Only the account's Owner creates, lists and revokes
 * them, signed in as a person; on a server where nobody can sign in, the operator's root key stands for the Owner
 * (`personalCredentialOf`). A management key cannot create or list others and may revoke only itself.
 *
 * The token is returned once. No sealed copy is kept, and there is no reveal and no rotation: a lost key is revoked and
 * a new one created.
 */

/** Live management keys one account may have. */
export const MANAGEMENT_KEYS_PER_ACCOUNT = 5

export const ManagementKeyViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  prefix: z.string(),
  /** Made for an AI agent: `/mcp` accepts it, and it cannot delete a Space, over MCP or REST. */
  agent_use: z.boolean(),
  expires_at: z.string().optional(),
  revoked_at: z.string().optional(),
  last_used_at: z.string().optional(),
  created_by: z.string(),
  created_at: z.string(),
  /** Live keys this management key issued. `revoke_issued_keys=true` revokes them with it. */
  issued_keys: z.number().int().nonnegative(),
}).strict()

export type ManagementKeyView = Readonly<z.infer<typeof ManagementKeyViewSchema>>

/** `token` is absent on an idempotent replay: the plaintext is not stored anywhere. */
export type ManagementKeyReceipt = ManagementKeyView & { readonly token?: string }

export type CreateManagementKeyInput = {
  readonly name: string
  readonly agentUse: boolean
  /** Passed to PostgreSQL as is; never parsed as a JS Date. */
  readonly expiresAt?: string
}

type ManagementKeyRow = ApiKeyRow & { readonly agent_use: boolean | null; readonly issued_keys: number }

const VIEW_COLUMNS = `${API_KEY_VIEW_COLUMNS}, agent_use, (
    SELECT count(*)::int FROM api_keys AS issued
     WHERE issued.tenant = api_keys.tenant AND issued.issued_by_key_id = api_keys.id AND issued.revoked_at IS NULL
       AND (issued.expires_at IS NULL OR issued.expires_at > clock_timestamp())) AS issued_keys`

function managementKeyView(row: ManagementKeyRow): ManagementKeyView {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    agent_use: row.agent_use === true,
    ...(row.expires_text === null ? {} : { expires_at: row.expires_text }),
    ...(row.revoked_text === null ? {} : { revoked_at: row.revoked_text }),
    ...(row.last_used_text === null ? {} : { last_used_at: row.last_used_text }),
    created_by: row.created_by,
    created_at: row.created_text,
    issued_keys: row.issued_keys,
  }
}

function forbidden(message: string): EngineError {
  return new EngineError("forbidden", 403, message)
}

/**
 * The caller is the Owner, signed in as a person. The Owner's principal row is locked first (it serializes creation, so
 * the limit holds), then the key the request was made with, if any.
 */
async function lockOwner(tx: Transaction, engine: Engine, auth: AuthContext, action: string): Promise<LiveApiKey | undefined> {
  assertNotSpaceBoundKey(auth, action)
  if (managementKeyOf(auth) !== undefined) throw forbidden(`A management key cannot ${action}`)
  if (auth.delegation !== undefined || auth.api_key?.oauth !== undefined) throw forbidden(`An MCP connection cannot ${action}`)
  const { rows } = await lockPrincipals(continueGovernance(tx, auth.tenant_id, { engine, actor: auth }), [auth.principal_id])
  const key = auth.api_key === undefined ? undefined : await lockLiveApiKey(tx, auth.tenant_id, auth.principal_id, auth.api_key.key_id)
  if (!await isTenantRoot(tx, auth.tenant_id, auth.principal_id)) throw forbidden(`Only the account Owner can ${action}`)
  if (await personalCredentialOf(tx, engine.env, auth) !== "person") {
    throw forbidden(`An API key cannot ${action}: sign in to the console as the Owner (on a server without sign-in, use the root key)`)
  }
  assertWholeKey(key, rows.get(auth.principal_id)?.capabilities, action)
  return key
}

/**
 * A management key hands out more than one capability, so the key it is created or revoked with holds all the Owner has:
 * a key that was issued for less, or narrowed (`narrowApiKey`), stays what it is. No key: the Owner signed in.
 */
function assertWholeKey(key: LiveApiKey | undefined, owned: readonly string[] | undefined, action: string): void {
  if (key === undefined) return
  if (owned === undefined || owned.some((capability) => !key.capabilities.some((held) => held === capability))) {
    throw forbidden(`An API key with fewer capabilities than its Owner cannot ${action}`)
  }
}

/** Expiry in the future; a key an AI agent may use always has one. */
async function assertExpiry(tx: Transaction, input: CreateManagementKeyInput): Promise<void> {
  if (input.expiresAt === undefined) {
    if (input.agentUse) throw new EngineError("validation_error", 422, "a management key made with agent_use needs expires_at", "expires_at")
    return
  }
  const invalid = () => new EngineError("validation_error", 422, "expires_at must be in the future", "expires_at")
  try {
    const row = (await tx.query<{ readonly future: boolean }>("SELECT $1::timestamptz > clock_timestamp() AS future", [input.expiresAt])).rows[0]
    if (row?.future !== true) throw invalid()
  } catch (error) {
    // A timestamp of valid shape that PostgreSQL rejects, such as an out-of-range offset.
    if (typeof error === "object" && error !== null && "code" in error && String(error.code).startsWith("2200")) throw invalid()
    throw error
  }
}

export async function createManagementKey(
  engine: Engine, auth: AuthContext, input: CreateManagementKeyInput, idempotencyKey: string | undefined,
): Promise<ManagementKeyReceipt> {
  const scoped = scopeEngine(engine, auth)
  const attempt = { action: "management_key.create", resourceKind: "api_key" } as const
  return auditGovernanceAttempt(scoped, auth, attempt, () => scoped.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, auth.tenant_id)
    const key = await lockOwner(tx, scoped, auth, "create a management key")
    const decision = await beginOptionalIdempotentCommand(tx, {
      auth, key: idempotencyKey, operation: "v2:management-key:create",
      input: { name: input.name, agent_use: input.agentUse, expires_at: input.expiresAt ?? null },
      responseSchema: ManagementKeyViewSchema,
    })
    if (decision?.kind === "replay") return decision.body
    await assertExpiry(tx, input)
    await assertExpiresWithinIssuer(tx, key, input.expiresAt)
    const live = (await tx.query<{ readonly count: number }>(
      `SELECT count(*)::int AS count FROM api_keys
        WHERE tenant = $1 AND management IS TRUE AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > clock_timestamp())`,
      [auth.tenant_id],
    )).rows[0]?.count ?? 0
    if (live >= MANAGEMENT_KEYS_PER_ACCOUNT) {
      throw new EngineError("management_key_limit_reached", 409, `An account has at most ${String(MANAGEMENT_KEYS_PER_ACCOUNT)} live management keys: revoke one you no longer use`)
    }
    const { row, token } = await insertKey(tx, {
      tenantId: auth.tenant_id, principalId: auth.principal_id, name: input.name, capabilities: [],
      ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
      createdBy: auth.principal_id, issuedByKeyId: auth.api_key?.key_id,
      credential: { kind: "management", agentUse: input.agentUse },
    })
    if (token === undefined) throw new EngineError("internal_error", 500, "a management key has a token")
    const view = managementKeyView({ ...row, agent_use: input.agentUse, issued_keys: 0 })
    await recordGovernanceEvent(tx, scoped, auth, {
      ...attempt, resourceId: view.id, detail: { after: { agent_use: view.agent_use, expires_at: view.expires_at ?? null } },
    })
    await completeOptionalIdempotentCommand({ tx, decision, status: 201, body: view })
    return { ...view, token }
  }))
}

/** Every management key of the account, newest first, revoked ones included. The Owner; a management key sees itself. */
export async function listManagementKeys(engine: Engine, auth: AuthContext): Promise<{ readonly data: readonly ManagementKeyView[] }> {
  const scoped = scopeEngine(engine, auth)
  assertNotSpaceBoundKey(auth, "read management keys")
  const own = managementKeyOf(auth) === undefined ? undefined : auth.api_key?.key_id
  if (own === undefined && !await isTenantRoot(scoped.db, auth.tenant_id, auth.principal_id)) {
    throw forbidden("Only the account Owner can read management keys")
  }
  // At most five are live. A hundred rows hold the recent history; the audit log holds all of it.
  const rows = (await scoped.db.query<ManagementKeyRow>(
    `SELECT ${VIEW_COLUMNS} FROM api_keys
      WHERE tenant = $1 AND management IS TRUE AND ($2::text IS NULL OR id = $2)
      ORDER BY revoked_at IS NOT NULL, created_at DESC, id DESC LIMIT 100`,
    [auth.tenant_id, own ?? null],
  )).rows
  return { data: rows.map(managementKeyView) }
}

export type RevokedManagementKey = ManagementKeyView & { readonly revoked_issued_keys: number }

/**
 * Revokes a management key, and with `revokeIssued` every live key it issued. Without it those keys keep working: they
 * belong to the team's agents, not to the management key. Revoking a revoked key again still revokes the issued ones.
 */
export async function revokeManagementKey(
  engine: Engine, auth: AuthContext, keyId: string, options: { readonly revokeIssued: boolean },
): Promise<RevokedManagementKey> {
  const scoped = scopeEngine(engine, auth)
  const attempt = { action: "management_key.revoke", resourceKind: "api_key", resourceId: keyId } as const
  return auditGovernanceAttempt(scoped, auth, attempt, () => scoped.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, auth.tenant_id)
    const g = continueGovernance(tx, auth.tenant_id, { engine: scoped, actor: auth })
    const itself = managementKeyOf(auth) !== undefined
    if (itself && auth.api_key?.key_id !== keyId) throw forbidden("A management key can revoke only itself")
    let owned: readonly string[] | undefined
    if (itself) {
      await lockPrincipals(g, [auth.principal_id])
      if (!await isTenantRoot(tx, auth.tenant_id, auth.principal_id)) throw unauthorized()
    } else {
      // Revoking is not held to a personal sign-in: an Owner's key with all of its capabilities may take a
      // management key away.
      assertNotSpaceBoundKey(auth, "revoke a management key")
      if (auth.delegation !== undefined || auth.api_key?.oauth !== undefined) throw forbidden("An MCP connection cannot revoke a management key")
      owned = (await lockPrincipals(g, [auth.principal_id])).rows.get(auth.principal_id)?.capabilities
      if (!await isTenantRoot(tx, auth.tenant_id, auth.principal_id)) throw forbidden("Only the account Owner can revoke a management key")
    }
    // Complete: issuing a key holds the Owner's principal row FOR SHARE until it commits, which the lock above waits for.
    const found = (await tx.query<{ readonly id: string }>(
      `SELECT id FROM api_keys WHERE tenant = $1
          AND ((id = $2 AND management IS TRUE) OR ($3::boolean AND issued_by_key_id = $2 AND revoked_at IS NULL))`,
      [auth.tenant_id, keyId, options.revokeIssued],
    )).rows.map((row) => row.id)
    if (!found.includes(keyId)) throw new EngineError("not_found", 404, "Management key not found", "key_id")
    // Every key at once in id order, the calling key included, so two revocations cannot wait on each other.
    const calling = auth.api_key?.key_id
    const locked = await lockKeys(g, [...new Set([...found, ...(calling === undefined ? [] : [calling])])].sort())
    if (calling !== undefined) {
      const key = await lockLiveApiKey(tx, auth.tenant_id, auth.principal_id, calling)
      if (!itself) assertWholeKey(key, owned, "revoke a management key")
    }
    const issued = found.filter((id) => id !== keyId)
    const revokedNow = (await tx.query<{ readonly id: string }>(
      "SELECT id FROM api_keys WHERE tenant = $1 AND id = ANY($2::text[]) AND revoked_at IS NULL", [auth.tenant_id, found],
    )).rows.map((row) => row.id)
    for (const id of issued) if (revokedNow.includes(id)) await revokeKey(g, locked, { id, managed: false }, "after_connection")
    if (revokedNow.includes(keyId)) {
      await revokeKey(g, locked, { id: keyId, managed: false }, "none")
      await recordGovernanceEvent(tx, scoped, auth, { ...attempt, detail: { revoked_issued_keys: issued.length } })
    }
    const row = (await tx.query<ManagementKeyRow>(
      `SELECT ${VIEW_COLUMNS} FROM api_keys WHERE tenant = $1 AND id = $2`, [auth.tenant_id, keyId],
    )).rows[0]
    if (row === undefined) throw new EngineError("internal_error", 500, "a revoked management key is still listed")
    return { ...managementKeyView(row), revoked_issued_keys: issued.length }
  }))
}
