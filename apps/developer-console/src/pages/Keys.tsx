import { Fragment, useCallback, useEffect, useState } from "react"

import { edition } from "#edition"
import { isAwaitingApproval, managesTeam, type Api, type ApiKey, type IssuedKey, type Session, type Space } from "../api.ts"
import { useI18n, type Translate } from "../i18n.ts"
import { ActionsHeader, capabilityNames, ConfirmButton, ErrorNote, formatDate, formatDateTime, formatDay, ListFooter, PageHeader, Rich, useErrorText, usePagedList } from "../ui.tsx"
import { scopeLines } from "../metadata-scope.ts"
import { KeyForm, TokenReveal } from "./KeyPanels.tsx"
import { KeyDetail, statusOf } from "./KeyScope.tsx"

type Editing = { readonly kind: "closed" } | { readonly kind: "new" } | { readonly kind: "narrow"; readonly key: ApiKey }
type Revealed = { readonly issued: IssuedKey; readonly replaces?: ApiKey; readonly revokedOld?: boolean }

/** “最近使用”说成多久以前。服务端的精度是一分钟。 */
function usedAgo(value: string, t: Translate): string {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 60_000))
  if (minutes < 2) return t("keys.usedJustNow")
  if (minutes < 60) return t("keys.usedMinutes", { n: minutes })
  if (minutes < 60 * 24) return t("keys.usedHours", { n: Math.floor(minutes / 60) })
  return t("keys.usedDays", { n: Math.floor(minutes / (60 * 24)) })
}

async function allSpaces(api: Api): Promise<readonly Space[]> {
  const spaces: Space[] = []
  let cursor: string | undefined
  do {
    const page = await api.listSpaces(cursor)
    spaces.push(...page.data)
    cursor = page.next_cursor
  } while (cursor !== undefined)
  return spaces
}

/**
 * Key 的表格。只管显示：数据和动作都从外面给，所以测试能直接渲染它。
 * `rotatingId` 是正在等确认轮换的那把 Key。`locked`：一把新 Key 的明文还显示在页面上，
 * 这时会再生成明文的动作（收窄、轮换）都停用，免得把那段只显示一次的明文换掉。
 */
export function KeyTable({ keys, spaces = [], openId, rotatingId, locked = false, onOpen, onNarrow, onRotate, onRevoke, onRotateArmed }: {
  readonly keys: readonly ApiKey[]
  readonly spaces?: readonly Space[]
  readonly openId?: string | undefined
  readonly rotatingId?: string | undefined
  readonly locked?: boolean
  readonly onOpen: (id: string | undefined) => void
  readonly onNarrow: (key: ApiKey) => void
  readonly onRotate: (key: ApiKey) => Promise<void>
  readonly onRevoke: (key: ApiKey) => Promise<void>
  readonly onRotateArmed: (key: ApiKey, armed: boolean) => void
}) {
  const { t, language } = useI18n()
  return (
    <div className="table-wrap table-cards key-table">
      <table>
        <thead>
          <tr>
            <th>{t("common.name")}</th>
            <th>{t("keys.access")}</th>
            <th>{t("keys.status")}</th>
            <th className="col-created">{t("common.created")}</th>
            <ActionsHeader />
          </tr>
        </thead>
        <tbody>
          {keys.map((key) => {
            const status = statusOf(key)
            const open = openId === key.id
            // 轮换沿用范围：在等确认的那一刻说，跟在这一行下面。放进操作那一格会把它撑宽。
            const keepsScope = status === "active" && rotatingId === key.id && key.metadata_scope !== undefined
            return (
              <Fragment key={key.id}>
                <tr className={[status !== "active" ? "row-faded" : "", keepsScope || open ? "has-note" : ""].filter(Boolean).join(" ")}>
                  <td className="cell-title">
                    <button
                      type="button" className="key-open" id={`key-open-${key.id}`} aria-label={t("keys.open", { name: key.name })}
                      aria-expanded={open} aria-controls={open ? `key-detail-${key.id}` : undefined}
                      onClick={() => { onOpen(open ? undefined : key.id) }}
                    >
                      {key.name}
                    </button>
                    <code className="capability">{key.prefix}…</code>
                  </td>
                  <td className="cell-access" data-label={t("keys.access")}>
                    <div className="wraps">{capabilityNames(key.capabilities, language, t)}</div>
                    <div className="muted small">
                      {key.allowed_space_ids === undefined
                        ? t("keys.allSpaces")
                        : t("keys.spaces", { count: key.allowed_space_ids.length })}
                    </div>
                    {key.metadata_scope !== undefined && (
                      <>
                        {/* 范围可以有八个键、每个八个值：这一格最多放三行，放不下的截断，完整的在悬停提示和详情里。 */}
                        <div className="small scope-line" title={scopeLines(key.metadata_scope).join("\n")}>
                          <code>{scopeLines(key.metadata_scope).join("; ")}</code>
                        </div>
                        <div className="muted small wraps">{t("keys.scopeOnly")}</div>
                      </>
                    )}
                  </td>
                  <td className="cell-badge">
                    <span className={`badge badge-${status}`}>{t(`keys.${status}`)}</span>
                    {status === "active" && key.expires_at !== undefined && (
                      <div className="muted small">{t("keys.expires", { date: formatDay(key.expires_at, language) })}</div>
                    )}
                  </td>
                  <td className="nowrap col-created" data-label={t("common.created")}>
                    {formatDate(key.created_at, language)}
                    {/* 只说多久以前，准确时间在悬停提示和详情里。 */}
                    <div className="muted small" title={key.last_used_at === undefined ? undefined : formatDateTime(key.last_used_at, language)}>
                      {key.last_used_at === undefined ? t("keys.neverUsed") : usedAgo(key.last_used_at, t)}
                    </div>
                  </td>
                  <td className="actions">
                    {status === "active" && (
                      <span className="actions-row">
                        <button
                          type="button"
                          className="button button-quiet button-small"
                          disabled={locked}
                          onClick={() => { onNarrow(key) }}
                        >
                          {t("keys.narrow")}
                        </button>
                        <ConfirmButton
                          label={t("keys.rotate")} confirmLabel={t("keys.confirmRotate")} disabled={locked}
                          onConfirm={() => onRotate(key)}
                          onArmedChange={(armed) => { onRotateArmed(key, armed) }}
                        />
                        <ConfirmButton danger label={t("keys.revoke")} confirmLabel={t("common.confirmRevoke")} onConfirm={() => onRevoke(key)} />
                      </span>
                    )}
                  </td>
                </tr>
                {keepsScope && (
                  <tr className={open ? "row-note has-note" : "row-note"}><td colSpan={5}><div className="muted small" role="status">{t("keys.rotateKeepsScope")}</div></td></tr>
                )}
                {open && (
                  <tr className="row-detail">
                    <td colSpan={5}>
                      <KeyDetail
                        apiKey={key} spaces={spaces}
                        onClose={() => {
                          onOpen(undefined)
                          // 收起后焦点回到打开它的那个名称上。
                          document.getElementById(`key-open-${key.id}`)?.focus()
                        }}
                      />
                    </td>
                  </tr>
                )}
              </Fragment>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/**
 * API keys. Listing, issuing, rotating and revoking keys is an administrator's: for anyone else (a Member on Mirabase
 * Cloud, where the sidebar does not list this page; locally, a key that is narrowed or belongs to an agent) the page
 * says so and offers none of it, since the engine would refuse each request with 403.
 */
export function Keys({ api, session }: { readonly api: Api; readonly session: Session }) {
  const { t } = useI18n()
  if (!managesTeam(session)) {
    return (
      <>
        <PageHeader title={t("keys.title")} />
        <p className="note"><Rich text={t(edition.name === "local" ? "keys.adminOnly.local" : "keys.adminOnly")} /></p>
      </>
    )
  }
  return <ManagedKeys api={api} session={session} />
}

function ManagedKeys({ api, session }: { readonly api: Api; readonly session: Session }) {
  const { t } = useI18n()
  const errorText = useErrorText()
  const load = useCallback((cursor?: string) => api.listKeys(cursor), [api])
  const list = usePagedList(load)
  const [spaces, setSpaces] = useState<readonly Space[]>([])
  const [editing, setEditing] = useState<Editing>({ kind: "closed" })
  const [revealed, setRevealed] = useState<Revealed | undefined>(undefined)
  const [error, setError] = useState("")
  const [openId, setOpenId] = useState<string | undefined>(undefined)
  /** 正在等确认的那次轮换：带范围的 Key 在这时说明范围会沿用。 */
  const [rotatingId, setRotatingId] = useState<string | undefined>(undefined)

  useEffect(() => {
    allSpaces(api).then(setSpaces).catch((caught: unknown) => { setError(errorText(caught)) })
  }, [api, errorText])

  /** 做成了回 `true`；失败时把原因写在页面上，回 `false`。 */
  const act = async (action: () => Promise<void>): Promise<boolean> => {
    setError("")
    try {
      await action()
      list.reload()
      return true
    } catch (caught) {
      setError(errorText(caught))
      return false
    }
  }
  const rotate = async (key: ApiKey) => { await act(async () => { setRevealed({ issued: await api.rotateKey(key.id) }) }) }
  const revoke = async (key: ApiKey) => { await act(async () => { await api.revokeKey(key.id) }) }
  const created = (issued: IssuedKey) => {
    setRevealed(editing.kind === "narrow" ? { issued, replaces: editing.key } : { issued })
    setEditing({ kind: "closed" })
    list.reload()
  }

  return (
    <>
      <PageHeader
        title={t("keys.title")}
        subtitle={t("keys.subtitle")}
        action={editing.kind === "closed" && (
          // 明文还显示着的时候不开新表单：新建出来的 Key 会把页面上这段只显示一次的明文换掉。
          <button type="button" className="button button-primary" disabled={revealed !== undefined} onClick={() => { setEditing({ kind: "new" }) }}>{t("keys.new")}</button>
        )}
      />
      {/* Without accounts an agent gets a principal and a key of its own, limited to one Space (`edition/local.tsx`). */}
      {edition.name === "local" && <edition.AgentConnect api={api} session={session} allowKey onIssued={list.reload} />}
      {revealed !== undefined && (
        <TokenReveal issued={revealed.issued} awaitingApproval={isAwaitingApproval(session)}>
          <div className="row">
            <button type="button" className="button button-primary" onClick={() => { setRevealed(undefined) }}>{t("common.done")}</button>
            {revealed.replaces !== undefined && (
              <ConfirmButton
                danger
                label={t("keys.revokeOld")} confirmLabel={t("common.confirmRevoke")}
                onConfirm={async () => {
                  const old = revealed.replaces
                  if (old === undefined) return
                  const revoked = await act(async () => { await api.revokeKey(old.id) })
                  if (revoked) setRevealed({ issued: revealed.issued, revokedOld: true })
                }}
              />
            )}
            {revealed.revokedOld === true && <span className="muted small" role="status">{t("keys.revokedOld")}</span>}
          </div>
        </TokenReveal>
      )}
      {editing.kind !== "closed" && (
        <KeyForm
          api={api}
          principalId={session.principal_id}
          spaces={spaces}
          base={editing.kind === "narrow" ? editing.key : undefined}
          onCreated={created}
          onCancel={() => { setEditing({ kind: "closed" }) }}
        />
      )}
      <ErrorNote>{error}</ErrorNote>
      {list.items.length === 0 && !list.loading && list.error === "" && <p className="muted empty">{t("keys.empty")}</p>}
      {list.items.length > 0 && (
        <KeyTable
          keys={list.items}
          spaces={spaces}
          locked={revealed !== undefined || editing.kind !== "closed"}
          openId={openId}
          rotatingId={rotatingId}
          onOpen={setOpenId}
          onNarrow={(key) => { setEditing({ kind: "narrow", key }) }}
          onRotate={rotate}
          onRevoke={revoke}
          onRotateArmed={(key, armed) => { setRotatingId((current) => (armed ? key.id : current === key.id ? undefined : current)) }}
        />
      )}
      <ListFooter list={list} />
    </>
  )
}
