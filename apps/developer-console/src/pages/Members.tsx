/**
 * Members: the people and agents that hold API keys on a self-hosted engine, what each may do and which Spaces each
 * is in. This is the local edition's page at `/team`; Mirabase Cloud has Team there (accounts and invitations).
 *
 * A member is a principal (`GET /v2/principals`). The principal the root key belongs to is the Owner and is not
 * changed here. A person is added with capabilities no wider than the key this console uses, then given an API key;
 * the key is shown once; a key is never offered capabilities the console's own key lacks. Changing capabilities is
 * refused by the engine when the member already holds one the console's key lacks, so the form says so instead.
 *
 * Removing access revokes the person's keys and removes their memberships in the Spaces this console's key owns: the
 * engine removes a member only for the Space's owner. Memberships in other Spaces stay and are named after the
 * removal; Spaces the key cannot see are not listed at all, and the page says so. The principal itself stays: the
 * engine has no delete for principals, so files and memories keep their author. Agents are listed and managed on the
 * Connected agents page.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react"

import { createAccessApi, grantable, isRefused, TENANT_ADMIN_ROLE, type AccessKey, type MemberRole, type Principal } from "../access-api.ts"
import { ConfirmPanel, NoticeBar, useCapabilities, type Notice } from "../actions.tsx"
import { CAPABILITIES, type Api, type Capability, type IssuedKey, type Session, type Space } from "../api.ts"
import { lookup, useI18n } from "../i18n.ts"
import { useSpaces } from "../space-store.ts"
import { ActionsHeader, capabilityNames, CopyButton, ErrorNote, formatDate, PageHeader, PagePending, StateBlock, useErrorText } from "../ui.tsx"
import { KeyForm, TokenReveal } from "./KeyPanels.tsx"

/** Memberships are read for at most this many Spaces (one request each). */
const MEMBER_SPACES = 50

type Membership = { readonly space: Space; readonly role: MemberRole }
type Loaded = {
  readonly principals: readonly Principal[]
  readonly keys: readonly AccessKey[]
  readonly memberships: ReadonlyMap<string, readonly Membership[]>
}
type Open =
  | { readonly kind: "add" }
  | { readonly kind: "key"; readonly principal: Principal; readonly added: boolean }
  | { readonly kind: "capabilities"; readonly principal: Principal }
  | { readonly kind: "remove"; readonly principal: Principal; readonly trigger: HTMLElement | null }

const isOwner = (principal: Principal): boolean => principal.roles.includes(TENANT_ADMIN_ROLE)
const live = (key: AccessKey): boolean => key.revoked_at === undefined

function CapabilityChoice({ offered, chosen, onChange }: {
  readonly offered: readonly Capability[]
  readonly chosen: readonly Capability[]
  readonly onChange: (next: readonly Capability[]) => void
}) {
  const { language } = useI18n()
  return (
    <div className="check-grid">
      {offered.map((capability) => (
        <label className="check" key={capability}>
          <input
            type="checkbox" checked={chosen.includes(capability)}
            onChange={() => { onChange(chosen.includes(capability) ? chosen.filter((item) => item !== capability) : offered.filter((item) => item === capability || chosen.includes(item))) }}
          />
          <span>{lookup(language, `cap.${capability}`, capability)}<code className="capability">{capability}</code></span>
        </label>
      ))}
    </div>
  )
}

/** Adds a person, or changes a member's capabilities: the same choice, a different request. */
function CapabilityForm({ title, hint, blocked, offered, initial, submitLabel, onSubmit, onCancel }: {
  readonly title: string
  readonly hint: string
  /** Why this form cannot be saved with the console's key; the choice is shown, the save is off. */
  readonly blocked?: string | undefined
  readonly offered: readonly Capability[]
  readonly initial: readonly Capability[]
  readonly submitLabel: string
  readonly onSubmit: (capabilities: readonly Capability[]) => Promise<void>
  readonly onCancel: () => void
}) {
  const { t } = useI18n()
  const errorText = useErrorText()
  const [chosen, setChosen] = useState<readonly Capability[]>(initial)
  const [checked, setChecked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setChecked(true)
    if (chosen.length === 0) return
    setBusy(true)
    setError("")
    try {
      await onSubmit(chosen)
    } catch (caught) {
      setError(errorText(caught))
      setBusy(false)
    }
  }
  return (
    <form className="panel stack" noValidate onSubmit={(event) => { void submit(event) }}>
      <h2>{title}</h2>
      <p className="muted">{hint}</p>
      {blocked !== undefined && <p className="note" role="status">{blocked}</p>}
      <fieldset className="field" data-invalid={checked && chosen.length === 0}>
        <legend>{t("members.capabilities")}</legend>
        <CapabilityChoice offered={offered} chosen={chosen} onChange={setChosen} />
        {checked && chosen.length === 0 && <p className="field-error" role="alert">{t("members.capabilityRequired")}</p>}
      </fieldset>
      <ErrorNote>{error}</ErrorNote>
      <div className="row">
        <button type="submit" className="button button-primary" disabled={busy || blocked !== undefined}>{submitLabel}</button>
        <button type="button" className="button button-quiet" disabled={busy} onClick={onCancel}>{t("common.cancel")}</button>
      </div>
    </form>
  )
}

export function Members({ api, session, connectionsPath, navigate }: {
  readonly api: Api
  readonly session: Session
  /** The Connected agents page of this edition, when it has one: agents are managed there. */
  readonly connectionsPath?: string | undefined
  readonly navigate: (path: string) => void
}) {
  const { t, language } = useI18n()
  const errorText = useErrorText()
  const own = useCapabilities(api)
  const { spaces } = useSpaces(api)
  const [data, setData] = useState<Loaded | undefined>(undefined)
  const [failure, setFailure] = useState<{ readonly refused: boolean; readonly text: string } | undefined>(undefined)
  const [open, setOpen] = useState<Open | undefined>(undefined)
  const [issued, setIssued] = useState<IssuedKey | undefined>(undefined)
  const [actionError, setActionError] = useState("")
  const [notice, setNotice] = useState<Notice | undefined>(undefined)
  const closeNotice = useCallback(() => { setNotice(undefined) }, [])
  const round = useRef(0)

  const spaceIds = spaces?.map((space) => space.id).join(",")
  const latestSpaces = useRef(spaces)
  latestSpaces.current = spaces
  const load = useCallback(async () => {
    const listed = latestSpaces.current
    if (listed === undefined) return
    const mine = round.current + 1
    round.current = mine
    const access = createAccessApi(api)
    try {
      const [principals, keys, members] = await Promise.all([
        access.principals(), access.keys(),
        Promise.all(listed.slice(0, MEMBER_SPACES).map(async (space) => ({ space, members: (await access.members(space.id)).items }))),
      ])
      if (round.current !== mine) return
      const memberships = new Map<string, Membership[]>()
      for (const { space, members: list } of members) {
        for (const member of list) memberships.set(member.principal_id, [...(memberships.get(member.principal_id) ?? []), { space, role: member.role }])
      }
      setFailure(undefined)
      setData({ principals: principals.items, keys: keys.items, memberships })
    } catch (caught) {
      if (round.current === mine) setFailure({ refused: isRefused(caught), text: errorText(caught) })
    }
    // `spaceIds` stands for the list of Spaces: the array is a new object on every read.
  }, [api, errorText, spaceIds])
  useEffect(() => { void load() }, [load])

  const offered = grantable(CAPABILITIES, own)
  const keysOf = (principal: Principal) => (data?.keys ?? []).filter((key) => key.principal_id === principal.id && live(key))
  const spacesOf = (principal: Principal) => data?.memberships.get(principal.id) ?? []
  // The engine removes a member only for the Space's owner (`DELETE /v2/spaces/{id}/members/{p}`).
  const removable = (principal: Principal) => spacesOf(principal).filter((item) => item.role !== "owner" && item.space.access_role === "owner")
  const notRemovable = (principal: Principal) => spacesOf(principal).filter((item) => item.role !== "owner" && item.space.access_role !== "owner")
  const names = (items: readonly Membership[]) => items.map((item) => item.space.name).join(", ")
  const issuable = (principal: Principal) => grantable(principal.capabilities, own)
  const beyondOwn = (principal: Principal) => own === undefined ? [] : principal.capabilities.filter((capability) => !own.includes(capability))
  const close = () => { setOpen(undefined); setActionError("") }

  const add = async (capabilities: readonly Capability[]) => {
    const principal = await createAccessApi(api).createPrincipal("human", capabilities)
    setIssued(undefined)
    setOpen({ kind: "key", principal, added: true })
    void load()
  }
  const change = async (principal: Principal, capabilities: readonly Capability[]) => {
    await createAccessApi(api).setPrincipalCapabilities(principal.id, capabilities)
    close()
    void load()
  }
  const remove = async (principal: Principal) => {
    const access = createAccessApi(api)
    const keys = keysOf(principal)
    setActionError("")
    // Every key is tried, then every membership: one refusal does not leave the rest untried, and what remains is named.
    let revoked = 0
    let keyError: unknown
    for (const key of keys) {
      try {
        await access.revokeKey(key.id)
        revoked += 1
      } catch (caught) {
        keyError ??= caught
      }
    }
    const remaining: Membership[] = [...notRemovable(principal)]
    let removed = 0
    for (const membership of removable(principal)) {
      try {
        await access.removeMember(membership.space.id, principal.id)
        removed += 1
      } catch {
        remaining.push(membership)
      }
    }
    if (keyError !== undefined) {
      setActionError(errorText(keyError))
    } else {
      setOpen(undefined)
      setNotice(remaining.length === 0
        ? { text: t("members.removed", { id: principal.id, keys: revoked, spaces: removed }) }
        : { tone: "error", text: t("members.removedPartly", { id: principal.id, keys: revoked, spaces: removed, names: names(remaining) }) })
    }
    void load()
  }

  const header = (
    <PageHeader
      title={t("members.title")} subtitle={t("members.subtitle")}
      action={data !== undefined && open === undefined && offered.length > 0 && (
        <button type="button" className="button button-primary" onClick={() => { setIssued(undefined); setOpen({ kind: "add" }) }}>{t("members.add")}</button>
      )}
    />
  )
  if (failure?.refused === true) {
    return <>{header}<StateBlock tone="limited" title={t("members.forbidden.title")}>{t("members.forbidden.body")}</StateBlock></>
  }
  return (
    <>
      {header}
      {failure !== undefined && (
        <StateBlock tone="error" title={failure.text} action={<button type="button" className="button button-quiet" onClick={() => { void load() }}>{t("common.retry")}</button>} />
      )}
      {open?.kind === "add" && (
        <CapabilityForm
          title={t("members.addTitle")} hint={t("members.addHint")} offered={offered}
          initial={offered.includes("knowledge:read") ? ["knowledge:read"] : []} submitLabel={t("members.add")}
          onSubmit={add} onCancel={close}
        />
      )}
      {open?.kind === "key" && issued === undefined && (
        <>
          {open.added && <p className="note" role="status">{t("members.keyHint")}</p>}
          <p className="muted">{t("members.keyTitle", { id: open.principal.id })}</p>
          <KeyForm
            api={api} principalId={open.principal.id} spaces={spaces ?? []} base={undefined} grantable={issuable(open.principal)}
            onCreated={(key) => { setIssued(key); void load() }} onCancel={close}
          />
        </>
      )}
      {open?.kind === "key" && issued !== undefined && (
        <TokenReveal issued={issued} awaitingApproval={false}>
          <div className="row">
            <button type="button" className="button button-quiet" onClick={() => { setIssued(undefined); close() }}>{t("common.close")}</button>
          </div>
        </TokenReveal>
      )}
      {open?.kind === "capabilities" && (
        <CapabilityForm
          key={open.principal.id}
          title={t("members.editTitle", { id: open.principal.id })} hint={t("members.editHint")} offered={offered}
          blocked={beyondOwn(open.principal).length === 0 ? undefined : t("members.editBlocked", { names: capabilityNames(beyondOwn(open.principal), language, t) })}
          initial={offered.filter((capability) => open.principal.capabilities.includes(capability))} submitLabel={t("common.save")}
          onSubmit={(capabilities) => change(open.principal, capabilities)} onCancel={close}
        />
      )}
      {open?.kind === "remove" && (
        <ConfirmPanel
          danger key={open.principal.id} title={t("members.removeTitle", { id: open.principal.id })} confirmLabel={t("members.remove")}
          returnTo={open.trigger} onCancel={close} onConfirm={() => remove(open.principal)}
        >
          <p>{t("members.removeBody", { keys: keysOf(open.principal).length, spaces: removable(open.principal).length })}</p>
          {notRemovable(open.principal).length > 0 && <p>{t("members.removeNotOwned", { names: names(notRemovable(open.principal)) })}</p>}
          {spacesOf(open.principal).some((item) => item.role === "owner") && <p>{t("members.removeOwned")}</p>}
          <p>{t("members.removeUnseen")}</p>
          <p>{t("members.removeKept")}</p>
          <ErrorNote>{actionError}</ErrorNote>
        </ConfirmPanel>
      )}
      {data === undefined && failure === undefined && <PagePending />}
      {data !== undefined && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t("members.col.member")}</th>
                <th>{t("members.col.role")}</th>
                <th>{t("members.capabilities")}</th>
                <th>{t("members.col.keys")}</th>
                <th>{t("members.col.spaces")}</th>
                <th>{t("common.created")}</th>
                <ActionsHeader />
              </tr>
            </thead>
            <tbody>
              {data.principals.map((principal) => {
                const owner = isOwner(principal)
                const memberSpaces = spacesOf(principal)
                return (
                  <tr key={principal.id} data-principal={principal.id} data-role={owner ? "owner" : principal.kind}>
                    <td className="id-cell">
                      <code>{principal.id}</code><CopyButton value={principal.id} />
                      <div className="muted small">
                        {t(`members.kind.${principal.kind}`)}
                        {principal.id === session.principal_id && <> · {t("members.thisConsole")}</>}
                      </div>
                    </td>
                    <td>{t(owner ? "members.role.owner" : principal.kind === "agent" ? "members.role.agent" : "members.role.member")}</td>
                    <td className="wraps">{principal.capabilities.length === 0 ? t("members.none") : capabilityNames(principal.capabilities, language, t)}</td>
                    <td>{keysOf(principal).length}</td>
                    <td className="wraps">
                      {memberSpaces.length === 0
                        ? t("members.none")
                        : memberSpaces.map((item) => t("members.spaceRole", { name: item.space.name, role: lookup(language, `spaces.role.${item.role}`, item.role) })).join(", ")}
                    </td>
                    <td className="nowrap">{formatDate(principal.created_at, language)}</td>
                    <td className="col-actions">
                      {owner && <span className="muted small">{t("members.ownerFixed")}</span>}
                      {!owner && principal.kind === "agent" && (connectionsPath === undefined
                        ? <span className="muted small">{t("members.role.agent")}</span>
                        : <a href={connectionsPath} onClick={(event) => { event.preventDefault(); navigate(connectionsPath) }}>{t("members.agentManage")}</a>)}
                      {!owner && principal.kind === "human" && (
                        <div className="row">
                          <button type="button" className="button button-small button-quiet" disabled={issuable(principal).length === 0} onClick={() => { setIssued(undefined); setOpen({ kind: "key", principal, added: false }) }}>{t("members.issueKey")}</button>
                          <button type="button" className="button button-small button-quiet" onClick={() => { setOpen({ kind: "capabilities", principal }) }}>{t("members.editCapabilities")}</button>
                          <button
                            type="button" className="button button-small button-quiet"
                            onClick={(event) => { setActionError(""); setOpen({ kind: "remove", principal, trigger: event.currentTarget }) }}
                          >
                            {t("members.remove")}
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      <NoticeBar notice={notice} onClose={closeNotice} />
    </>
  )
}
