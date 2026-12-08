import { useId, useState, type FormEvent } from "react"

import { agentPrompt } from "../agent-prompt.ts"
import { AGENT_ROLES, localPage, localRequest, type AgentRole, type IssuedAgentKey } from "../edition/local-transport.ts"
import type { AgentConnectProps } from "../edition/types.ts"
import { useI18n } from "../i18n.ts"
import { useSpaces } from "../space-store.ts"
import { CodeBlock, ErrorNote, RevealPanel } from "../ui.tsx"

/**
 * "Connect an agent" in the local edition: the recipe of the MCP guide as a form. The serving process creates an Agent
 * principal with the chosen capabilities, makes it a member of the one Space, and issues it a key limited to that
 * Space (`POST /api/agent-keys`); when a step fails it takes back what it made. The key is shown once, beside the
 * prompt that hands it to the agent. A Cloud account connects agents by sign-in instead (`pages/AgentConnect.tsx`).
 */
export function LocalAgentConnect({ api, onIssued }: AgentConnectProps) {
  const { t, language } = useI18n()
  const id = useId()
  const { spaces, current } = useSpaces(api)
  const [name, setName] = useState("")
  const [spaceId, setSpaceId] = useState<string | undefined>(undefined)
  const [role, setRole] = useState<AgentRole>("viewer")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [issued, setIssued] = useState<IssuedAgentKey | undefined>(undefined)

  const chosen = spaceId ?? current?.id ?? spaces?.[0]?.id
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (chosen === undefined || busy) return
    setBusy(true)
    setError("")
    try {
      const keyName = name.trim() === "" ? `agent-${new Date().toISOString().slice(0, 10)}` : name.trim()
      setIssued(await localRequest<IssuedAgentKey>(localPage, "/api/agent-keys", { name: keyName, space_id: chosen, role }))
      onIssued?.()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }

  if (issued !== undefined) {
    return (
      <RevealPanel title={t("keys.tokenTitle")}>
        <p className="muted">{t("keys.tokenBody")}</p>
        <CodeBlock code={issued.token} label={t("code.key")} wrap />
        <p className="muted">{t("local.agent.promptBody")}</p>
        <CodeBlock code={agentPrompt("key", { apiUrl: localPage.apiUrl, language, token: issued.token })} label={t("local.agent.prompt")} wrap />
        <div className="row">
          <button type="button" className="button button-primary" onClick={() => { setIssued(undefined); setName("") }}>{t("common.done")}</button>
        </div>
      </RevealPanel>
    )
  }
  return (
    <form className="panel stack agent-connect" aria-labelledby={`${id}-title`} onSubmit={(event) => { void submit(event) }}>
      <h2 id={`${id}-title`} className="section-title">{t("local.agent.title")}</h2>
      <p className="muted">{t("local.agent.body")}</p>
      <label className="field">
        <span>{t("local.agent.name")}</span>
        <input maxLength={256} value={name} placeholder="coding-agent" onChange={(event) => { setName(event.target.value) }} />
      </label>
      <label className="field field-short">
        <span>{t("local.agent.space")}</span>
        <select value={chosen ?? ""} disabled={spaces === undefined || spaces.length === 0} onChange={(event) => { setSpaceId(event.target.value) }}>
          {(spaces ?? []).map((space) => <option key={space.id} value={space.id}>{space.name}</option>)}
        </select>
      </label>
      <fieldset className="field">
        <legend>{t("local.agent.access")}</legend>
        <div className="check-grid">
          {AGENT_ROLES.map((item) => (
            <label className="check" key={item}>
              <input type="radio" name={`${id}-role`} checked={role === item} onChange={() => { setRole(item) }} />
              <span>{t(`local.agent.${item}`)}<span className="muted small"> {t(`local.agent.${item}.hint`)}</span></span>
            </label>
          ))}
        </div>
      </fieldset>
      {spaces !== undefined && spaces.length === 0 && <p className="muted">{t("local.agent.noSpace")}</p>}
      <ErrorNote>{error}</ErrorNote>
      <div className="row">
        <button type="submit" className="button button-primary" disabled={busy || chosen === undefined}>{t("local.agent.issue")}</button>
      </div>
    </form>
  )
}
