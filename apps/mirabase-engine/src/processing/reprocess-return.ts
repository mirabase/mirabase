import type { Transaction } from "@mirabase/database"
import { recordChange } from "../change-feed/feed.js"

/**
 * After the target version of a reprocess is cancelled, the entry points at the version it was made from again: both
 * hold the same original, so no text changes. Any other cancelled version is a write of its own and stays the latest
 * one; the text before it never comes back because its processing was stopped.
 */
export async function returnToReprocessSource(
  tx: Transaction,
  input: { readonly tenant: string; readonly entryId: string; readonly versionId: string },
): Promise<void> {
  const returned = await tx.query<{ readonly latest_version_id: string }>(
    `UPDATE entries e SET latest_version_id = request.source_version_id, updated_at = now()
       FROM reprocess_requests request
      WHERE e.id = $1 AND e.tenant = $2 AND e.latest_version_id = $3
        AND request.tenant = e.tenant AND request.entry_id = e.id AND request.target_version_id = $3
        AND request.source_version_id = e.current_version_id
      RETURNING e.latest_version_id`,
    [input.entryId, input.tenant, input.versionId],
  )
  const row = returned.rows[0]
  // A sync client may already hold the cancelled version.
  if (row !== undefined) recordChange(tx, { entryId: input.entryId, op: "update", versionId: row.latest_version_id })
}
