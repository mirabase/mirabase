/**
 * The file layer's history, as pure functions: one file's versions from its dossier (session-readable), and the Space's
 * most recent changes from the loaded Entries. `FileHistory.tsx` draws them.
 *
 * What a version tells today (`GET /v2/entries/{id}/dossier`, `stored_by.data`): when, which operation (`create`,
 * `update`, `revert`, `copy`, `merge`, `proposal_accept`), and, to a reader of request logs, which key and client.
 * Since 2026-12-04 a version also says how its bytes were written (`edit`): a partial edit (`PATCH files`) or a full
 * rewrite, and for a patch how many bytes changed. Older versions have no `edit`; the view then draws no mark.
 */
import type { DossierVersion } from "../knowledge-api.ts"
import type { Entry } from "../space-data.ts"

/** How a version was written; `bytes_changed` is removed plus added bytes against the previous version (patch only). */
export type VersionEdit = NonNullable<DossierVersion["edit"]>

export type HistoryVersion = DossierVersion

export type HistoryStep = {
  readonly version: HistoryVersion
  /** Who wrote it, as far as the reader may see: the key's name, else the client, else nothing. */
  readonly by?: string
  readonly client?: string
  /** `patch` and `rewrite` when the version says; `undefined` when it does not. */
  readonly write?: "patch" | "rewrite"
  /** Share of the file this version changed, 0 to 1, when the version says. */
  readonly changed?: number
}

/** The versions oldest first, each with what can honestly be said about it. */
export function historySteps(versions: readonly HistoryVersion[]): readonly HistoryStep[] {
  return [...versions].sort((a, b) => a.written_at.localeCompare(b.written_at)).map((version) => {
    // A first version is neither a partial edit nor a rewrite of anything: the operation (`create`, `copy`) says it all.
    const edit = version.edit?.kind === "create" ? undefined : version.edit
    const changed = edit?.bytes_changed !== undefined && edit.size_bytes !== undefined && edit.size_bytes > 0
      ? Math.min(1, edit.bytes_changed / edit.size_bytes) : undefined
    const client = version.client_name ?? version.client
    return {
      version,
      ...(version.key_name === undefined ? {} : { by: version.key_name }),
      ...(client === undefined ? {} : { client }),
      ...(edit === undefined || edit.kind === "create" ? {} : { write: edit.kind }),
      ...(changed === undefined ? {} : { changed }),
    }
  })
}

/** Whether any version says how it was written: without it the legend for partial edits is not shown. */
export function recordsWriteKind(versions: readonly HistoryVersion[]): boolean {
  return versions.some((version) => version.edit !== undefined && version.edit.kind !== "create")
}

export type RecentChange = { readonly entry: Entry; readonly at: string; readonly created: boolean }

/** The files written most recently, newest first. `created`: the current version is the first one (written at creation). */
export function recentChanges(entries: readonly Entry[], limit: number): readonly RecentChange[] {
  return entries
    .filter((entry) => entry.file !== null)
    .map((entry) => {
      const at = entry.file?.modified_at ?? entry.updated_at
      return { entry, at, created: at === entry.created_at }
    })
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, limit)
}
