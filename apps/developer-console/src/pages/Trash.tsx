import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { ConfirmPanel, ProgressNote, type Notice } from "../actions.tsx"
import type { Api, Space, TrashedEntry } from "../api.ts"
import { forEachEntry, toggleSelection, type Permissions, type Progress } from "../deletion.ts"
import { useI18n } from "../i18n.ts"
import { formatBytes } from "../snippets.ts"
import { formatDateTime, useErrorText } from "../ui.tsx"

/** 废纸篓最多读这么多页（每页 100 条）。再多就说“至少”，清空废纸篓照样能一批批清完。 */
const TRASH_PAGES = 20

type Loaded = { readonly items: readonly TrashedEntry[]; readonly more: boolean }

type Pending = { readonly kind: "purge"; readonly ids: readonly string[] } | { readonly kind: "empty" }

function nameOf(entry: TrashedEntry): string {
  return entry.trash.path ?? entry.title
}

/**
 * 一个 Space 的废纸篓：删掉的文件和条目，写明原路径、删除时间、谁删的、多大。能恢复（单个或多选），能永久删除
 * （单个、多选或清空），永久删除先确认：说清楚几个、连同从中提炼的记忆、不可撤销，确认按钮写明动作。
 */
export function Trash({ api, space, permissions, notify, onChanged }: {
  readonly api: Api
  readonly space: Space
  readonly permissions: Permissions
  readonly notify: (notice: Notice) => void
  /** 恢复或永久删除之后，文件库要重新读。 */
  readonly onChanged: () => void
}) {
  const { t, language } = useI18n()
  const errorText = useErrorText()
  const [loaded, setLoaded] = useState<Loaded | undefined>(undefined)
  const [error, setError] = useState("")
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [pending, setPending] = useState<Pending | undefined>(undefined)
  const [running, setRunning] = useState<{ readonly label: "trash.restoring" | "trash.purging"; readonly progress: Progress } | undefined>(undefined)
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map())
  const [self, setSelf] = useState<string | undefined>(undefined)
  const anchor = useRef<string | undefined>(undefined)
  const trigger = useRef<HTMLElement | null>(null)

  const load = useCallback(async () => {
    setError("")
    try {
      const items: TrashedEntry[] = []
      let cursor: string | undefined
      let more = false
      for (let page = 0; page < TRASH_PAGES; page += 1) {
        const result = await api.listTrash(space.id, cursor)
        items.push(...result.data)
        cursor = result.next_cursor
        if (cursor === undefined) break
        more = page === TRASH_PAGES - 1
      }
      // 最近删的在前；同一次删除的按原路径排，一个目录里的文件挨在一起。
      items.sort((a, b) => Date.parse(b.trash.deleted_at) - Date.parse(a.trash.deleted_at) || nameOf(a).localeCompare(nameOf(b)))
      setLoaded({ items, more })
      setPicked(new Set())
    } catch (caught) {
      setError(errorText(caught))
    }
  }, [api, space.id, errorText])

  useEffect(() => { void load() }, [load])
  // 谁删的：主体 id 换成团队里的名字；读不到成员（不是团队、旧部署）时写缩短的 id。
  useEffect(() => {
    api.listMembers().then((page) => { setNames(new Map(page.data.map((member) => [member.principal_id, member.label]))) }, () => undefined)
    api.whoami().then((whoami) => { setSelf(whoami.principal.id) }, () => undefined)
  }, [api])

  const items = loaded?.items ?? []
  const order = items.map((entry) => entry.id)
  const pick = (id: string, range: boolean) => {
    setPicked(toggleSelection(picked, order, id, anchor.current, range))
    anchor.current = id
  }
  const allPicked = items.length > 0 && picked.size === items.length
  const who = (principal: string | undefined): string => {
    if (principal === undefined) return ""
    if (principal === self) return t("trash.you")
    return names.get(principal) ?? `${principal.slice(0, 12)}…`
  }
  const totalSize = useMemo(() => items.reduce((sum, entry) => sum + (entry.trash.size ?? 0), 0), [items])

  const restore = async (ids: readonly string[]) => {
    setRunning({ label: "trash.restoring", progress: { done: 0, total: ids.length } })
    const result = await forEachEntry(ids, (id) => api.restoreEntry(id), (progress) => { setRunning({ label: "trash.restoring", progress }) })
    setRunning(undefined)
    await load()
    onChanged()
    const first = result.failed[0]
    if (first === undefined) notify({ text: t("trash.restored", { n: result.done.length }) })
    else notify({ text: t("trash.restoreFailed", { done: result.done.length, failed: result.failed.length, error: errorText(first.error) }), tone: "error" })
  }

  const purge = async (current: Pending) => {
    setPending(undefined)
    if (current.kind === "purge") {
      setRunning({ label: "trash.purging", progress: { done: 0, total: current.ids.length } })
      const result = await forEachEntry(current.ids, (id) => api.purgeEntry(id), (progress) => { setRunning({ label: "trash.purging", progress }) })
      setRunning(undefined)
      await load()
      const first = result.failed[0]
      if (first === undefined) notify({ text: t("trash.purged", { n: result.done.length }) })
      else notify({ text: t("trash.purgeFailed", { done: result.done.length, failed: result.failed.length, error: errorText(first.error) }), tone: "error" })
      return
    }
    // 清空：每次最多 100 条，`has_more` 时接着清。
    const total = items.length
    let done = 0
    setRunning({ label: "trash.purging", progress: { done, total } })
    try {
      for (;;) {
        const receipt = await api.emptyTrash(space.id)
        done += receipt.purged.length
        setRunning({ label: "trash.purging", progress: { done: Math.min(done, Math.max(total, done)), total: Math.max(total, done) } })
        if (!receipt.has_more || receipt.purged.length === 0) break
      }
      notify({ text: t("trash.emptied", { n: done }) })
    } catch (caught) {
      notify({ text: t("trash.purgeFailed", { done, failed: Math.max(0, total - done), error: errorText(caught) }), tone: "error" })
    } finally {
      setRunning(undefined)
      await load()
    }
  }

  if (error !== "") {
    return (
      <div className="stack">
        <p className="note note-error" role="alert">{error}</p>
        <button type="button" className="button button-quiet" onClick={() => { void load() }}>{t("common.retry")}</button>
      </div>
    )
  }
  if (loaded === undefined) return <p className="muted board-empty" role="status">{t("common.loading")}</p>

  const ids = [...picked]
  const count = (n: number): string => (loaded.more ? `${String(n)}+` : String(n))
  const ask = (next: Pending) => {
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setPending(next)
  }
  const purgeCount = pending === undefined ? 0 : pending.kind === "purge" ? pending.ids.length : items.length
  const busy = running !== undefined

  return (
    <div className="trash-view">
      <div className="toolbar">
        {picked.size > 0
          ? (
            <>
              <span>{t("pick.count", { n: picked.size })}</span>
              <button type="button" className="button button-small button-quiet" disabled={busy || permissions.trash !== undefined} onClick={() => { void restore(ids) }}>
                {t("trash.restore")}
              </button>
              <button type="button" className="button button-small button-quiet" disabled={busy || permissions.purge !== undefined} onClick={() => { ask({ kind: "purge", ids }) }}>
                {t("trash.purge")}
              </button>
              <button type="button" className="button button-small button-quiet" onClick={() => { setPicked(new Set()) }}>{t("pick.clear")}</button>
            </>
          )
          : <span className="muted small">{items.length === 0 ? "" : t("trash.summary", { n: count(items.length), size: formatBytes(totalSize) })}</span>}
        <div className="toolbar-end">
          <button type="button" className="button button-small button-quiet" disabled={busy || items.length === 0 || permissions.purge !== undefined} onClick={() => { ask({ kind: "empty" }) }}>
            {t("trash.empty")}
          </button>
        </div>
        {(permissions.purge !== undefined || permissions.trash !== undefined) && items.length > 0 && (
          <p className="muted small trash-perm">{t(permissions.trash ?? permissions.purge ?? "perm.needManage")}</p>
        )}
      </div>
      {running !== undefined && (
        <ProgressNote label={t(running.label, { done: running.progress.done, total: running.progress.total })} done={running.progress.done} total={running.progress.total} />
      )}
      {pending !== undefined && (
        <ConfirmPanel
          danger
          title={pending.kind === "empty" ? t("trash.confirmEmpty", { n: count(purgeCount) }) : t("trash.confirmPurge", { n: purgeCount })}
          confirmLabel={pending.kind === "empty" ? t("trash.empty") : t("trash.purge")}
          returnTo={trigger.current}
          onCancel={() => { setPending(undefined) }}
          onConfirm={() => purge(pending)}
        >
          <p>{t("trash.confirmBody")}</p>
          <p><strong>{t("trash.irreversible")}</strong></p>
        </ConfirmPanel>
      )}
      {items.length === 0
        ? <p className="muted board-empty">{t("trash.emptyState")}</p>
        : (
          <div className="table-wrap">
            <table className="table table-pick">
              <thead>
                <tr>
                  <th className="col-pick">
                    <label className="pick-hit">
                      <input
                        type="checkbox" aria-label={t("pick.all")} checked={allPicked}
                        ref={(input) => { if (input !== null) input.indeterminate = picked.size > 0 && !allPicked }}
                        onChange={() => { setPicked(allPicked ? new Set() : new Set(order)) }}
                      />
                    </label>
                  </th>
                  <th>{t("trash.col.path")}</th>
                  <th className="col-time">{t("trash.col.deleted")}</th>
                  <th className="col-who">{t("trash.col.by")}</th>
                  <th className="num">{t("col.size")}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((entry) => (
                  <tr key={entry.id} className={picked.has(entry.id) ? "is-picked" : undefined} onClick={(event) => { pick(entry.id, event.shiftKey) }}>
                    <td className="col-pick" onClick={(event) => { event.stopPropagation() }}>
                      <label className="pick-hit">
                        <input
                          type="checkbox" checked={picked.has(entry.id)} aria-label={t("pick.file", { name: nameOf(entry) })}
                          onClick={(event) => { pick(entry.id, event.shiftKey) }} onChange={() => undefined}
                          onKeyDown={(event) => { if (event.key === " " && event.shiftKey) { event.preventDefault(); pick(entry.id, true) } }}
                        />
                      </label>
                    </td>
                    <td className="prose">{nameOf(entry)}</td>
                    <td className="small nowrap muted col-time">{formatDateTime(entry.trash.deleted_at, language)}</td>
                    <td className="small nowrap muted col-who">{who(entry.trash.deleted_by)}</td>
                    <td className="small nowrap num">{entry.trash.size === undefined ? "" : formatBytes(entry.trash.size)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      <p className="view-foot">{t("trash.foot")}</p>
    </div>
  )
}
