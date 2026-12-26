import type { Queryable } from "@mirabase/database"

import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { withEngineTenant, type Engine } from "../engine.js"
import type { CaptureOriginRow } from "../entries/capture-origin.js"
import { requireExternalObjects } from "../entries/external-objects.js"
import { originStillReferenced } from "../entries/origin-references.js"
import { newId } from "../ids.js"
import { log } from "../observability/logger.js"
import type { ReleasedBlob } from "./store.js"

/**
 * Stores the bytes of a branch. `MIRABASE_CAPTURE_ORIGIN_STORE` decides where, the same switch as for small files on
 * main.
 *
 * Every write gets a new key; keys are not content-addressed. Released bytes are deleted asynchronously by
 * `sweepReleasedBlobs`; if the same content could come back under the same key, the sweep could delete bytes that were
 * just written. A key that is never reused cannot be referenced again once released. `heldBlob` avoids storing the same
 * content twice.
 *
 * Bytes are shared: a child branch references its parent's objects, a main file renamed in a branch references the main
 * capture, and a merged multipart object is also referenced by a capture. Always ask `blobStillReferenced` before
 * deleting; it checks rows in the referencing tables, not the shape of the key.
 */
export async function putBranchBlob(
  engine: Engine,
  input: { readonly branchId: string; readonly sha256: string; readonly body: Uint8Array; readonly mediaType: string },
): Promise<CaptureOriginRow> {
  const blobId = newId("blb")
  if (engine.captureOriginStore === "l0") {
    const key = `branches/${input.branchId}/${input.sha256}-${blobId}.bin`
    await engine.l0.put(key, input.body, { kind: "branch", branch_id: input.branchId })
    return { l0_path: key, object_ref: null }
  }
  const objectRef = await requireExternalObjects(engine).putObject({
    tenantId: engine.tenant, objectId: `branch-${input.branchId}-${blobId}`, body: input.body, mediaType: input.mediaType,
  })
  return { l0_path: null, object_ref: objectRef }
}

/**
 * The caller must delete its own rows first or exclude them with `exceptBranchId`. The check itself is the shared one
 * in `entries/origin-references.ts`.
 */
export async function blobStillReferenced(db: Queryable, tenantId: string, blob: CaptureOriginRow, exceptBranchId?: string): Promise<boolean> {
  return originStillReferenced(db, tenantId, blob, exceptBranchId === undefined ? {} : { exceptBranchId })
}

/** Idempotent: a missing blob counts as success, because the sweep and purge replay. */
export async function deleteBlob(engine: Pick<Engine, "l0" | "objects">, tenantId: string, blob: CaptureOriginRow): Promise<void> {
  if (blob.l0_path !== null) {
    await engine.l0.delete(blob.l0_path)
    return
  }
  if (blob.object_ref === null) return
  await requireExternalObjects(engine as Engine).deleteObject({ tenantId, objectRef: blob.object_ref })
}

/**
 * Deletes the bytes of a committed `branch_released_blobs` record, unless something still refers to them, and then the
 * record. The rows that led to the record are gone by then, so of two owners that let go of the same bytes at the same
 * time the later one finds no reference and deletes them. Locations are never reused, so once nothing refers to one no
 * new reference can appear; if something still does, only the record is removed and the owner of that reference deletes
 * the bytes later. Bytes go before the record: after a crash the record is still there and deleting bytes is idempotent.
 */
export async function reclaimReleasedBlob(engine: Engine, tenantId: string, blob: ReleasedBlob): Promise<void> {
  const { db } = withEngineTenant(engine, tenantId)
  if (!await blobStillReferenced(db, tenantId, blob)) await deleteBlob(engine, tenantId, blob)
  await db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, tenantId)
    await tx.query("DELETE FROM branch_released_blobs WHERE tenant = $1 AND id = $2", [tenantId, blob.id])
  })
}

/**
 * Removes bytes that a write stored but did not use. The key is new, so the reference check only guards against
 * re-entry. Errors are swallowed: this is a rollback path and the worst outcome is an orphan, as in
 * `discardPreparedVersion`.
 */
export async function discardBranchBlob(engine: Engine, blob: CaptureOriginRow): Promise<void> {
  try {
    if (await blobStillReferenced(engine.db, engine.tenant, blob)) return
    await deleteBlob(engine, engine.tenant, blob)
  } catch (error) {
    log.error("branch.discard_blob_failed", {}, error)
  }
}
