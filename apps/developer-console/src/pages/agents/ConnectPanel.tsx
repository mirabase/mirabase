/**
 * "Connect agent": the client, its Space and access, then one prompt to copy and the line that waits for the agent.
 * Shared by both editions; each says what it offers (`ConnectPanelOptions`).
 *
 * With sign-in nothing is created here: the prompt carries the address alone and repeats what to choose on the sign-in
 * page, where the person grants it. A key is the second way, behind one link. With a key the panel makes one for this agent, with the Space and the
 * access chosen here, shows it once with the client's setup, and starts over for the next agent.
 */
import { useCallback, useEffect, useId, useState, type ReactNode } from "react"

import { edition } from "#edition"
import { CopyAgentSetup } from "./CopyAgentSetup.tsx"
import { isAwaitingApproval, type Capability, type Space } from "../../api.ts"
import {
  agentAddress, AgentKeysUnavailable, issueAgentKey, keyNames, methodsFor, ROLE_CAPABILITIES, suggestKeyName, type AgentRole, type ConnectMethod,
} from "../../connect-agent.ts"
import { signInChoices } from "../../agent-prompt.ts"
import { AGENT_CLIENT_IDS, connectClient, connectGuide, localText, mcpAddress, type ConnectClient, type ConnectMode, type LocalText } from "../../connect-clients.ts"
import { useI18n, useStrings } from "../../i18n.ts"
import { browserStorage, MCP_TOOL_TOKENS_K, mcpToolChoices, mcpUrl, readMcpToolChoice, rememberMcpToolChoice, type McpToolChoice } from "../../mcp-toolsets.ts"
import { keyVariable } from "../../key-env.ts"
import { keyStamp, QUICKSTART_CAPABILITIES, QUICKSTART_KEY_DAYS } from "../../onboarding.ts"
import { agentSetup } from "../../snippets.ts"
import { loadSpaces, useSpaces } from "../../space-store.ts"
import { formatDate } from "../../time.ts"
import { Skeleton } from "../../ui.tsx"
import { reasonOfError } from "../../x/errors.ts"
import { Inspector } from "../../x/Inspector.tsx"
import { useAddress } from "../../x/open.ts"
import { RadioGroup } from "../../x/RadioGroup.tsx"
import { connectPatch, newKeyPatch, type ConnectStart } from "./address.ts"
import { accessText, CopiedContext, CreatedMeta, KeyWarning, NamedCode, OpenDocs, Secret, Step, useKeyShownOnce, WaitForKey, WaitForSignIn } from "./connect-parts.tsx"
import { CONNECT_STRINGS } from "./connect.strings.ts"
import type { ConnectPanelOptions, ConnectPanelProps } from "./contract.ts"
import { UniversalMcp } from "./UniversalMcp.tsx"
import { FirstCall } from "./FirstCall.tsx"
import { ACCESS_CAPABILITIES, offersProjectMemory } from "./key-form.ts"

/** The clients that can set themselves up from one text. */
const PROMPT_CLIENTS: ReadonlySet<string> = new Set(["claude-code", "codex", "cursor", "vscode", "windsurf", "other"])
const TILES: readonly Exclude<ConnectStart, "1">[] = [...AGENT_CLIENT_IDS.filter((id) => id !== "api") as Exclude<ConnectStart, "1" | "code">[], "code"]
const WRITING_ROLES = ["editor", "editor_review", "editor_confirm"] as const
type WritingRole = (typeof WRITING_ROLES)[number]

/** The key while the panel shows it. `start` is what it was made for: another client in the address is another panel. */
type Made = {
  readonly start: ConnectStart; readonly name: string; readonly token: string | undefined; readonly keyId: string
  readonly capabilities: readonly Capability[]; readonly spaceId: string; readonly expiresAt?: string | undefined
  /** It acts as the signed-in person, not as an agent of its own. */
  readonly personal: boolean
  /** An Owner or Admin can show it again. Only `createKey` says so; without a word it is shown once. */
  readonly revealable: boolean
}

/** A step that spells out the entry of the code box is left out where the box is drawn. */
const SPELLS_ENTRY = '{"mcpServers"'

/** The file a client keeps its servers in, as its own steps name it. */
function configFile(client: ConnectClient, url: string): string | undefined {
  const texts: readonly LocalText[] = [...client.keySteps?.(url) ?? [], ...client.requirements]
  for (const text of texts) {
    const file = /~\/[\w./-]+\.json/u.exec(text.en)?.[0]
    if (file !== undefined) return file
  }
  return undefined
}

export function ConnectPanel(props: ConnectPanelProps & ConnectPanelOptions) {
  const { api, session, features, signIn, allowKey, issue, onClose, onIssued, onOpenAgent } = props
  const start: ConnectStart = props.start === "1" && signIn ? "other" : props.start
  const s = useStrings(CONNECT_STRINGS)
  const { t, language } = useI18n()
  const { set } = useAddress()
  const { spaces, error: spacesError, more } = useSpaces(api)
  const id = useId()
  const apiUrl = api.baseUrl
  const mode: ConnectMode = signIn ? "cloud" : "self-hosted"
  const [method, setMethod] = useState<{ readonly start: ConnectStart; readonly method: ConnectMethod } | undefined>(undefined)
  const [pickedSpace, setPickedSpace] = useState<string | undefined>(undefined)
  const [writeGrant, setWriteGrant] = useState<{ start: ConnectStart; spaceId: string; role: WritingRole }>()
  const [noReview, setNoReview] = useState(false)
  const [taken, setTaken] = useState<readonly string[]>([])
  const [made, setMade] = useState<Made | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<{ readonly start: ConnectStart; readonly text: string } | undefined>(undefined)

  const client = start === "1" || start === "code" ? undefined : connectClient(start)
  const methods = client === undefined ? undefined : methodsFor(client, { mode, signIn, allowKey })
  const asked = method?.start === start ? method.method : undefined
  const chosen: ConnectMethod | undefined = methods === undefined ? (start === "code" || !signIn ? (allowKey ? "key" : undefined) : undefined)
    : asked !== undefined && methods[asked] ? asked : methods.preferred
  const withKey = chosen === "key"
  const shown = made?.start === start ? made : undefined
  const awaiting = isAwaitingApproval(session)
  const kept = useKeyShownOnce({ token: shown?.token, again: shown?.revealable, making: busy })

  // The names in use, so the new key gets a free one: read when a key is first in question, by a person who may.
  useEffect(() => {
    if (!withKey || !allowKey) return
    let live = true
    void keyNames(api).then((names) => { if (live) setTaken((now) => [...names, ...now]) })
    return () => { live = false }
  }, [api, withKey, allowKey])

  const target = pickedSpace ?? props.spaceId
  const space = spaces?.find((item) => item.id === target)
  // With sign-in the Space is named in what the person copies. One that could not be looked up stays the target, so the
  // agent still stops when it is not visible; one that is gone, or no Space at all, has to be settled first.
  const settled = spaces === undefined ? spacesError !== undefined : space !== undefined || (spaces.length > 0 && (target === undefined || more === true))
  // Write access is a choice for this client and Space, independent of the Space's contents.
  const reviews = edition.hasRoute("/reviews") && !noReview
  const role: AgentRole = writeGrant?.start === start && writeGrant.spaceId === space?.id ? writeGrant.role : "viewer"
  const access = role === "viewer" ? "read" : "write"
  const chooseWrite = (role: WritingRole | undefined) => {
    setWriteGrant(role === undefined || space === undefined ? undefined : { start, spaceId: space.id, role })
  }
  const name = start === "code" ? s("code.keyName", { time: keyStamp(new Date()) }) : suggestKeyName(client?.id, new Date(), taken)

  // Let the person choose what to copy. A credential must never be mistaken for setup instructions.
  const create = async () => {
    if (busy || space === undefined) return
    setBusy(true)
    setFailed(undefined)
    const now = new Date()
    const until = new Date(now.getTime() + QUICKSTART_KEY_DAYS * 86_400_000).toISOString()
    try {
      let key: Made
      if (start === "code") {
        const capabilities = access === "read" ? ACCESS_CAPABILITIES.read : QUICKSTART_CAPABILITIES
        const issued = await api.createKey({ actor_id: session.principal_id, name, grant_capabilities: capabilities, allowed_space_ids: [space.id], expires_at: until })
        key = { start, name: issued.name, token: issued.token, keyId: issued.id, capabilities, spaceId: space.id, expiresAt: issued.expires_at ?? until, personal: true, revealable: issued.revealable === true }
      } else {
        const request = { name, space_ids: [space.id], role }
        const issued = await (issue?.(request) ?? issueAgentKey(api, { principalId: session.principal_id, request, expiresInDays: QUICKSTART_KEY_DAYS, now }))
        // Only a key of the person carries the 90 days; an agent's own key is made without a date.
        key = { start, name: issued.name, token: issued.token, keyId: issued.keyId, capabilities: ROLE_CAPABILITIES[role], spaceId: space.id, personal: issued.personal, revealable: false, ...(issue === undefined && issued.personal ? { expiresAt: until } : {}) }
        setTaken((all) => [...all, issued.name])
      }
      setMade(key)
      onIssued()
    } catch (caught) {
      if (caught instanceof AgentKeysUnavailable) {
        setNoReview(true)
        setWriteGrant(undefined)
      }
      setFailed({ start, text: caught instanceof AgentKeysUnavailable ? t("connectAgent.reviewUnavailable") : reasonOfError(caught, t, language) })
    } finally {
      setBusy(false)
    }
  }
  const [tools, setTools] = useTools(session.principal_id, features)
  const keyUrl = (item: ConnectClient): string => (item.id === "claude" ? agentAddress(apiUrl, item, "key") : mcpUrl(apiUrl, tools))

  const panel = (children: ReactNode) => <section className="x-con-panel" aria-label={s("title")} data-start={start} data-method={chosen}>{children}</section>
  const again = () => { kept.release(shown?.token); setMade(undefined); setPickedSpace(undefined); setWriteGrant(undefined); setMethod(undefined); set(connectPatch("1"), { replace: true }) }

  if (shown !== undefined) {
    // A request made with the key was seen: it is in use.
    const openAgent: typeof onOpenAgent = (what) => { kept.release(shown.token); onOpenAgent(what) }
    const setup = client === undefined || shown.token === undefined ? undefined : agentSetup(client.id, { url: keyUrl(client), auth: "key", variable: keyVariable(shown.keyId) })
    const supportsPrompt = client === undefined || PROMPT_CLIENTS.has(client.id)
    return (
      <CopiedContext value={kept.copied}>
        <Inspector
          icon="agent" title={shown.name}
          meta={<CreatedMeta access={accessText(s, shown.capabilities, [shown.spaceId], spaces)} expires={shown.expiresAt === undefined ? undefined : s("expires", { date: formatDate(shown.expiresAt, language) })} />}
          foot={(
            <div className="x-con-foot">
              <button type="button" className="x-button" onClick={() => { kept.release(shown.token); onClose() }}>{t("common.done")}</button>
              <button type="button" className="x-button" onClick={again}>{s("another")}</button>
            </div>
          )}
        >
          {panel(
            <>
              <KeyWarning />
              <Secret key={shown.keyId} keyId={shown.keyId} token={shown.token} again={shown.revealable} />
              {shown.personal && start !== "code" && <p className="x-con-text">{t("connectAgent.personal")}</p>}
              {awaiting && <p className="x-con-note">{t("approval.pending")}</p>}
              {shown.token !== undefined && start === "code" && (
                <FirstCall
                  api={api} apiUrl={apiUrl} spaceId={shown.spaceId} spaces={spaces} keyId={shown.keyId} onOpenAgent={openAgent}
                  canWrite={!awaiting && offersProjectMemory(shown.capabilities)}
                />
              )}
              {shown.token !== undefined && start !== "code" && (
                <>
                  {supportsPrompt && (
                    <CopyAgentSetup apiUrl={apiUrl} spaceId={shown.spaceId} spaces={spaces} expectedKeyId={shown.keyId} client={client?.id === "other" ? undefined : client?.id} tools={client?.id === "other" ? tools : undefined} canWrite={!awaiting && offersProjectMemory(shown.capabilities)} />
                  )}
                  {(client === undefined || client.id === "other") && <UniversalMcp url={client === undefined ? mcpAddress(apiUrl) : keyUrl(client)} oauth={false} />}
                  {client !== undefined && (
                    <ManualSetup defaultOpen={!supportsPrompt}>
                      <Step n={1} title={setup?.kind === "command" ? s("step.run") : s("step.setup", { name: localText(client.name, language) })}>
                        {setup?.kind === "command"
                          ? <p className="x-con-text">{s(client.id === "codex" ? "manual.codexKey" : "manual.claudeKey")}</p>
                          : <Steps steps={client.keySteps?.(keyUrl(client)) ?? []} />}
                        {setup?.kind === "config" && <p className="x-con-text">{s("manual.configKey")}</p>}
                        {setup === undefined
                          ? <NamedCode label={s("address")} code={keyUrl(client)} />
                          : <Setup client={client} url={keyUrl(client)} setup={setup} />}
                        {setup?.kind === "command" && <Steps steps={client.keySteps?.(keyUrl(client)) ?? []} />}
                        {client.id !== "claude" && <Tools value={tools} choices={mcpToolChoices(features)} onChange={setTools} />}
                        <Requirements client={client} mode={mode} />
                      </Step>
                    </ManualSetup>
                  )}
                  <WaitForKey api={api} keyId={shown.keyId} onOpenAgent={openAgent} />
                </>
              )}
            </>,
          )}
        </Inspector>
      </CopiedContext>
    )
  }

  const failure = failed?.start === start && <p className="x-con-error" role="alert">{failed.text}</p>
  const chooser = spaces === undefined
    ? spacesError === undefined
      ? <div aria-busy="true"><Skeleton height={34} /></div>
      : (
        <p className="x-con-error" role="alert">
          {s("spaces.failed", { why: reasonOfError(spacesError, t, language) })}{" "}
          <button type="button" className="x-link" onClick={() => { loadSpaces(api, { force: true }).catch(() => undefined) }}>{t("common.retry")}</button>
        </p>
      )
    : spaces.length === 0
      ? <p className="x-con-text">{t("connectAgent.noSpace")}</p>
      : (
        <>
          <div className="x-con-row">
            <label htmlFor={`${id}-space`}>{s("space")}</label>
            <SpaceSelect id={`${id}-space`} spaces={spaces} value={space?.id ?? ""} missing={target !== undefined} disabled={busy} onChange={(next) => { setPickedSpace(next); setWriteGrant(undefined) }} />
          </div>
          <div className="x-con-row">
            <span id={`${id}-may`}>{s("may")}</span>
            <RadioGroup<"read" | "write"> labelledBy={`${id}-may`} value={access} disabled={busy || !space} onChange={(next) => { chooseWrite(next === "write" ? "editor" : undefined) }} options={[{ id: "read", label: s("read") }, { id: "write", label: s("write") }]} />
          </div>
          {access === "write" && withKey && start !== "code" && (
            <div className="x-con-row">
              <label htmlFor={`${id}-writes`}>{s("writes")}</label>
              <select id={`${id}-writes`} className="x-con-select" value={role} disabled={busy} onChange={(event) => { chooseWrite(event.target.value as WritingRole) }}>
                {WRITING_ROLES.filter((item) => item !== "editor_review" || reviews).map((item) => <option key={item} value={item}>{s(`writes.${item}`)}</option>)}
              </select>
            </div>
          )}
          {more === true && <p className="x-con-hint">{s("spaces.more", { n: spaces.length })}</p>}
        </>
      )
  const accessStep = <Step n={1} title={s("step.access")}>{chooser}</Step>
  const createButton = (
    <button type="button" className="x-button" aria-disabled={busy || space === undefined ? true : undefined} onClick={() => { void create() }}>{busy ? s("creating") : s("form.create")}</button>
  )
  const promptForSignIn = signIn && !withKey && start !== "code" && (client === undefined || PROMPT_CLIENTS.has(client.id))
  const setMethodTo = (next: ConnectMethod) => { setWriteGrant(undefined); setMethod({ start, method: next }); setFailed(undefined) }

  // Sign-in leads where there is one: a key is one link after it. The key keeps the buttons' focus as they move.
  const otherMethods = allowKey && methods?.key !== false && (
    <div className="x-con-methods" key="methods">
      {methods?.oauth && methods.key && (
        <button type="button" className={withKey ? "x-button" : "x-link"} disabled={busy} onClick={() => { setMethodTo(withKey ? "oauth" : "key") }}>{s(withKey ? "useSignIn" : "useKey")}</button>
      )}
      {chosen !== "oauth" && <button type="button" className="x-link" disabled={busy} onClick={() => { set(newKeyPatch()) }}>{s("manual.key")}</button>}
    </div>
  )

  return (
    <Inspector icon="agent" title={s("title")} foot={<div className="x-con-foot"><OpenDocs path={start === "code" ? "/quickstart" : "/agents"} /></div>}>
      {panel(
        <>
          {!allowKey && (!signIn || start === "code") && <p className="x-con-note">{s("keysDenied")}</p>}
          {chosen !== "oauth" && otherMethods}
          {withKey && (start === "other" || start === "1") && (
            <details className="x-con-existing">
              <summary>{s("existing.key")}</summary>
              <CopyAgentSetup apiUrl={apiUrl} spaceId={target} client="other" />
            </details>
          )}
          {start === "code" && <p className="x-con-text">{s("client.apiHint")} <button type="button" className="x-link" disabled={busy} onClick={() => { set(connectPatch("other"), { replace: true }) }}>{localText(connectClient("other").name, language)}</button></p>}
          {!promptForSignIn && (start === "other" || start === "1") && <UniversalMcp url={mcpAddress(apiUrl)} oauth={false} />}
          {start === "1" && failure}

          <h3 className="x-lab x-con-lab" id={`${id}-clients`}>{s("clients")}</h3>
          <RadioGroup<ConnectStart>
            labelledBy={`${id}-clients`} className="x-con-tiles" itemClass="x-con-tile" value={start} disabled={busy}
            onChange={(next) => { setWriteGrant(undefined); set(connectPatch(next), { replace: true }) }}
            options={TILES.map((item) => ({ id: item, label: item === "code" ? <>{s("client.code")} <span className="x-con-hint">API / SDK</span></> : localText(connectClient(item).name, language) }))}
          />

          {promptForSignIn && (
            <>
              <section aria-label={s("step.access")}>{chooser}</section>
              <CopyAgentSetup
                key={`setup-${start}-${access}`} method="oauth" apiUrl={apiUrl} client={start === "other" ? undefined : client?.id} spaceId={target} spaces={spaces}
                access={access} waiting={!settled} canWrite={!awaiting}
              />
            </>
          )}

          {start === "1" && !signIn && allowKey && <>{accessStep}{createButton}</>}

          {start === "code" && allowKey && (
            <>
              {accessStep}
              <Step n={2} title={s("step.key")}>
                <p className="x-con-text">{s("keyDays", { n: QUICKSTART_KEY_DAYS })}</p>
                {createButton}
                {failure}
              </Step>
            </>
          )}

          {client !== undefined && methods !== undefined && chosen === undefined && (signIn || allowKey) && (
            <p className="x-con-note">{t("connectAgent.unsupported", { name: localText(client.name, language) })}</p>
          )}

          {!promptForSignIn && chosen === "oauth" && client !== undefined && (
            <>
              <section aria-label={s("step.access")}>{chooser}</section>
              {settled && <p>{signInChoices(language, space?.name ?? target, access)}</p>}
              <SignInStep client={client} apiUrl={apiUrl} />
            </>
          )}
          {signIn && !withKey && start !== "code" && <WaitForSignIn key={start} api={api} principalId={session.principal_id} spaces={spaces} onConnected={onIssued} onOpenAgent={onOpenAgent} />}
          {promptForSignIn && start === "other" && <UniversalMcp url={mcpAddress(apiUrl)} oauth />}
          {promptForSignIn && client !== undefined && <SignInStep client={client} apiUrl={apiUrl} />}
          {chosen === "oauth" && otherMethods}

          {client !== undefined && methods !== undefined && withKey && (
            <>
              {accessStep}
              <Step n={2} title={s("step.key")}>
                {createButton}
                {failure}
                <Requirements client={client} mode={mode} />
              </Step>
            </>
          )}
        </>,
      )}
    </Inspector>
  )
}

/** Show manual configuration first for clients that cannot use the prompt. */
function ManualSetup({ children, defaultOpen }: { readonly children: ReactNode; readonly defaultOpen: boolean }) {
  const s = useStrings(CONNECT_STRINGS)
  const [open, setOpen] = useState(defaultOpen)
  return (
    <details className="x-con-manual" open={open} onToggle={(event) => { setOpen(event.currentTarget.open) }}>
      <summary>{s("prompt.manual")}</summary>
      {open && children}
    </details>
  )
}

/** The tool set, kept for this person in this browser. */
function useTools(principalId: string, features: ReadonlySet<string> | undefined): readonly [McpToolChoice, (choice: McpToolChoice) => void] {
  const [choice, setChoice] = useState(() => readMcpToolChoice(browserStorage(), principalId, mcpToolChoices(features)))
  const put = useCallback((next: McpToolChoice) => { setChoice(next); rememberMcpToolChoice(browserStorage(), principalId, next) }, [principalId])
  return [choice, put]
}

function SpaceSelect({ id, spaces, value, missing, disabled, onChange }: { readonly id: string; readonly spaces: readonly Space[]; readonly value: string; readonly missing: boolean; readonly disabled: boolean; readonly onChange: (id: string) => void }) {
  const s = useStrings(CONNECT_STRINGS)
  return (
    <select id={id} className="x-con-select" value={value} disabled={disabled} onChange={(event) => { onChange(event.target.value) }}>
      {value === "" && <option disabled value="">{s(missing ? "space.missing" : "prompt.select")}</option>}
      {spaces.map((space) => <option key={space.id} value={space.id}>{space.name}</option>)}
    </select>
  )
}

/** The client's own steps, as `connect-clients.ts` words them. */
function Steps({ steps }: { readonly steps: readonly LocalText[] }) {
  const { language } = useI18n()
  const [only] = steps
  if (only === undefined) return null
  if (steps.length === 1) return <p className="x-con-text">{localText(only, language)}</p>
  return <ol className="x-con-steps">{steps.map((step) => <li key={step.en}>{localText(step, language)}</li>)}</ol>
}

/** What has to be there first, where the client asks for more than its steps say. */
function Requirements({ client, mode }: { readonly client: ConnectClient; readonly mode: ConnectMode }) {
  const { language } = useI18n()
  const needs = [...client.requirements, ...(mode === "self-hosted" && client.selfHosted !== undefined ? [client.selfHosted] : [])]
  if (needs.length === 0) return null
  return <ul className="x-con-needs">{needs.map((item) => <li key={item.en}>{localText(item, language)}</li>)}</ul>
}

/** The command, or the entry with the file it goes into. The steps say to keep the other servers of the file. */
function Setup({ client, url, setup }: { readonly client: ConnectClient; readonly url: string; readonly setup: { readonly kind: "command" | "config"; readonly code: string } }) {
  const s = useStrings(CONNECT_STRINGS)
  const { t } = useI18n()
  const file = setup.kind === "config" ? configFile(client, url) : undefined
  return <NamedCode label={setup.kind === "command" ? t("connectAgent.command") : file === undefined ? s("config") : s("addTo", { file })} code={setup.code} />
}

/** Setting a client up with sign-in: its steps with the address alone, no key and no header. */
function SignInStep({ client, apiUrl }: { readonly client: ConnectClient; readonly apiUrl: string }) {
  const s = useStrings(CONNECT_STRINGS)
  const { language } = useI18n()
  const guide = connectGuide(client, { apiUrl, mode: "cloud", url: mcpAddress(apiUrl) })
  const setup = agentSetup(client.id, { url: guide.url })
  const steps = setup?.kind === "config" ? guide.steps.filter((step) => !step.en.includes(SPELLS_ENTRY)) : guide.steps
  const instructions = (
    <Step n={1} title={setup?.kind === "command" ? s("step.run") : s("step.setup", { name: localText(client.name, language) })}>
      <Steps steps={steps} />
      {guide.link !== undefined && <a className="x-button x-con-link" href={guide.link.href} target="_blank" rel="noreferrer noopener">{localText(guide.link.label, language)}</a>}
      {setup === undefined ? <NamedCode label={s("address")} code={guide.url} /> : <Setup client={client} url={guide.url} setup={setup} />}
      <Requirements client={client} mode="cloud" />
    </Step>
  )
  return (
    <>
      {PROMPT_CLIENTS.has(client.id) ? (
        <details key={client.id} className="x-con-manual">
          <summary>{s("prompt.manual")}</summary>
          {instructions}
        </details>
      ) : instructions}
    </>
  )
}

function Tools({ value, choices, onChange }: { readonly value: McpToolChoice; readonly choices: readonly McpToolChoice[]; readonly onChange: (choice: McpToolChoice) => void }) {
  const s = useStrings(CONNECT_STRINGS)
  const id = useId()
  return (
    <div className="x-con-row">
      <label htmlFor={id}>{s("tools")}</label>
      <select id={id} className="x-con-select" value={value} onChange={(event) => { onChange(event.target.value as McpToolChoice) }}>
        {choices.map((choice) => <option key={choice} value={choice}>{s(`tools.${choice}`, { n: MCP_TOOL_TOKENS_K[choice] })}</option>)}
      </select>
    </div>
  )
}
