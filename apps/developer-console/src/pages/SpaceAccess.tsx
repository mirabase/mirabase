/**
 * Access to one Space: who is a member, with which role, how an agent's writes land (directly, or as proposals that
 * wait in Reviews) and which folders the member reads and writes. Opened from the Spaces page in both editions.
 *
 * Reading the list takes `knowledge:read`; changing it takes `knowledge:manage` and being the Space's owner, and the
 * panel says which of the two is missing instead of offering buttons that would be refused. The owner's own row is
 * fixed. A write folder outside the read folder is refused here before anything is sent (the engine refuses it too).
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react"

import {
  ASSIGNABLE_ROLES, createAccessApi, rootValue, WRITE_MODES, writeRootInsideReadRoot,
  type MemberSettings, type SpaceMember, type WriteMode,
} from "../access-api.ts"
import type { Api, Capability, Space } from "../api.ts"
import { useI18n, type MessageKey } from "../i18n.ts"
import { ActionsHeader, ConfirmButton, ErrorNote, PagePending, useErrorText } from "../ui.tsx"

/** Why this caller cannot change the Space's members, or `undefined` when it can. Unknown capabilities: the engine decides. */
export function accessEditBlock(capabilities: readonly Capability[] | undefined, space: Pick<Space, "access_role">): MessageKey | undefined {
  if (capabilities !== undefined && !capabilities.includes("knowledge:manage")) return "access.needManage"
  return space.access_role === "owner" ? undefined : "access.notOwner"
}

type Draft = { readonly principalId: string; readonly role: MemberSettings["role"]; readonly writeMode: WriteMode; readonly readRoot: string; readonly writeRoot: string }

function draftOf(member: SpaceMember | undefined): Draft {
  return {
    principalId: member?.principal_id ?? "",
    role: member?.role === "editor" ? "editor" : "viewer",
    writeMode: member?.write_mode ?? "proposal",
    readRoot: member?.read_root ?? "",
    writeRoot: member?.write_root ?? "",
  }
}

function MemberForm({ member, onSave, onCancel }: {
  /** The membership being edited; `undefined` adds one. */
  readonly member: SpaceMember | undefined
  readonly onSave: (principalId: string, settings: MemberSettings) => Promise<void>
  readonly onCancel: () => void
}) {
  const { t } = useI18n()
  const errorText = useErrorText()
  const [draft, setDraft] = useState<Draft>(() => draftOf(member))
  const [checked, setChecked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const readRoot = rootValue(draft.readRoot)
  const writeRoot = rootValue(draft.writeRoot)
  const principalMissing = draft.principalId.trim() === ""
  const outside = !writeRootInsideReadRoot(readRoot, writeRoot)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setChecked(true)
    if (principalMissing || outside) return
    setBusy(true)
    setError("")
    try {
      await onSave(draft.principalId.trim(), { role: draft.role, write_mode: draft.writeMode, read_root: readRoot, write_root: writeRoot })
    } catch (caught) {
      setError(errorText(caught))
      setBusy(false)
    }
  }
  return (
    <form className="panel stack" noValidate onSubmit={(event) => { void submit(event) }}>
      <h2>{member === undefined ? t("access.addTitle") : t("access.editTitle", { id: member.principal_id })}</h2>
      {member === undefined && (
        <label className="field">
          <span>{t("access.principal")}</span>
          <input
            name="principal" autoFocus spellCheck={false} autoComplete="off" value={draft.principalId} aria-invalid={checked && principalMissing}
            onChange={(event) => { setDraft({ ...draft, principalId: event.target.value }) }}
          />
          {checked && principalMissing && <span className="field-error" role="alert">{t("access.principalRequired")}</span>}
        </label>
      )}
      <label className="field">
        <span>{t("access.role")}</span>
        <select name="role" value={draft.role} onChange={(event) => { setDraft({ ...draft, role: event.target.value === "editor" ? "editor" : "viewer" }) }}>
          {ASSIGNABLE_ROLES.map((role) => <option key={role} value={role}>{t(`spaces.role.${role}`)}</option>)}
        </select>
      </label>
      <label className="field">
        <span>{t("access.writeMode")}</span>
        <select name="write_mode" value={draft.writeMode} onChange={(event) => { setDraft({ ...draft, writeMode: event.target.value === "direct" ? "direct" : "proposal" }) }}>
          {WRITE_MODES.map((mode) => <option key={mode} value={mode}>{t(`access.writeMode.${mode}`)}</option>)}
        </select>
        <span className="muted small wraps">{t("access.writeModeHint")}</span>
      </label>
      <label className="field">
        <span>{t("access.readRoot")}</span>
        <input name="read_root" spellCheck={false} autoComplete="off" placeholder="/" value={draft.readRoot} onChange={(event) => { setDraft({ ...draft, readRoot: event.target.value }) }} />
      </label>
      <label className="field">
        <span>{t("access.writeRoot")}</span>
        <input
          name="write_root" spellCheck={false} autoComplete="off" placeholder="/" value={draft.writeRoot} aria-invalid={checked && outside}
          onChange={(event) => { setDraft({ ...draft, writeRoot: event.target.value }) }}
        />
        {checked && outside && <span className="field-error" role="alert">{t("access.rootOutside")}</span>}
      </label>
      <ErrorNote>{error}</ErrorNote>
      <div className="row">
        <button type="submit" className="button button-primary" disabled={busy}>{t("access.save")}</button>
        <button type="button" className="button button-quiet" disabled={busy} onClick={onCancel}>{t("common.cancel")}</button>
      </div>
    </form>
  )
}

export function SpaceAccess({ api, space, capabilities, onClose }: {
  readonly api: Api
  readonly space: Space
  readonly capabilities: readonly Capability[] | undefined
  readonly onClose: () => void
}) {
  const { t } = useI18n()
  const errorText = useErrorText()
  const [members, setMembers] = useState<readonly SpaceMember[] | undefined>(undefined)
  const [error, setError] = useState("")
  const [editing, setEditing] = useState<{ readonly member: SpaceMember | undefined } | undefined>(undefined)
  const round = useRef(0)
  const blocked = accessEditBlock(capabilities, space)

  const load = useCallback(async () => {
    const mine = round.current + 1
    round.current = mine
    try {
      const list = await createAccessApi(api).members(space.id)
      if (round.current !== mine) return
      setError("")
      setMembers(list.items)
    } catch (caught) {
      if (round.current === mine) setError(errorText(caught))
    }
  }, [api, errorText, space.id])
  useEffect(() => { void load() }, [load])

  const save = async (principalId: string, settings: MemberSettings) => {
    await createAccessApi(api).setMemberSettings(space.id, principalId, settings)
    setEditing(undefined)
    await load()
  }
  const remove = async (principalId: string) => {
    try {
      await createAccessApi(api).removeMember(space.id, principalId)
    } catch (caught) {
      setError(errorText(caught))
    }
    await load()
  }

  return (
    <section className="panel stack" aria-label={t("access.title", { name: space.name })} data-space-access={space.id}>
      <h2>{t("access.title", { name: space.name })}</h2>
      <p className="muted">{t("access.subtitle")}</p>
      {blocked !== undefined && <p className="note" role="status">{t(blocked)}</p>}
      <ErrorNote>{error}</ErrorNote>
      {editing !== undefined && (
        <MemberForm key={editing.member?.principal_id ?? "new"} member={editing.member} onSave={save} onCancel={() => { setEditing(undefined) }} />
      )}
      {members === undefined && error === "" && <PagePending rows={2} />}
      {members !== undefined && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t("access.col.member")}</th>
                <th>{t("access.col.role")}</th>
                <th>{t("access.col.writeMode")}</th>
                <th>{t("access.col.readRoot")}</th>
                <th>{t("access.col.writeRoot")}</th>
                <ActionsHeader />
              </tr>
            </thead>
            <tbody>
              {members.map((member) => (
                <tr key={member.principal_id} data-member={member.principal_id}>
                  <td><code>{member.principal_id}</code></td>
                  <td>{t(`spaces.role.${member.role}`)}</td>
                  <td>{t(`access.writeMode.${member.write_mode}`)}</td>
                  <td>{member.read_root === undefined ? t("access.wholeSpace") : <code>{member.read_root}</code>}</td>
                  <td>{member.write_root === undefined ? (member.read_root === undefined ? t("access.wholeSpace") : <code>{member.read_root}</code>) : <code>{member.write_root}</code>}</td>
                  <td className="col-actions">
                    {member.role !== "owner" && blocked === undefined && (
                      <div className="row">
                        <button type="button" className="button button-small button-quiet" onClick={() => { setEditing({ member }) }}>{t("access.edit")}</button>
                        <ConfirmButton label={t("access.remove")} confirmLabel={t("access.confirmRemove")} danger onConfirm={() => remove(member.principal_id)} />
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="row">
        {blocked === undefined && editing === undefined && (
          <button type="button" className="button button-primary" onClick={() => { setEditing({ member: undefined }) }}>{t("access.add")}</button>
        )}
        <button type="button" className="button button-quiet" onClick={onClose}>{t("common.close")}</button>
      </div>
    </section>
  )
}
