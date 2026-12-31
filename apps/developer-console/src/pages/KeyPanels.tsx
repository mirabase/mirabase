import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react"

import { CAPABILITIES, type Api, type ApiKey, type Capability, type IssuedKey, type NewKey, type Space } from "../api.ts"
import { htmlLang, lookup, useI18n } from "../i18n.ts"
import { draftIsValid, type MetadataScope } from "../metadata-scope.ts"
import { DEFAULT_KEY_CAPABILITIES, quickstartKey } from "../onboarding.ts"
import { CodeBlock, CopyButton, ErrorNote, RevealPanel, useErrorText } from "../ui.tsx"
import { SHOWN_KEY_MS, useKeyAutoHide, useMaskedKey } from "./key-visibility.ts"
import { emptyScopeRow, NAME_MARK, Named, scopeDraft, ScopeFields, scopeOfRows, ScopeSummary, type ScopeRow } from "./KeyScope.tsx"
import { plainKeyName } from "../principal-name.ts"

/** Kept for editions importing the original setup defaults. */
export const FORM_CAPABILITIES: readonly Capability[] = DEFAULT_KEY_CAPABILITIES
export const DEFAULT_CAPABILITIES: readonly Capability[] = FORM_CAPABILITIES

export function setupKey(actorId: string, name: string, now: Date = new Date(), spaceId?: string): NewKey {
  return { ...quickstartKey(actorId, now, spaceId), name }
}

/** The day a moment falls on in the browser's time zone, as a date input holds it (`2027-01-31`). */
export function localDay(value: string): string {
  const date = new Date(value)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** The last second of a chosen day (`2027-01-31`) in the browser's time zone, as an ISO moment. */
export function endOfLocalDay(day: string): string {
  return new Date(`${day}T23:59:59`).toISOString()
}

export function MaskedKeyBlock({ token, label }: { readonly token: string; readonly label: string }) {
  const { t } = useI18n()
  const { revealed, display, toggle } = useMaskedKey(token)
  return (
    <div className="code code-wrap">
      <div className="code-bar">
        <span>{label}</span>
        <div className="row">
          <button type="button" className="button button-small" aria-pressed={revealed} onClick={toggle}>{t(revealed ? "keys.hide" : "verb.showKey")}</button>
          <CopyButton value={token} />
        </div>
      </div>
      <pre tabIndex={0}><code>{display}</code></pre>
    </div>
  )
}

/** The secret is gone when the component unmounts. It is kept in no state store and no storage. */
export function TokenReveal({ issued, awaitingApproval, title, children }: {
  readonly issued: IssuedKey
  readonly awaitingApproval: boolean
  /** The panel's title; "Copy this key now" unless the caller names the key (a rotation). */
  readonly title?: ReactNode
  readonly children?: ReactNode
}) {
  const { t } = useI18n()
  return (
    <RevealPanel title={title ?? t("keys.tokenTitle")}>
      {issued.token === undefined
        ? <p className="muted">{t("keys.tokenMissing")}</p>
        : <>
          <p className="muted">{t(issued.revealable === true ? "keys.tokenBodyRevealable" : "keys.tokenBody")}</p>
          <MaskedKeyBlock key={issued.id} token={issued.token} label={t("code.key")} />
        </>}
      {awaitingApproval && <p className="note note-warning">{t("approval.pending")}</p>}
      {children}
    </RevealPanel>
  )
}

/**
 * A key shown again (`POST /v2/api-keys/{id}/reveal`). Like a new key's token it lives only in this component, and it
 * hides itself after `hideAfterMs`: a page left open does not keep a key on screen.
 */
export function ShownKey({ shown, onHide, hideAfterMs = SHOWN_KEY_MS }: {
  readonly shown: IssuedKey
  readonly onHide: () => void
  readonly hideAfterMs?: number
}) {
  const { t } = useI18n()
  useKeyAutoHide(true, onHide, hideAfterMs)
  return (
    <RevealPanel title={t("keys.shownTitle", { name: shown.name })}>
      {shown.token === undefined
        ? <p className="muted">{t("keys.tokenMissing")}</p>
        : <>
          <p className="muted">{t("keys.shownBody")}</p>
          <CodeBlock code={shown.token} label={t("code.key")} wrap />
        </>}
      <div className="row">
        <button type="button" className="button button-primary" onClick={onHide}>{t("keys.hide")}</button>
      </div>
    </RevealPanel>
  )
}

/**
 * The form as a request body. A limit that is not ticked is left out: an absent `allowed_space_ids` or `metadata_scope`
 * means "no limit". The expiry date ends at its last second in the browser's time zone (`endOfLocalDay`). `expiryCap`
 * is the original key's expiry: a restricted key cannot outlive it, so an empty or later date is taken as that date.
 */
export function newKeyInput(form: {
  readonly principalId: string
  readonly name: string
  readonly capabilities: readonly Capability[]
  readonly spaceIds?: readonly string[] | undefined
  readonly scope?: MetadataScope | undefined
  readonly expiry: string
  readonly expiryCap?: string | undefined
  /** Shown only when issued: the key gets no copy to show again. */
  readonly onceOnly?: boolean
}): NewKey {
  const chosen = form.expiry === "" ? undefined : endOfLocalDay(form.expiry)
  const cap = form.expiryCap === undefined ? undefined : new Date(form.expiryCap).toISOString()
  const expiresAt = cap !== undefined && (chosen === undefined || chosen > cap) ? cap : chosen
  return {
    actor_id: form.principalId,
    name: form.name.trim(),
    grant_capabilities: form.capabilities,
    ...(form.spaceIds === undefined ? {} : { allowed_space_ids: form.spaceIds }),
    ...(form.scope === undefined ? {} : { metadata_scope: form.scope }),
    ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
    ...(form.onceOnly === true ? { revealable: false } : {}),
  }
}

/** Whether a key issued from `base` with these settings has less access than `base`; an unchanged copy does not. */
export function narrowsKey(base: ApiKey, form: {
  readonly capabilities: readonly Capability[]
  readonly spaceIds: readonly string[] | undefined
  readonly addsScope: boolean
  readonly expiresAt: string | undefined
}): boolean {
  if (base.capabilities.some((capability) => !form.capabilities.includes(capability))) return true
  if (form.spaceIds !== undefined && (base.allowed_space_ids === undefined || base.allowed_space_ids.some((id) => !form.spaceIds?.includes(id)))) return true
  if (form.addsScope) return true
  if (form.expiresAt === undefined) return false
  return base.expires_at === undefined || new Date(form.expiresAt).getTime() < new Date(base.expires_at).getTime()
}

const toggle = <T,>(list: readonly T[], value: T): readonly T[] =>
  list.includes(value) ? list.filter((item) => item !== value) : [...list, value]

export function useKeySpaces(spaces: readonly Space[], currentId: string | undefined, base?: ApiKey) {
  const offeredSpaces = useMemo(
    () => (base?.allowed_space_ids === undefined ? spaces : spaces.filter((space) => base.allowed_space_ids?.includes(space.id))),
    [base, spaces],
  )
  // A new key starts in the visible Space. An existing key keeps its exact restrictions when narrowing.
  const [limited, setLimited] = useState(base === undefined || base.allowed_space_ids !== undefined)
  const [chosen, setChosen] = useState<readonly string[]>(() =>
    base === undefined ? (currentId === undefined ? [] : [currentId]) : base.allowed_space_ids ?? [],
  )
  // A Space that disappeared while the form was open cannot be granted silently.
  const spaceIds = limited ? chosen.filter((id) => offeredSpaces.some((space) => space.id === id)) : undefined
  return { limited, setLimited, chosen, setChosen, offeredSpaces, locked: base?.allowed_space_ids !== undefined, spaceIds }
}

export function KeySpaceFields({ selection, checked }: {
  readonly selection: ReturnType<typeof useKeySpaces>
  readonly checked: boolean
}) {
  const { t } = useI18n()
  const { limited, setLimited, chosen, setChosen, offeredSpaces, locked, spaceIds } = selection
  const spaceMissing = spaceIds?.length === 0
  return (
    <fieldset className="field" data-invalid={checked && spaceMissing}>
      <legend className="visually-hidden">{t("keys.spaceLimit")}</legend>
      <label className="check">
        <input
          type="checkbox"
          checked={limited}
          disabled={locked}
          onChange={(event) => { setLimited(event.target.checked) }}
        />
        <span>{t("keys.limitSpaces")}</span>
      </label>
      {limited && offeredSpaces.length === 0 && locked && (
        <p className="muted">{t("keys.noSpacesOffered")}</p>
      )}
      {limited && (
        <div className="check-grid">
          {offeredSpaces.map((space) => (
            <label className="check" key={space.id}>
              <input
                type="checkbox"
                checked={chosen.includes(space.id)}
                onChange={() => { setChosen(toggle(chosen, space.id)) }}
              />
              <span>{space.name}</span>
            </label>
          ))}
        </div>
      )}
      {checked && spaceMissing && <p className="field-error" role="alert">{t("keys.spaceRequired")}</p>}
    </fieldset>
  )
}

export function KeyForm({ api, principalId, spaces, currentId, base, grantable, revealOffered = false, onCreated, onCancel }: {
  readonly api: Api
  readonly principalId: string
  readonly spaces: readonly Space[]
  readonly currentId?: string | undefined
  /** 收窄时的起点：能力和 Space 只能在这里面选。 */
  readonly base: ApiKey | undefined
  /** The capabilities of the principal the key is for, when it is not the caller: only these are offered. */
  readonly grantable?: readonly Capability[] | undefined
  /** The deployment keeps copies of keys to show them again: offer to issue this one without a copy. */
  readonly revealOffered?: boolean
  readonly onCreated: (issued: IssuedKey) => void
  readonly onCancel: () => void
}) {
  const { t, language } = useI18n()
  const errorText = useErrorText()
  const offered = base?.capabilities ?? grantable ?? CAPABILITIES
  const [name, setName] = useState(base === undefined ? "" : t("keys.narrowName", { name: plainKeyName(base.name) }))
  const [capabilities, setCapabilities] = useState<readonly Capability[]>(() =>
    base?.capabilities ?? FORM_CAPABILITIES.filter((capability) => offered.includes(capability)),
  )
  const selection = useKeySpaces(spaces, currentId, base)
  // 原 Key 有元数据范围时新 Key 原样沿用：范围之间没有“谁比谁窄”的判据，改了就不叫收窄；丢了更是把它放宽成不受限。
  const lockedScope = base?.metadata_scope
  const [scoped, setScoped] = useState(lockedScope !== undefined)
  const [scopeRows, setScopeRows] = useState<readonly ScopeRow[]>(() => [emptyScopeRow()])
  const [expiry, setExpiry] = useState(base?.expires_at === undefined ? "" : localDay(base.expires_at))
  // A narrowed key keeps the choice of the key it replaces, as rotation does.
  const [onceOnly, setOnceOnly] = useState(base?.reveal_unavailable === "opted_out")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const title = useRef<HTMLHeadingElement>(null)
  // A restricted key is asked for from a row further down: bring the form into view and start at its title. A new key
  // starts in the name field (`autoFocus`).
  const startsAtTitle = useRef(base !== undefined)
  useEffect(() => {
    if (!startsAtTitle.current) return
    title.current?.focus({ preventScroll: true })
    title.current?.scrollIntoView?.({ block: "nearest" })
  }, [])

  const editsScope = scoped && lockedScope === undefined
  // 提交过一次之后才提示缺了什么。按钮一直能点：灰掉的按钮不说为什么不能点。
  const [checked, setChecked] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  const nameMissing = name.trim() === ""
  const capabilityMissing = capabilities.length === 0
  const spaceMissing = selection.spaceIds?.length === 0
  const scopeInvalid = editsScope && !draftIsValid(scopeDraft(scopeRows))
  const input = (): NewKey => newKeyInput({
    principalId, name, capabilities, expiry, expiryCap: base?.expires_at,
    spaceIds: selection.spaceIds,
    scope: lockedScope ?? (scoped && !scopeInvalid ? scopeOfRows(scopeRows) : undefined),
    onceOnly: revealOffered && onceOnly,
  })
  const unchanged = base !== undefined && !narrowsKey(base, {
    capabilities, spaceIds: selection.spaceIds, addsScope: editsScope, expiresAt: expiry === "" ? undefined : endOfLocalDay(expiry),
  })

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setChecked(true)
    if (nameMissing || capabilityMissing || spaceMissing || scopeInvalid || unchanged) {
      // 焦点落到第一处要改的地方。范围里的提示这时才渲染出来，所以等这一轮画完再找。
      requestAnimationFrame(() => {
        form.current?.querySelector<HTMLElement>('[aria-invalid="true"], fieldset[data-invalid="true"] input')?.focus()
      })
      return
    }
    setBusy(true)
    setError("")
    try {
      onCreated(await api.createKey(input()))
    } catch (caught) {
      setError(errorText(caught))
      setBusy(false)
    }
  }

  return (
    <form className="panel stack" ref={form} noValidate onSubmit={(event) => { void submit(event) }}>
      <h2 ref={title} tabIndex={-1}>
        {base === undefined ? t("keys.formTitle") : <Named text={t("keys.narrowTitle", { name: NAME_MARK })} name={plainKeyName(base.name)} />}
      </h2>
      <label className="field">
        <span>{t("common.name")}</span>
        <input
          required maxLength={256} value={name} autoFocus={base === undefined}
          aria-invalid={checked && nameMissing} aria-describedby={checked && nameMissing ? "key-name-error" : undefined}
          onChange={(event) => { setName(event.target.value) }}
        />
        {checked && nameMissing && <span className="field-error" id="key-name-error" role="alert">{t("keys.nameRequired")}</span>}
      </label>
      <fieldset className="field" data-invalid={checked && capabilityMissing}>
        <legend>{t("keys.capabilities")}</legend>
        <div className="check-grid">
          {offered.map((capability) => (
            // The API name of the capability is for developers: in the tooltip, not on the page.
            <label className="check" key={capability} title={capability}>
              <input
                type="checkbox"
                checked={capabilities.includes(capability)}
                onChange={() => { setCapabilities(toggle(capabilities, capability)) }}
              />
              <span>{lookup(language, `cap.${capability}`, capability)}</span>
            </label>
          ))}
        </div>
        {checked && capabilityMissing && <p className="field-error" role="alert">{t("keys.capabilityRequired")}</p>}
      </fieldset>
      <KeySpaceFields selection={selection} checked={checked} />
      <fieldset className="field">
        <legend className="visually-hidden">{t("keys.metadataScope")}</legend>
        <label className="check">
          <input
            type="checkbox"
            checked={scoped}
            disabled={lockedScope !== undefined}
            aria-describedby={lockedScope === undefined ? undefined : "scope-locked-reason"}
            onChange={(event) => { setScoped(event.target.checked) }}
          />
          <span>{t("keys.limitMetadata")}</span>
        </label>
        {lockedScope !== undefined && (
          <div className="scope">
            <ScopeSummary scope={lockedScope} />
            <p className="muted small" id="scope-locked-reason">{t("keys.scopeLocked")}</p>
          </div>
        )}
        {editsScope && <ScopeFields rows={scopeRows} onChange={setScopeRows} showAll={checked} />}
      </fieldset>
      <label className="field field-short">
        <span>{t("keys.expiry")}</span>
        <input
          type="date"
          lang={htmlLang(language)}
          value={expiry}
          max={base?.expires_at === undefined ? undefined : localDay(base.expires_at)}
          onChange={(event) => { setExpiry(event.target.value) }}
        />
      </label>
      {checked && unchanged && <p className="field-error" role="alert">{t("keys.narrowUnchanged")}</p>}
      {revealOffered && (
        <label className="check">
          <input
            type="checkbox"
            checked={onceOnly}
            onChange={(event) => { setOnceOnly(event.target.checked) }}
          />
          <span>{t("keys.onceOnly")}</span>
        </label>
      )}
      <ErrorNote>{error}</ErrorNote>
      <div className="row">
        <button type="submit" className="button button-primary" disabled={busy}>{t("keys.create")}</button>
        <button type="button" className="button button-quiet" onClick={onCancel}>{t("common.cancel")}</button>
      </div>
    </form>
  )
}
