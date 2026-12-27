import { SYSTEM_ROOT_KEY, type ParsedPath } from "./normalize.js"

/**
 * What a public knowledge repository (`cloud-api/mcp/knowledge-repo-routes.ts`) serves: the files of its Space and
 * nothing else. The rule is stated here once and holds for what an identity with `published_files_only`
 * (`access/auth/model.ts`) reads: the listing (`listTree`), a file by path, the `path` of a search, and the entry
 * behind every passage (`entryReadScopeSql`). The tools of a repository take no `branch`, `snapshot` or `as_of`; the
 * listings of those do not apply it.
 *
 * - Nothing named `.mirabase` is published, nor anything below it. At the root of the Space it holds the generated
 *   memory files, the skills and the task records; below another folder it holds the task records of a member that is
 *   confined to that folder, so the rule holds at any depth.
 * - An entry without a path is not a file: conversations, memories, agent profiles, and text or web pages ingested
 *   without a path.
 *
 * Names are compared by `name_key`, so letter case, full-width letters and invisible characters cannot get around it.
 * The aliases must be constants from the call site.
 */
export function isPublishedPath(path: ParsedPath): boolean {
  return !path.keys.includes(SYSTEM_ROOT_KEY)
}

/**
 * The same for the row `node` of `path_nodes` in a listing of one Space; `tenant` and `space` are the parameters of
 * that listing. The reserved folders of the Space are looked up once. Looking up the ancestors of every node, as below,
 * gives the same rows, but the planner then expects so much work that it compiles the statement, which takes longer
 * than the listing itself (measured on 14,000 files: 500 ms instead of 10).
 */
export function nodeIsPublishedSql(node: string, tenant: string, space: string): string {
  return `(${node}.name_key <> '${SYSTEM_ROOT_KEY}' AND NOT (${node}.ancestor_ids && ARRAY(
    SELECT reserved.id FROM path_nodes AS reserved
     WHERE reserved.tenant = ${tenant} AND reserved.space_id = ${space} AND reserved.name_key = '${SYSTEM_ROOT_KEY}')))`
}

/**
 * Whether the entry `entry` (a row of `entries`) is a published file. Each folder above the file is read by primary key
 * in a scalar subquery (`NODE_PATH_SQL` explains why not a join); one that cannot be read counts as reserved.
 */
export function entryIsPublishedSql(entry: string): string {
  return `EXISTS (
    SELECT 1 FROM path_nodes AS published
     WHERE published.tenant = ${entry}.tenant AND published.entry_id = ${entry}.id AND published.name_key <> '${SYSTEM_ROOT_KEY}'
       AND NOT EXISTS (SELECT 1 FROM unnest(published.ancestor_ids) AS above(id)
                        WHERE COALESCE((SELECT folder.name_key FROM path_nodes AS folder
                                         WHERE folder.tenant = published.tenant AND folder.id = above.id), '${SYSTEM_ROOT_KEY}') = '${SYSTEM_ROOT_KEY}'))`
}
