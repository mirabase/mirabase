import { useCallback, useRef, useState, type FormEvent } from "react"

import { ConfirmPanel, NoticeBar, useCapabilities, type Notice } from "../actions.tsx"
import { managesTeam, type Api, type Session, type Space } from "../api.ts"
import { permissionsFor } from "../deletion.ts"
import { lookup, useI18n } from "../i18n.ts"
import { SpaceAccess } from "./SpaceAccess.tsx"
import { ActionsHeader, CopyButton, ErrorNote, formatDate, ListFooter, PageHeader, useErrorText, usePagedList } from "../ui.tsx"

export function Spaces({ api, session }: {
  readonly api: Api
  /** Whose console this is. Without it (a caller that only lists Spaces) the access action is not offered. */
  readonly session?: Pick<Session, "role"> | undefined
}) {
  const { t, language } = useI18n()
  const errorText = useErrorText()
  const load = useCallback((cursor?: string) => api.listSpaces(cursor), [api])
  const list = usePagedList(load)
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const capabilities = useCapabilities(api)
  const [deleting, setDeleting] = useState<{ readonly space: Space; readonly trigger: HTMLElement | null } | undefined>(undefined)
  const [deleteError, setDeleteError] = useState("")
  const [notice, setNotice] = useState<Notice | undefined>(undefined)
  // Who is in a Space and what they may do there (`SpaceAccess.tsx`): for those who administer the tenant. On
  // Mirabase Cloud that is the team's Owner and Admins; a Member does not see the action.
  const [access, setAccess] = useState<Space | undefined>(undefined)
  const managesAccess = session !== undefined && managesTeam(session)
  const closeNotice = useCallback(() => { setNotice(undefined) }, [])
  /** 删成功了：那一行要消失，焦点交给正文，不回到它的按钮。 */
  const removed = useRef(false)

  /** 删整个 Space：要输入它的名称才能确认，不可撤销。删掉之后焦点回到页面标题，那一行已经没了。 */
  const remove = async (space: Space) => {
    setDeleteError("")
    try {
      const result = await api.deleteSpace(space.id)
      removed.current = true
      setDeleting(undefined)
      list.reload()
      setNotice({ text: t("spaces.deleted", { name: space.name, n: result.entries }) })
    } catch (caught) {
      setDeleteError(errorText(caught))
    }
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError("")
    try {
      await api.createSpace(name.trim(), description.trim() === "" ? undefined : description.trim())
      setName("")
      setDescription("")
      setCreating(false)
      list.reload()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <PageHeader
        title={t("spaces.title")}
        subtitle={t("spaces.subtitle")}
        action={!creating && (
          <button type="button" className="button button-primary" onClick={() => { setCreating(true) }}>{t("spaces.new")}</button>
        )}
      />
      {creating && (
        <form className="panel stack" onSubmit={(event) => { void submit(event) }}>
          <h2>{t("spaces.new")}</h2>
          <label className="field">
            <span>{t("common.name")}</span>
            <input required autoFocus maxLength={512} value={name} onChange={(event) => { setName(event.target.value) }} />
          </label>
          <label className="field">
            <span>{t("spaces.description")}</span>
            <input maxLength={4096} value={description} onChange={(event) => { setDescription(event.target.value) }} />
          </label>
          <ErrorNote>{error}</ErrorNote>
          <div className="row">
            <button type="submit" className="button button-primary" disabled={busy || name.trim() === ""}>{t("spaces.create")}</button>
            <button type="button" className="button button-quiet" onClick={() => { setCreating(false) }}>{t("common.cancel")}</button>
          </div>
        </form>
      )}
      {deleting !== undefined && (
        <ConfirmPanel
          danger
          key={deleting.space.id}
          title={t("spaces.deleteTitle", { name: deleting.space.name })}
          confirmLabel={t("spaces.delete")}
          returnTo={() => (removed.current ? null : deleting.trigger)}
          typeToConfirm={deleting.space.name}
          typeLabel={t("spaces.typeName")}
          onCancel={() => { setDeleting(undefined) }}
          onConfirm={() => remove(deleting.space)}
        >
          <p>{t("spaces.deleteBody")}</p>
          <p><strong>{t("trash.irreversible")}</strong></p>
          <ErrorNote>{deleteError}</ErrorNote>
        </ConfirmPanel>
      )}
      {access !== undefined && (
        <SpaceAccess key={access.id} api={api} space={access} capabilities={capabilities} onClose={() => { setAccess(undefined) }} />
      )}
      {list.items.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t("common.name")}</th>
                <th>{t("spaces.id")}</th>
                <th>{t("spaces.role")}</th>
                <th>{t("common.created")}</th>
                <ActionsHeader />
              </tr>
            </thead>
            <tbody>
              {list.items.map((space) => (
                <tr key={space.id}>
                  <td>
                    <strong>{space.name}</strong>
                    {space.is_default && <span className="badge badge-active">{t("spaces.default")}</span>}
                    {/* 说明是用户写的，多长都有可能：让它折行，不然整张表被最长的那句撑宽，右边的列要横向滚动才看得见。 */}
                    {space.description !== undefined && <div className="muted small prose">{space.description}</div>}
                  </td>
                  <td className="id-cell"><code>{space.id}</code><CopyButton value={space.id} /></td>
                  <td>{lookup(language, `spaces.role.${space.access_role}`, space.access_role)}</td>
                  <td className="nowrap">{formatDate(space.created_at, language)}</td>
                  <td className="col-actions">
                    {(() => {
                      const reason = permissionsFor(capabilities, space).deleteSpace
                      return (
                        <>
                          {managesAccess && (
                            <button type="button" className="button button-small button-quiet" onClick={() => { setAccess(space) }}>{t("spaces.access")}</button>
                          )}
                          <button
                            type="button" className="button button-small button-quiet" disabled={reason !== undefined}
                            aria-describedby={reason === undefined ? undefined : `space-perm-${space.id}`}
                            onClick={(event) => { removed.current = false; setDeleteError(""); setDeleting({ space, trigger: event.currentTarget }) }}
                          >
                            {t("spaces.delete")}
                          </button>
                          {reason !== undefined && <div id={`space-perm-${space.id}`} className="muted small">{t(reason)}</div>}
                        </>
                      )
                    })()}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <ListFooter list={list} />
      <NoticeBar notice={notice} onClose={closeNotice} />
    </>
  )
}
