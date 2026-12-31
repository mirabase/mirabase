/**
 * "Management keys", under the list of the Agents page, for the Owner: the live ones with their end, a form for a new one,
 * and the question whether the API keys it issued go with it. They are no rows of the list: they reach no content, so the
 * list's columns, filters and inspector have nothing to say about them.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react"

import { createAccessApi, isRefused, type IssuedManagementKey, type ManagementKey, type NewManagementKey } from "../../access-api.ts"
import type { Api, Session } from "../../api.ts"
import { htmlLang, useI18n, useStrings } from "../../i18n.ts"
import { ageText, calendarDaysUntil } from "../../time.ts"
import { ActionsHeader, ConfirmButton, ErrorNote, formatTimestamp, RevealPanel, useErrorText } from "../../ui.tsx"
import { useUnsavedWork } from "../../unsaved.ts"
import { endOfLocalDay, localDay, MaskedKeyBlock } from "../KeyPanels.tsx"
import { EXPIRING_DAYS } from "./agents-view.ts"
import { AGENTS_STRINGS } from "./strings.ts"

/** The expiry a new key starts with, in calendar days: shorter when an AI agent holds it. */
export const MANAGEMENT_KEY_DAYS = 90
export const AGENT_MANAGEMENT_KEY_DAYS = 30

export function managementKeyDay(agentUse: boolean, now: Date = new Date()): string {
  const days = agentUse ? AGENT_MANAGEMENT_KEY_DAYS : MANAGEMENT_KEY_DAYS
  return localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days).toISOString())
}

export function isLive(key: ManagementKey, now: number = Date.now()): boolean {
  return key.revoked_at === undefined && (key.expires_at === undefined || new Date(key.expires_at).getTime() > now)
}

export type ManagementKeys = {
  /** `undefined`: not read yet, or this caller or engine has none to show. */
  readonly items: readonly ManagementKey[] | undefined
  readonly error: string
  readonly reload: () => void
}

/**
 * The account's management keys, for the Owner only. A refusal (another role's key on a self-hosted server) or an engine
 * without the route leaves the section out: there is nothing to do about either on this page.
 */
export function useManagementKeys(api: Api, session: Pick<Session, "role">): ManagementKeys {
  const errorText = useErrorText()
  const access = useMemo(() => createAccessApi(api), [api])
  const [items, setItems] = useState<readonly ManagementKey[] | undefined>(undefined)
  const [error, setError] = useState("")
  const [turn, setTurn] = useState(0)
  const owner = session.role === "owner"
  useEffect(() => {
    if (!owner) return
    let current = true
    access.managementKeys().then(
      (keys) => { if (current) { setItems(keys); setError("") } },
      (caught: unknown) => { if (current && !isRefused(caught)) setError(errorText(caught)) },
    )
    return () => { current = false }
  }, [access, errorText, owner, turn])
  const reload = useCallback(() => { setTurn((n) => n + 1) }, [])
  return { items: owner ? items : undefined, error: owner ? error : "", reload }
}

export function ManagementKeysSection({ api, keys, onRevoked }: {
  readonly api: Api
  readonly keys: ManagementKeys
  readonly onRevoked?: () => void
}) {
  const { t, language } = useI18n()
  const s = useStrings(AGENTS_STRINGS)
  const errorText = useErrorText()
  const access = useMemo(() => createAccessApi(api), [api])
  const [creating, setCreating] = useState(false)
  const [issued, setIssued] = useState<IssuedManagementKey | undefined>(undefined)
  const [error, setError] = useState("")
  /** The key whose issued access keys go with it, chosen beside "Confirm revoke"; leaving the question clears it. */
  const [withIssued, setWithIssued] = useState<string | undefined>(undefined)
  // The section stays while a record or a panel of the page opens, so only leaving the page would lose the key.
  useUnsavedWork(issued?.token !== undefined, s("secret.leave"))
  const newButton = useRef<HTMLButtonElement>(null)
  const backToButton = () => { requestAnimationFrame(() => { newButton.current?.focus() }) }
  if (keys.items === undefined) return <ErrorNote>{keys.error}</ErrorNote>
  const live = keys.items.filter((key) => isLive(key))
  const now = new Date()
  const expiry = (at: string) => {
    const days = calendarDaysUntil(at, now)
    return (
      <time dateTime={at} title={formatTimestamp(at, language)} data-soon={days <= EXPIRING_DAYS ? "true" : undefined}>
        {days === 0 ? s("days.today") : s("days", { n: days })}
      </time>
    )
  }

  const revoke = async (key: ManagementKey) => {
    setError("")
    try {
      await access.revokeManagementKey(key.id, key.issued_keys > 0 && withIssued === key.id)
      setIssued((current) => (current?.id === key.id ? undefined : current))
      keys.reload()
      onRevoked?.()
    } catch (caught) {
      setError(errorText(caught))
    }
  }

  return (
    <section className="x-agt-manage stack" aria-labelledby="management-keys-title">
      <div>
        <h2 className="x-lab" id="management-keys-title">{t("keys.manage.title")}</h2>
        <p className="x-agt-note">{t("keys.manage.body")}</p>
      </div>
      {live.length > 0 && (
        <div className="table-wrap table-cards">
          <table>
            <thead>
              <tr><th>{t("common.name")}</th><th>{t("keys.expiresOn")}</th><th>{s("col.seen")}</th><ActionsHeader /></tr>
            </thead>
            <tbody>
              {live.map((key) => (
                <tr key={key.id}>
                  <td className="cell-title">
                    {key.name}
                    {key.agent_use && <div className="muted small">{t("keys.manage.agentUse")}</div>}
                  </td>
                  <td className="nowrap" data-label={t("keys.expiresOn")}>
                    {key.expires_at === undefined
                      ? <span className="muted">{t("keys.manage.noExpiry")}</span>
                      : expiry(key.expires_at)}
                  </td>
                  <td className="nowrap" data-label={s("col.seen")}>
                    {key.last_used_at === undefined
                      ? <span className="muted">{t("agentKeys.notUsed")}</span>
                      : <time dateTime={key.last_used_at} title={formatTimestamp(key.last_used_at, language)}>{ageText(key.last_used_at, language)}</time>}
                  </td>
                  <td className="actions">
                    <ConfirmButton
                      danger label={t("keys.manage.revoke")} confirmLabel={t("keys.manage.revokeConfirm")} onConfirm={() => revoke(key)}
                      onArmedChange={() => { setWithIssued(undefined) }}
                      consequence={key.issued_keys === 0 ? t("keys.manage.revokeNote") : (
                        <>
                          <label className="check">
                            <input
                              type="checkbox" checked={withIssued === key.id}
                              onChange={(event) => { setWithIssued(event.target.checked ? key.id : undefined) }}
                            />
                            <span>{t("keys.manage.revokeIssued", { n: key.issued_keys })}</span>
                          </label>
                          {t(withIssued === key.id ? "keys.manage.revokeStops" : "keys.manage.revokeKeeps", { n: key.issued_keys })}
                        </>
                      )}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {issued !== undefined && (
        <RevealPanel title={t("keys.tokenTitle")}>
          {issued.token === undefined
            ? <p className="muted">{t("keys.tokenMissing")}</p>
            : <>
              <p className="muted">{t("keys.tokenBody")}</p>
              <MaskedKeyBlock key={issued.id} token={issued.token} label={t("keys.manage.codeLabel")} />
            </>}
          <div className="row">
            <button type="button" className="button" onClick={() => { setIssued(undefined); backToButton() }}>{t("common.done")}</button>
          </div>
        </RevealPanel>
      )}
      {creating && (
        <ManagementKeyForm
          create={(input) => access.createManagementKey(input)}
          onCreated={(key) => { setIssued(key); setCreating(false); keys.reload() }}
          onCancel={() => { setCreating(false); backToButton() }}
        />
      )}
      <ErrorNote>{error === "" ? keys.error : error}</ErrorNote>
      {!creating && issued === undefined && (
        <div className="row">
          <button type="button" ref={newButton} className="button" onClick={() => { setError(""); setCreating(true) }}>{t("keys.manage.new")}</button>
        </div>
      )}
    </section>
  )
}

function ManagementKeyForm({ create, onCreated, onCancel }: {
  readonly create: (input: NewManagementKey) => Promise<IssuedManagementKey>
  readonly onCreated: (issued: IssuedManagementKey) => void
  readonly onCancel: () => void
}) {
  const { t, language } = useI18n()
  const errorText = useErrorText()
  const [name, setName] = useState("")
  const [agentUse, setAgentUse] = useState(false)
  const [expiry, setExpiry] = useState(() => managementKeyDay(false))
  /** The date was chosen by hand: the checkbox no longer moves it. */
  const [dated, setDated] = useState(false)
  const [checked, setChecked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const form = useRef<HTMLFormElement>(null)
  const nameMissing = name.trim() === ""
  const expiryMissing = agentUse && expiry === ""

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setChecked(true)
    if (nameMissing || expiryMissing) {
      requestAnimationFrame(() => { form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus() })
      return
    }
    setBusy(true)
    setError("")
    try {
      onCreated(await create({ name: name.trim(), agent_use: agentUse, ...(expiry === "" ? {} : { expires_at: endOfLocalDay(expiry) }) }))
    } catch (caught) {
      setError(errorText(caught))
      setBusy(false)
    }
  }

  return (
    <form className="panel stack" ref={form} noValidate aria-label={t("keys.manage.new")} onSubmit={(event) => { void submit(event) }}>
      <label className="field">
        <span>{t("common.name")}</span>
        <input
          required maxLength={256} value={name} autoFocus
          aria-invalid={checked && nameMissing} aria-describedby={checked && nameMissing ? "management-key-name-error" : undefined}
          onChange={(event) => { setName(event.target.value) }}
        />
        {checked && nameMissing && <span className="field-error" id="management-key-name-error" role="alert">{t("keys.nameRequired")}</span>}
      </label>
      <label className="field field-short">
        <span>{t(agentUse ? "keys.expiresOn" : "keys.expiry")}</span>
        <input
          type="date" lang={htmlLang(language)} value={expiry} required={agentUse}
          aria-invalid={checked && expiryMissing} aria-describedby={checked && expiryMissing ? "management-key-expiry-error" : undefined}
          onChange={(event) => { setExpiry(event.target.value); setDated(true) }}
        />
        {checked && expiryMissing && <span className="field-error" id="management-key-expiry-error" role="alert">{t("keys.manage.expiryRequired")}</span>}
      </label>
      <label className="check">
        <input
          type="checkbox" checked={agentUse}
          onChange={(event) => {
            setAgentUse(event.target.checked)
            if (!dated) setExpiry(managementKeyDay(event.target.checked))
          }}
        />
        <span>{t("keys.manage.agentUse")}</span>
      </label>
      <ErrorNote>{error}</ErrorNote>
      <div className="row">
        <button type="submit" className="button" disabled={busy}>{t("keys.create")}</button>
        <button type="button" className="button button-quiet" onClick={onCancel}>{t("common.cancel")}</button>
      </div>
    </form>
  )
}
