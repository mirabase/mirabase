import { z } from "zod"

import type { Transaction } from "@mirabase/database"

import { AGENT_ROLE, type AuthContext } from "../access/auth/index.js"
import { removedPrincipalExpression } from "../access/space-access.js"
import { scopeEngine } from "../access/tenant-scope.js"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { developerAccountRolesSql } from "../developer-api/account-state.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { continueGovernance, ensureDefaultSpace, heldLocks, lockPrincipals, transferSpaceOwnership } from "../governance/index.js"
import { cloudInputString } from "../requests/cloud-input-string.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../requests/idempotency.js"
import { withSpaceWriteSlot, type DeveloperLimiter } from "./developer-limits.js"
import { lockSpaceToShare } from "./space-statements.js"
import { spaceWriteTransaction } from "./space-write-transaction.js"

/**
 * `POST /v2/spaces/{space_id}/transfer`: another person of the account becomes the owner of a Space. The previous owner
 * loses the owner role and with it the access; add them as a member to keep it. Members and content stay as they are.
 *
 * The caller is the Space's owner, or administers the account (a management key; the account's Owner signed in as a
 * person). A default Space is a person's or an agent's own and is not handed over, except that of a removed AI agent:
 * it arrives as an ordinary Space. Neither is a Space handed to somebody who has no
 * default Space yet: the first Space a person owns becomes their default one, which would turn a shared Space into a
 * personal one (`transferSpaceOwnership`).
 */
export const SpaceTransferRequestSchema = z.object({ actor_id: cloudInputString(256, "trim", "nonempty") }).strict()

export const SpaceTransferReceiptSchema = z.object({
  space_id: z.string(),
  owner_id: z.string(),
  previous_owner_id: z.string().optional(),
}).strict()

export type SpaceTransferReceipt = Readonly<z.infer<typeof SpaceTransferReceiptSchema>>

export async function transferSpaceCommand(
  engine: Engine,
  auth: AuthContext,
  limiter: DeveloperLimiter,
  command: {
    readonly spaceId: string
    readonly to: string
    readonly idempotencyKey: string | undefined
    readonly administers: (tx: Transaction) => Promise<boolean>
  },
): Promise<SpaceTransferReceipt> {
  const { spaceId, to } = command
  const scoped = scopeEngine(engine, auth)
  return withSpaceWriteSlot(limiter, auth, spaceId, () => spaceWriteTransaction(scoped, async (tx) => {
    await guardTenantLifecycleWrite(tx, auth.tenant_id)
    // Before the ownership check: after the first success the caller may no longer reach the Space, and a retry with the
    // same key gets the first receipt.
    const decision = await beginOptionalIdempotentCommand(tx, {
      auth, key: command.idempotencyKey, operation: "v2:space:transfer", input: { space_id: spaceId, actor_id: to },
      responseSchema: SpaceTransferReceiptSchema,
    })
    if (decision?.kind === "replay") return decision.body
    const g = continueGovernance(tx, auth.tenant_id, { engine: scoped, actor: auth })
    // Read without a lock so the principals can be locked together, in id order, before the key and the Space. The owner
    // is read again under the Space lock.
    const expected = (await tx.query<{ readonly owner_principal_id: string | null }>(
      "SELECT owner_principal_id FROM collections WHERE tenant = $1 AND id = $2", [auth.tenant_id, spaceId],
    )).rows[0]?.owner_principal_id ?? undefined
    const { rows: principals } = await lockPrincipals(g, [auth.principal_id, to, ...(expected === undefined ? [] : [expected])])
    const owner = await lockSpaceToShare(tx, auth, spaceId, () => command.administers(tx))
    if (owner !== (expected ?? null)) throw new EngineError("conflict", 409, "the Space changed its owner at the same time; try again", undefined, true)
    const space = (await tx.query<{ readonly is_default: boolean; readonly state: string }>(
      "SELECT is_default, state FROM collections WHERE tenant = $1 AND id = $2", [auth.tenant_id, spaceId],
    )).rows[0]
    if (space === undefined) throw new EngineError("not_found", 404, "Space not found", "space_id")
    if (space.is_default && !await isRemovedAgent(tx, auth.tenant_id, owner)) throw new EngineError("default_space_protected", 409, "The default Space is personal and cannot be handed over", "space_id")
    const heir = principals.get(to)
    if (heir === undefined || await isRemovedAccount(tx, auth.tenant_id, to)) throw new EngineError("not_found", 404, "principal not found", "actor_id")
    if (heir.roles.includes(AGENT_ROLE)) {
      throw new EngineError("validation_error", 422, "a Space is owned by a person: add an AI agent as a member instead", "actor_id")
    }
    const body: SpaceTransferReceipt = { space_id: spaceId, owner_id: to, ...(owner === null ? {} : { previous_owner_id: owner }) }
    if (owner !== to) {
      const heirHasDefault = (await tx.query(
        "SELECT 1 FROM collections WHERE tenant = $1 AND owner_principal_id = $2 AND is_default AND state = 'active'", [auth.tenant_id, to],
      )).rows.length > 0
      if (!heirHasDefault) {
        throw new EngineError("personal_space_required", 409, "The new owner has no Space of their own yet, so this one would become their personal Space: ask them to open the console or create a Space first", "actor_id")
      }
      // Locked by `lockSpaceToShare` above, FOR UPDATE.
      await transferSpaceOwnership(g, heldLocks.spaces([spaceId]), [{ id: spaceId, is_default: space.is_default, state: space.state }], { from: owner ?? to, to })
      // A removed agent may own more Spaces: the oldest takes the place of the one that left.
      if (space.is_default && owner !== null) await ensureDefaultSpace(g, owner)
    }
    await completeOptionalIdempotentCommand({ tx, decision, status: 200, body })
    return body
  }))
}

/** The owner row is locked by the caller, so a removal or a return to work at the same time is seen. */
async function isRemovedAgent(tx: Transaction, tenantId: string, principalId: string | null): Promise<boolean> {
  return (await tx.query(
    `SELECT 1 FROM principals WHERE tenant = $1 AND id = $2 AND ${removedPrincipalExpression("principals")} AND $3 = ANY(roles)`, [tenantId, principalId, AGENT_ROLE],
  )).rows.length > 0
}

/** A person removed from the team keeps a principal row for authorship and must not receive a Space. */
async function isRemovedAccount(tx: Transaction, tenantId: string, principalId: string): Promise<boolean> {
  return (await tx.query<{ readonly principal_id: string; readonly status: string }>(
    developerAccountRolesSql(), [tenantId, [principalId]],
  )).rows.some((row) => row.principal_id === principalId && row.status === "removed")
}
