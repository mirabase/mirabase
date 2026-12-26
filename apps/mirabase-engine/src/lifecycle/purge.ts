import type { Engine } from "../engine.js"
import { eraseEntryFromBranches } from "../branches/erase.js"
import { completeRelationalPurge, type PurgeLockOptions } from "./purge-relational.js"
import { preparePurge, purgeReleaseIdPrefix, releasePurgeBlobs } from "./purge-candidates.js"
import { purgeEntryProjections } from "./projection-cleanup.js"
import { releaseEntryObjects, releasePurgedOriginals } from "./release-objects.js"
import { completeAccountMemoryEntryPurge } from "../memory-store/deletion.js"

// The tenant is passed explicitly: the production caller is the worker's purge stage, where the tenant can only come
// from the job row (see ingest/job-row.ts). Reading it from the engine would look up the entry under the wrong tenant
// and report a missing reference.
export async function purgeEntryClosure(
  engine: Engine,
  tenant: string,
  entryId: string,
  options: { readonly tenantLifecycleFenceHeld?: boolean } & PurgeLockOptions = {},
): Promise<void> {
  const purge = await preparePurge(engine, tenant, entryId)
  const state = await engine.db.query<{ readonly phase: string }>(
    "SELECT phase FROM lifecycle_purges WHERE id = $1",
    [purge.id],
  )
  const phase = state.rows[0]?.phase
  if (phase === "completed") {
    await engine.db.transaction(async (tx) => {
      await completeAccountMemoryEntryPurge(tx, tenant, entryId)
      // Repairs tombstones left pending by a repeated purge so reconciliation does not requeue a purge every run.
      await tx.query(
        `UPDATE entries SET deletion_status = 'cleanup_completed', updated_at = now()
          WHERE tenant = $1 AND id = $2 AND deleted = TRUE AND deletion_status = 'cleanup_pending'`,
        [tenant, entryId],
      )
    })
    return
  }
  if (phase === "prepared" && !options.tenantLifecycleFenceHeld) {
    // The relational closure below deletes the outbox row, so the fenced provider delete and
    // zero-residue proof must finish while that authoritative projection version still exists.
    await purgeEntryProjections(engine, tenant, entryId)
  }
  // Snapshot objects must be released before the relational closure is deleted: afterwards nothing points at them.
  if (phase === "prepared") {
    // Skipped during tenant deletion: branch rows and bytes are removed in bulk by `stageTenantExternalCleanup` and the
    // catalog sweep.
    if (!options.tenantLifecycleFenceHeld) await eraseEntryFromBranches(engine, tenant, entryId, purgeReleaseIdPrefix(purge))
    await releaseEntryObjects(engine, tenant, entryId)
    await completeRelationalPurge(engine, purge, options)
  }
  // Originals are released only now. A file and its copy share the object, and purges of both can run at the same time:
  // while the capture rows exist, each would see the other's reference and both would keep the object forever. The
  // relational closure recorded what to release, so a retry after a crash resumes here, before the purge is completed.
  await releasePurgedOriginals(engine, purge)
  await releasePurgeBlobs(engine, purge)
  await engine.db.transaction((tx) => completeAccountMemoryEntryPurge(tx, tenant, entryId))
}
