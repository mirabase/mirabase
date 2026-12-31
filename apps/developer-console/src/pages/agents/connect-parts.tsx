/**
 * What "Connect agent" and "New API key" share: a numbered step, a box of code with Copy, the key while it is shown,
 * the line that waits for the first request, and the words for what a key may do.
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react"

import { createAccessApi } from "../../access-api.ts"
import type { Api, Capability, Space } from "../../api.ts"
import { clientOfName, connectClient, localText } from "../../connect-clients.ts"
import { useI18n, useStrings } from "../../i18n.ts"
import { notify } from "../../shell/notices.tsx"
import { formatDateTime, formatTimestamp } from "../../time.ts"
import { docsUrl } from "../../ui.tsx"
import { useLeaveQuestion, useUnsavedWork } from "../../unsaved.ts"
import { copyText } from "../../x/copy.ts"
import { reasonOfError } from "../../x/errors.ts"
import { useMayLeave } from "../../x/Inspector.tsx"
import { useMaskedKey } from "../key-visibility.ts"
import { CONNECT_STRINGS, type ConnectKey } from "./connect.strings.ts"
import type { ConnectPanelProps } from "./contract.ts"
import { lookAtKey, lookForSignIn, watchFirstRequest, type Seen, type WaitState } from "./first-request.ts"
import { AGENTS_STRINGS } from "./strings.ts"
import "./connect.css"

type Say = (key: ConnectKey, params?: Readonly<Record<string, string | number>>) => string

/** Hears every text a Copy of the panel put on the clipboard. */
export const CopiedContext = createContext<(text: string) => void>(() => undefined)

/**
 * Holds a panel while leaving it would lose a key: one is being made, or one is on screen that is not shown again and
 * is not on the clipboard. `again`: an Owner or Admin can show it later, so nothing is lost. `copied` hears each text
 * copied: the key lets the panel go, and any other text holds it again, for it took the key's place on the clipboard.
 * `release` lets the panel go for good: Done says that the person has the key.
 */
export function useKeyShownOnce({ token, again = false, making }: { readonly token: string | undefined; readonly again?: boolean | undefined; readonly making: boolean }): {
  readonly copied: (text: string) => void; readonly release: (token: string | undefined) => void
} {
  const [safe, setSafe] = useState<string | undefined>(undefined)
  // Read at once: Done closes the panel in the same step that releases it.
  const now = useRef<string | undefined>(undefined)
  const release = (known: string | undefined) => { now.current = known; setSafe(known) }
  useMayLeave(() => making || (token !== undefined && !again && now.current !== token))
  useUnsavedWork(making || (token !== undefined && !again && safe !== token))
  return { release, copied: (text) => { if (token !== undefined) release(text === token ? token : undefined) } }
}

/** Why the panel's foot asks `Keep editing | Discard`: said while the question is there. */
export function KeyWarning() {
  const s = useStrings(AGENTS_STRINGS)
  const { asked } = useLeaveQuestion()
  return asked ? <p className="x-con-leave" role="alert">{s("secret.leave")}</p> : null
}

/** A numbered step: its heading, with Copy at the right when the step is one box of code. */
export function Step({ n, title, copy, children }: { readonly n: number; readonly title: string; readonly copy?: string | undefined; readonly children: ReactNode }) {
  return (
    <section className="x-con-step" data-step={n} aria-label={title}>
      <div className="x-con-step-head">
        <span className="x-con-n" aria-hidden="true">{n}</span>
        <h3>{title}</h3>
        {copy !== undefined && <CopyCode value={copy} what={title} />}
      </div>
      {children}
    </section>
  )
}

export function CopyCode({ value, what, onCopied }: { readonly value: string; readonly what: string; readonly onCopied?: (() => void) | undefined }) {
  const s = useStrings(CONNECT_STRINGS)
  const { t, language } = useI18n()
  const copied = useContext(CopiedContext)
  return (
    <button type="button" className="x-con-copy" aria-label={s("copyOf", { what })} onClick={() => { void copyText(value, "text", { notify, language }).then((done) => { if (done) { copied(value); onCopied?.() } }) }}>
      <i className="x-icon" data-icon="copy" data-size="12" aria-hidden="true" />{t("common.copy")}
    </button>
  )
}

/** Code as it is copied, whole. Long lines scroll inside the box; the box takes the focus so the keyboard can scroll it. */
export function Code({ code, label }: { readonly code: string; readonly label: string }) {
  return <pre className="x-con-code" tabIndex={0} role="region" aria-label={label}>{code}</pre>
}

/** A box with its own small heading and Copy, where a step has more than one. */
export function NamedCode({ code, label }: { readonly code: string; readonly label: string }) {
  return (
    <div className="x-con-named">
      <div className="x-con-named-head"><span>{label}</span><CopyCode value={code} what={label} /></div>
      <Code code={code} label={label} />
    </div>
  )
}

/**
 * The key, while its panel is open: it is in no store, no storage and no address, and it is gone with the panel. It
 * takes the focus, for the button that made it is no longer there.
 */
export function Secret({ token, keyId, again = false }: { readonly token: string | undefined; readonly keyId: string; readonly again?: boolean }) {
  const s = useStrings(CONNECT_STRINGS)
  const { t } = useI18n()
  const { revealed, display, toggle } = useMaskedKey(token)
  const box = useRef<HTMLDivElement>(null)
  const [onClipboard, setOnClipboard] = useState(false)
  useEffect(() => { box.current?.focus() }, [])
  const lead = token === undefined ? t("keys.tokenMissing") : s(again ? "secret.again" : "secret.once")
  return (
    <div ref={box} className="x-con-secret" tabIndex={-1} role="group" aria-label={lead}>
      <p className="x-con-text">{lead}</p>
      {token !== undefined && (
        <div className="x-con-secret-box">
          <code tabIndex={0} role="region" aria-label={s("secret")}>{display}</code>
          <button type="button" className="x-con-copy" aria-pressed={revealed} onClick={toggle}>{s(revealed ? "secret.hide" : "secret.show")}</button>
          <CopyCode value={token} what={s("secret")} onCopied={() => { setOnClipboard(true) }} />
        </div>
      )}
      {onClipboard && <p className="x-con-hint" role="status">{s("secret.clear")}</p>}
      {/* The setup prompt has the agent compare this ID; it is not a secret. */}
      <p className="x-con-hint">{s("secret.id")} <code>{keyId}</code></p>
    </div>
  )
}

/** The meta line of a new key: Created, what it may do, when it expires. */
export function CreatedMeta({ access, expires }: { readonly access: string; readonly expires?: string | undefined }) {
  const s = useStrings(CONNECT_STRINGS)
  return (
    <>
      <span className="x-con-created"><i className="x-dot" data-tone="ok" aria-hidden="true" />{s("created")}</span>
      <span>{access}</span>
      {expires !== undefined && <span>{expires}</span>}
    </>
  )
}

/** `Reads and writes Product docs`: from what the key was given. */
export function accessText(s: Say, capabilities: readonly Capability[], spaceIds: readonly string[] | undefined, spaces: readonly Space[] | undefined): string {
  const names = spaceIds?.map((id) => spaces?.find((space) => space.id === id)?.name ?? id)
  const where = names === undefined ? s("allSpaces") : names.length <= 2 ? names.join(", ") : s("nSpaces", { n: names.length })
  const reads = capabilities.includes("knowledge:read")
  const writes = capabilities.includes("knowledge:write")
  return s(reads && writes ? "access.readWrite" : reads ? "access.read" : writes ? "access.write" : "access.other", { spaces: where })
}

export function OpenDocs({ path }: { readonly path: string }) {
  const s = useStrings(CONNECT_STRINGS)
  const { language } = useI18n()
  return <a className="x-button" href={docsUrl(language, path)} target="_blank" rel="noopener noreferrer">{s("openDocs")}</a>
}

type OnOpen = ConnectPanelProps["onOpenAgent"]

/** Waits for the first request made with a key. */
export function WaitForKey({ api, keyId, onOpenAgent }: { readonly api: Api; readonly keyId: string; readonly onOpenAgent: OnOpen }) {
  const look = useMemo(() => lookAtKey(createAccessApi(api), keyId), [api, keyId])
  return <Waiting look={look} onOpenAgent={onOpenAgent} />
}

/** Waits for a sign-in that was not there when the line was drawn, then for its first request. */
export function WaitForSignIn({ api, principalId, spaces, onConnected, onOpenAgent }: {
  readonly api: Api; readonly principalId: string; readonly spaces: readonly Space[] | undefined; readonly onConnected: () => void; readonly onOpenAgent: OnOpen
}) {
  const look = useMemo(() => lookForSignIn(api, principalId), [api, principalId])
  return <Waiting look={look} signIn spaces={spaces} onConnected={onConnected} onOpenAgent={onOpenAgent} />
}

function Waiting({ look, signIn = false, spaces, onConnected, onOpenAgent }: { readonly look: () => Promise<Seen>; readonly signIn?: boolean; readonly spaces?: readonly Space[] | undefined; readonly onConnected?: () => void; readonly onOpenAgent: OnOpen }) {
  const s = useStrings(CONNECT_STRINGS)
  const { t, language } = useI18n()
  const [now, setNow] = useState<WaitState>({ state: "waiting" })
  const [turn, setTurn] = useState(0)
  const connected = useRef(onConnected)
  connected.current = onConnected
  const told = useRef(false)
  useEffect(() => {
    told.current = false
    setNow({ state: "waiting" })
    return watchFirstRequest({
      look,
      hidden: () => document.visibilityState === "hidden",
      onState: (next) => {
        setNow(next)
        if (!told.current && (next.state === "idle" || next.state === "seen")) { told.current = true; connected.current?.() }
      },
    })
  }, [look, turn])
  const why = now.state === "retrying" || now.state === "never" ? reasonOfError(now.error, t, language) : ""
  const who = now.state === "seen" || now.state === "idle" ? now.who : undefined
  const known = who?.client === undefined ? undefined : clientOfName(who.client)
  const client = known === undefined ? who?.client : localText(connectClient(known).name, language)
  const connectedAs = client ?? s("yourAgent")
  const line = now.state === "seen"
    ? "keyId" in now.what
      ? s(client === undefined ? (now.first ? "key.used" : "key.used.last") : (now.first ? "key.usedBy" : "key.usedBy.last"), { client: client ?? "", time: formatDateTime(now.at, language) })
      : s(now.first ? "connected" : "connected.last", { client: connectedAs, time: formatDateTime(now.at, language) })
    : now.state === "idle" ? s("connected.idle", { client: connectedAs })
      : now.state === "retrying" ? s("check.retry", { why })
        : now.state === "paused" ? s(signIn ? "check.paused.signIn" : "check.paused")
          : now.state === "never" ? s(signIn ? "check.never.signIn" : "check.never", { why }) : s(signIn ? "waiting.signIn" : "waiting.key")
  return (
    <div className="x-con-wait" data-state={now.state} data-testid="first-request">
      <i className="x-dot" data-tone={now.state === "seen" || now.state === "idle" ? "ok" : now.state === "never" || now.state === "paused" ? undefined : now.state === "retrying" ? "bad" : "info"} aria-hidden="true" />
      <span role="status" title={now.state === "seen" ? formatTimestamp(now.at, language) : undefined}>
        {line}
        {who?.access !== undefined && (
          <span className="x-con-hint">{accessText(s, who.access.capabilities, who.access.spaces === "all" ? undefined : who.access.spaces, spaces)}</span>
        )}
        {signIn && (now.state === "waiting" || now.state === "paused") && (
          <span className="x-con-hint">{s("check.reuse")}</span>
        )}
      </span>
      {now.state === "paused" && <button type="button" className="x-button" onClick={() => { setTurn((last) => last + 1) }}>{s("check.again")}</button>}
      {(now.state === "seen" || now.state === "idle") && <button type="button" className="x-button" onClick={() => { onOpenAgent(now.what) }}>{s("openAgent")}</button>}
    </div>
  )
}
