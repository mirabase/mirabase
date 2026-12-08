import { useCallback, useEffect, useState } from "react"

import type { Notice } from "../actions.tsx"
import type { Api, ForgetRequest, Space } from "../api.ts"
import { useI18n } from "../i18n.ts"
import { formatDateTime, useErrorText } from "../ui.tsx"

/** 最多读这么多页（每页 100 条）。 */
const PAGES = 10

/**
 * 一个 Space 里因用户要求遗忘的条目：用户在对话里说“忘掉 X / 别再提 X”，生效后对应的记忆转为退役。每条请求列出它
 * 退役的记忆，一键撤销：记忆恢复生效，请求撤回，服务端记审计（`POST /v2/forget-requests/{id}/undo`）。
 */
export function Forgotten({ api, space, notify, onChanged }: {
  readonly api: Api
  readonly space: Space
  readonly notify: (notice: Notice) => void
  /** 撤销之后记忆列表要重新读。 */
  readonly onChanged: () => void
}) {
  const { t, language } = useI18n()
  const errorText = useErrorText()
  const [items, setItems] = useState<readonly ForgetRequest[] | undefined>(undefined)
  const [error, setError] = useState("")
  const [running, setRunning] = useState<string | undefined>(undefined)

  const load = useCallback(async () => {
    setError("")
    try {
      const all: ForgetRequest[] = []
      let cursor: string | undefined
      for (let page = 0; page < PAGES; page += 1) {
        const result = await api.listForgetRequests(space.id, cursor)
        all.push(...result.data)
        cursor = result.next_cursor
        if (cursor === undefined) break
      }
      setItems(all)
    } catch (caught) {
      setError(errorText(caught))
    }
  }, [api, space.id, errorText])

  useEffect(() => { void load() }, [load])

  const undo = async (request: ForgetRequest) => {
    setRunning(request.id)
    try {
      const receipt = await api.undoForgetRequest(request.id)
      notify({ text: t("forgotten.undone", { n: receipt.restored.length }) })
      onChanged()
    } catch (caught) {
      notify({ text: t("forgotten.undoFailed", { error: errorText(caught) }), tone: "error" })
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
  if (items === undefined) return <p className="muted board-empty" role="status">{t("common.loading")}</p>

  return (
    <div className="trash-view">
      {items.length === 0
        ? <p className="muted board-empty">{t("forgotten.emptyState")}</p>
        : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{t("forgotten.col.request")}</th>
                  <th>{t("forgotten.col.memories")}</th>
                  <th className="col-time">{t("forgotten.col.time")}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {items.map((request) => (
                  <tr key={request.id}>
                    <td className="prose">{request.text}</td>
                    <td className="prose">
                      {request.memories.length === 0
                        ? <span className="muted small">{t("forgotten.none")}</span>
                        : (
                          <ul className="plain-list">
                            {request.memories.map((memory) => <li key={memory.id}>{memory.text}</li>)}
                          </ul>
                        )}
                    </td>
                    <td className="small nowrap muted col-time">{formatDateTime(request.requested_at, language)}</td>
                    <td className="nowrap">
                      <button
                        type="button" className="button button-small button-quiet" disabled={running !== undefined}
                        onClick={() => { void undo(request) }}
                      >
                        {running === request.id ? t("forgotten.undoing") : t("forgotten.undo")}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      <p className="view-foot">{t("forgotten.foot")}</p>
    </div>
  )
}
