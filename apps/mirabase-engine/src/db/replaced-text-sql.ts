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

/** A pending reprocess still serves the same content. A pending edit can invalidate both a fact and its fallback passage. */
export const publishedSearchVersionSql = `(e.latest_version_id = e.current_version_id OR EXISTS (
  SELECT 1 FROM reprocess_requests rr WHERE rr.tenant = e.tenant AND rr.entry_id = e.id
    AND rr.source_version_id = e.current_version_id AND rr.target_version_id = e.latest_version_id
))`
