/**
 * TRUE when the published version of an entry (`current_version_id`) holds text a newer write replaced, and processing
 * that write met a failure: it failed, or is being tried again (`versions.error` is set on both, `jobs/transitions.ts`).
 *
 * Between a write and its first publish, search serves the published version (docs/architecture.md). That lasts as long
 * as processing takes; after a failure it could last for days, and the text the user corrected or removed would be
 * served as current all that time. So retrieval leaves the entry's published text out until a newer version is
 * published. A newer version of the same original (a rename, a reprocess) replaces no text and changes nothing here.
 *
 * Every newer version counts, not only the latest: a third write on its first try must not bring back what the second
 * one, which failed, had replaced. Versions stored as `discarded` by older releases do not count (`ops/dropped-edits.ts`
 * finds them). `created_at` is when the write's transaction began, so of two writes at once the later one can carry the
 * earlier time; the version it was written over (`parent_version_ids`) settles that.
 *
 * `entry` is the alias of the `entries` row. The first comparison settles nearly every entry without a lookup.
 */
export function replacedTextSql(entry: string): string {
  return `(${entry}.latest_version_id IS DISTINCT FROM ${entry}.current_version_id AND EXISTS (
    SELECT 1 FROM versions served_version
      JOIN versions newer_version ON newer_version.entry_id = served_version.entry_id AND newer_version.id <> served_version.id
      LEFT JOIN captures served_capture ON served_capture.id = served_version.capture_id
      LEFT JOIN captures newer_capture ON newer_capture.id = newer_version.capture_id
     WHERE served_version.id = ${entry}.current_version_id
       AND (newer_version.id = ${entry}.latest_version_id OR newer_version.created_at > served_version.created_at
            OR served_version.id = ANY(newer_version.parent_version_ids))
       AND newer_version.error IS NOT NULL
       AND newer_version.status IN ('accepted', 'processing', 'indexed', 'failed')
       AND newer_version.index_state <> 'held'
       AND (served_capture.l0_path, served_capture.object_ref) IS DISTINCT FROM (newer_capture.l0_path, newer_capture.object_ref)))`
}

/** Reprocessing copies the capture reference without setting original_sha256 on the new version. */
function originalHashSql(entry: string, version: string): string {
  return `COALESCE(${version}.original_sha256, (
    SELECT a.content_hash FROM artifacts a
     WHERE a.tenant = ${entry}.tenant AND a.version_id = ${version}.id AND a.entry_id = ${version}.entry_id
       AND a.source_table = 'captures' AND a.source_id = ${version}.capture_id AND a.kind = 'capture'
     ORDER BY a.created_at DESC LIMIT 1))`
}

/**
 * A published file can still be the current search result while an edit is indexing. Check whether the new file
 * has different bytes. Held versions, reprocessing the same original and unknown hashes do not count.
 * The aliases name the entry and the published version being cited.
 */
export function pendingFileEditSql(entry: string, version: string): string {
  return `(${entry}.source_type = 'file' AND ${version}.id <> ${entry}.latest_version_id AND EXISTS (
    SELECT 1 FROM versions pending
     WHERE pending.id = ${entry}.latest_version_id AND pending.entry_id = ${entry}.id
       AND pending.status IN ('accepted', 'processing', 'indexed') AND pending.index_state <> 'held'
       AND ${originalHashSql(entry, "pending")} <> ${originalHashSql(entry, version)}))`
}
