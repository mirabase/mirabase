import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import type { AuthContext } from "../access/auth/index.js"
import { recordGovernanceEvent } from "../access/access-events.js"
import { assertEntryWritable, recheckApiKey, scopeEngine } from "../access/tenant-scope.js"
import { isDreamRunId } from "../dreaming/runs-store.js"
import { entryWriteActor } from "../entries/authorized-entry-writes.js"
import { beginEntryWriteAuthority } from "../entries/entry-write-authority.js"
import { readWriteRoot } from "../paths/store.js"
import { assertEntryInWriteRoot } from "../paths/write-root.js"
import { CANCELLABLE_JOB_STAGES, cancelVersionProcessing } from "../processing/cancel-processing.js"
import { requestTreeJobCancel } from "../tree-jobs/store.js"
import type { DistillAvailability } from "./memory-processing.js"
import { readDeveloperJob } from "./resources/developer-entry.js"
import { spaceWriteTransaction } from "./space-write-transaction.js"
import { isTreeJobId } from "./tree-jobs/read.js"

/**
 * `POST /v2/jobs/{job_id}/cancel`: stops a job and returns it as `GET /v2/jobs/{job_id}` then reads it.
 *
 * Idempotent by construction: a job that already finished (including one cancelled before) is returned unchanged with
 * 200, so a retry after a lost response is safe without an `Idempotency-Key`.
 *
 * Visibility is the job read's (`readDeveloperJob`): a job the caller cannot read is 404, never 403. On top of it the
 * caller must be able to write what the job writes:
 *
 * - Processing job (`job_…`): the entry's Space role must allow content writes (403 for a viewer), and a member with a
 *   write root may only cancel jobs of entries inside it (403 `outside_write_root`). It works as `/v1` cancel
 *   (`processing/cancel-processing.ts`): queued stages of the version are cancelled, a running stage stops at its next
 *   check, and an unfinished version becomes failed with `error.code: cancelled`; `reprocess` restarts it. A version
 *   that already finished stays as it is, but its side stages still queued or running (summary, classification, memory,
 *   cues: the model calls after publish) are stopped the same way; the job then reads `succeeded` with `memory.state`
 *   `skipped` once a stopped memory step settles, and a side-stage job id reads `cancelled`. Maintenance stages (projection, cleanup, purge) are 409 `conflict`: stopping
 *   them would leave partial state.
 * - Tree job (`tjb_…`): visible to whoever started it and to the Space owner. Queued: failed with `cancelled` at once.
 *   Running: stops before its next chunk (`tree-jobs/store.ts`), so the response may still say `running`; poll the job.
 *   Chunks already done stay done, as when the job fails for another reason (a restore is undone with
 *   `delete_batch_id`, a copy by deleting the copies).
 * - Dream run (`drm_…`, dreaming on): 409 `conflict`. A run is short and its actions are undone with
 *   `POST /v2/memory/dreams/{id}/undo`.
 *
 * Locks: the job row (tree) or the version's job rows then the version (processing), in the order the workers commit
 * in; `lock_timeout` of the write transaction turns a long wait into 409 `space_busy` with `Retry-After`.
 */
export async function cancelDeveloperJob(
  engine: Engine,
  auth: AuthContext,
  jobId: string,
  distill: DistillAvailability,
  features: { readonly memoryDreaming: boolean },
) {
  const scoped = scopeEngine(engine, auth)
  const visible = await readDeveloperJob(scoped.db, auth, jobId, distill, features)
  if (visible === undefined) throw jobNotFound()
  if (features.memoryDreaming && isDreamRunId(jobId)) {
    throw new EngineError("conflict", 409, "a dream run cannot be cancelled; undo its actions instead", "job_id")
  }
  await spaceWriteTransaction(scoped, async (tx) => {
    // Visibility again inside the transaction: the job, its Space or the caller's access may have changed.
    if (await readDeveloperJob(tx, auth, jobId, distill, features) === undefined) throw jobNotFound()
    await recheckApiKey(tx, auth)
    if (isTreeJobId(jobId)) {
      const outcome = await requestTreeJobCancel(tx, auth.tenant_id, jobId)
      if (outcome === undefined) throw jobNotFound()
      if (outcome !== "finished") {
        const space = (await tx.query<{ readonly space_id: string }>("SELECT space_id FROM tree_jobs WHERE tenant = $1 AND id = $2", [auth.tenant_id, jobId])).rows[0]
        await recordGovernanceEvent(tx, scoped, auth, {
          action: "tree_job.cancel", resourceKind: "job", resourceId: jobId, ...(space === undefined ? {} : { spaceId: space.space_id }),
        })
      }
      return
    }
    const job = (await tx.query<{ readonly entry_id: string; readonly version_id: string; readonly stage: string }>(
      "SELECT entry_id, version_id, stage FROM jobs WHERE id = $1 AND tenant = $2",
      [jobId, auth.tenant_id],
    )).rows[0]
    if (job === undefined) throw jobNotFound()
    // Maintenance first: a purge job's Entry is already gone, and the caller could read the job above.
    if (!CANCELLABLE_JOB_STAGES.some((stage) => stage === job.stage)) {
      throw new EngineError("conflict", 409, `a ${job.stage} job is maintenance work and cannot be cancelled`, "job_id")
    }
    await assertEntryWritable(tx, auth, job.entry_id, { field: "job_id" })
    const entry = (await tx.query<{ readonly id: string; readonly memory_scope: string | null; readonly collection_id: string }>(
      "SELECT id, memory_scope, collection_id FROM entries WHERE tenant = $1 AND id = $2",
      [auth.tenant_id, job.entry_id],
    )).rows[0]
    if (entry === undefined) throw jobNotFound()
    // The write root, read without the Space lock: a worker committing this version may hold the Space next, and the
    // version's job rows are locked below in the worker's own order.
    const policy = await beginEntryWriteAuthority(tx, scoped, entryWriteActor(auth), "write")
    const scope = { tenantId: auth.tenant_id, spaceId: entry.collection_id }
    const writeRoot = await readWriteRoot(tx, scope, policy.actor.principalId)
    const agent = policy.actor.delegation?.grantId ?? policy.actor.entryDelegation?.grantId ?? policy.actor.agentPrincipalId
    await assertEntryInWriteRoot({ tx, ...scope, writeRoot, privateScope: agent === undefined ? undefined : `agent:${agent}` }, entry, "job_id")
    const cancellation = await cancelVersionProcessing(tx, {
      tenant: auth.tenant_id, entryId: job.entry_id, versionId: job.version_id, sideStagesOfFinished: true,
    })
    if (cancellation.outcome !== "already_finished") {
      await recordGovernanceEvent(tx, scoped, auth, {
        action: "job.cancel", resourceKind: "job", resourceId: jobId, spaceId: entry.collection_id,
      })
    }
  })
  const job = await readDeveloperJob(scoped.db, auth, jobId, distill, features)
  if (job === undefined) throw jobNotFound()
  return job
}

function jobNotFound(): EngineError {
  return new EngineError("not_found", 404, "job not found", "job_id")
}
