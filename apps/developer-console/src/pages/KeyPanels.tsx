import { useMemo, useRef, useState, type FormEvent } from "react"

import { CAPABILITIES, type Api, type ApiKey, type Capability, type IssuedKey, type NewKey, type Space } from "../api.ts"
import { lookup, useI18n } from "../i18n.ts"
import { draftIsValid, type MetadataScope } from "../metadata-scope.ts"
import { CodeBlock, ErrorNote, RevealPanel, useErrorText } from "../ui.tsx"
import { emptyScopeRow, scopeDraft, ScopeFields, scopeOfRows, ScopeSummary, type ScopeRow } from "./KeyScope.tsx"

/**
 * 新 Key 默认带全部能力。原先只给读取搜索和写入，
 * 结果拿控制台的 Key 去试记忆、回答、整理的人一律 403，而且看不出是 Key 被收窄了。要收窄的人自己取消勾选。
 */
export const DEFAULT_CAPABILITIES: readonly Capability[] = CAPABILITIES

/** 明文只在这里出现一次，组件卸载就没了：不进状态管理，不进存储。 */
export function TokenReveal({ issued, awaitingApproval, children }: {
  readonly issued: IssuedKey
  readonly awaitingApproval: boolean
  readonly children?: React.ReactNode
}) {
  const { t } = useI18n()
  return (
    <RevealPanel title={t("keys.tokenTitle")}>
      {issued.token === undefined
        ? <p className="muted">{t("keys.tokenMissing")}</p>
        : <>
          <p className="muted">{t("keys.tokenBody")}</p>
          <CodeBlock code={issued.token} label={t("code.key")} wrap />
        </>}
      {awaitingApproval && <p className="note note-warning">{t("approval.pending")}</p>}
      {children}
    </RevealPanel>
  )
}

/**
 * 表单填的东西变成请求体。没勾的限定不出现在请求里：`allowed_space_ids`、`metadata_scope` 缺席才是“不限”。
 * 到期日算到那一天的最后一秒（UTC）。`expiryCap` 是原 Key 的到期时间：收窄出来的 Key 不能比它活得久，
 * 不填或填得更晚都按它算。
 */
export function newKeyInput(form: {
  readonly principalId: string
  readonly name: string
  readonly capabilities: readonly Capability[]
  readonly spaceIds?: readonly string[] | undefined
  readonly scope?: MetadataScope | undefined
  readonly expiry: string
  readonly expiryCap?: string | undefined
}): NewKey {
  const chosen = form.expiry === "" ? undefined : new Date(`${form.expiry}T23:59:59Z`).toISOString()
  const cap = form.expiryCap === undefined ? undefined : new Date(form.expiryCap).toISOString()
  const expiresAt = cap !== undefined && (chosen === undefined || chosen > cap) ? cap : chosen
  return {
    actor_id: form.principalId,
    name: form.name.trim(),
    grant_capabilities: form.capabilities,
    ...(form.spaceIds === undefined ? {} : { allowed_space_ids: form.spaceIds }),
    ...(form.scope === undefined ? {} : { metadata_scope: form.scope }),
    ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
  }
}

export function KeyForm({ api, principalId, spaces, base, heading, grantable, onCreated, onCancel }: {
  readonly api: Api
  readonly principalId: string
  readonly spaces: readonly Space[]
  /** 收窄时的起点：能力和 Space 只能在这里面选。 */
  readonly base: ApiKey | undefined
  /** 标题和说明换成调用方的（比如给 Agent 补一把能写的 Key，那不是收窄）。 */
  readonly heading?: { readonly title: string; readonly hint: string }
  /** The capabilities of the principal the key is for, when it is not the caller: only these are offered. */
  readonly grantable?: readonly Capability[] | undefined
  readonly onCreated: (issued: IssuedKey) => void
  readonly onCancel: () => void
}) {
  const { t, language } = useI18n()
  const errorText = useErrorText()
  const offered = base?.capabilities ?? grantable ?? CAPABILITIES
  const offeredSpaces = useMemo(
    () => (base?.allowed_space_ids === undefined ? spaces : spaces.filter((space) => base.allowed_space_ids?.includes(space.id))),
    [base, spaces],
  )
  const [name, setName] = useState(base?.name ?? "")
  const [capabilities, setCapabilities] = useState<readonly Capability[]>(base?.capabilities ?? grantable ?? DEFAULT_CAPABILITIES)
  const [limited, setLimited] = useState(base?.allowed_space_ids !== undefined)
  // 只预选列表里看得到的 Space：看不到的（已删除、控制台读不到）既不能显示也取消不了，发出去还会被引擎拒掉；去掉它只会更窄。
  const [chosen, setChosen] = useState<readonly string[]>(
    () => base?.allowed_space_ids?.filter((id) => spaces.some((space) => space.id === id)) ?? [],
  )
  // 原 Key 有元数据范围时新 Key 原样沿用：范围之间没有“谁比谁窄”的判据，改了就不叫收窄；丢了更是把它放宽成不受限。
  const lockedScope = base?.metadata_scope
  const [scoped, setScoped] = useState(lockedScope !== undefined)
  const [scopeRows, setScopeRows] = useState<readonly ScopeRow[]>(() => [emptyScopeRow()])
  const [expiry, setExpiry] = useState(base?.expires_at?.slice(0, 10) ?? "")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")

  const toggle = <T,>(list: readonly T[], value: T): readonly T[] =>
    list.includes(value) ? list.filter((item) => item !== value) : [...list, value]

  const editsScope = scoped && lockedScope === undefined
  // 提交过一次之后才提示缺了什么。按钮一直能点：灰掉的按钮不说为什么不能点。
  const [checked, setChecked] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  const nameMissing = name.trim() === ""
  const capabilityMissing = capabilities.length === 0
  const spaceMissing = limited && chosen.length === 0
  const scopeInvalid = editsScope && !draftIsValid(scopeDraft(scopeRows))

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setChecked(true)
    if (nameMissing || capabilityMissing || spaceMissing || scopeInvalid) {
      // 焦点落到第一处要改的地方。范围里的提示这时才渲染出来，所以等这一轮画完再找。
      requestAnimationFrame(() => {
        form.current?.querySelector<HTMLElement>('[aria-invalid="true"], fieldset[data-invalid="true"] input')?.focus()
      })
      return
    }
    setBusy(true)
    setError("")
    const input = newKeyInput({
      principalId, name, capabilities, expiry, expiryCap: base?.expires_at,
      spaceIds: limited ? chosen : undefined,
      scope: lockedScope ?? (scoped ? scopeOfRows(scopeRows) : undefined),
    })
    try {
      onCreated(await api.createKey(input))
    } catch (caught) {
      setError(errorText(caught))
      setBusy(false)
    }
  }

  return (
    <form className="panel stack" ref={form} noValidate onSubmit={(event) => { void submit(event) }}>
      <h2>{heading?.title ?? (base === undefined ? t("keys.formTitle") : t("keys.narrowTitle", { name: base.name }))}</h2>
      {(heading !== undefined || base !== undefined) && <p className="muted">{heading?.hint ?? t("keys.narrowHint")}</p>}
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
            <label className="check" key={capability}>
              <input
                type="checkbox"
                checked={capabilities.includes(capability)}
                onChange={() => { setCapabilities(toggle(capabilities, capability)) }}
              />
              <span>
                {lookup(language, `cap.${capability}`, capability)}
                <code className="capability">{capability}</code>
              </span>
            </label>
          ))}
        </div>
        {checked && capabilityMissing && <p className="field-error" role="alert">{t("keys.capabilityRequired")}</p>}
      </fieldset>
      <fieldset className="field" data-invalid={checked && spaceMissing}>
        <legend className="visually-hidden">{t("keys.spaceLimit")}</legend>
        <label className="check">
          <input
            type="checkbox"
            checked={limited}
            disabled={base?.allowed_space_ids !== undefined}
            onChange={(event) => { setLimited(event.target.checked) }}
          />
          <span>{t("keys.limitSpaces")}</span>
        </label>
        {limited && offeredSpaces.length === 0 && base?.allowed_space_ids !== undefined && (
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
          value={expiry}
          max={base?.expires_at?.slice(0, 10)}
          onChange={(event) => { setExpiry(event.target.value) }}
        />
      </label>
      <ErrorNote>{error}</ErrorNote>
      <div className="row">
        <button type="submit" className="button button-primary" disabled={busy}>{t("keys.create")}</button>
        <button type="button" className="button button-quiet" onClick={onCancel}>{t("common.cancel")}</button>
      </div>
    </form>
  )
}
