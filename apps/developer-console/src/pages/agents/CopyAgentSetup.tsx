import { useContext, useId, useState } from "react"

import { agentPrompt, signInChoices, type PromptAccess } from "../../agent-prompt.ts"
import { keyVariable, readKeyCommand } from "../../key-env.ts"
import type { McpToolChoice } from "../../mcp-toolsets.ts"
import type { Space } from "../../api.ts"
import { useI18n, useStrings } from "../../i18n.ts"
import { notify } from "../../shell/notices.tsx"
import { copyText } from "../../x/copy.ts"
import { CopiedContext, NamedCode } from "./connect-parts.tsx"
import { CONNECT_STRINGS } from "./connect.strings.ts"

type Props = {
  readonly apiUrl: string
  readonly spaceId: string | undefined
  readonly spaces?: readonly Pick<Space, "id" | "name">[] | undefined
  readonly expectedKeyId?: string | undefined
  readonly replacedKeyId?: string | undefined
  readonly client?: string | undefined
  readonly tools?: McpToolChoice | undefined
  readonly method?: "key" | "oauth"
  /** With sign-in: what the person chose to grant on the sign-in page. */
  readonly access?: PromptAccess
  /** With sign-in: there is no Space to name yet, so there is nothing to copy or to say about the sign-in page. */
  readonly waiting?: boolean
  readonly canWrite?: boolean
}

/** No token prop. Copying setup instructions cannot dismiss the one-time key warning, and brings it back after the key was copied. */
export function CopyAgentSetup({ apiUrl, spaceId, spaces, expectedKeyId, replacedKeyId, client, tools, method = "key", access = "read", waiting = false, canWrite = false }: Props) {
  const { language } = useI18n()
  const s = useStrings(CONNECT_STRINGS)
  const copiedText = useContext(CopiedContext)
  const id = useId()
  const [picked, setPicked] = useState("")
  const [optIn, setOptIn] = useState<string>()
  const [result, setResult] = useState<{ text: string; ok: boolean }>()
  const supported = client === undefined || client === "codex" || client === "claude-code"
  const oauth = method === "oauth"
  // With sign-in the panel asks for the Space itself.
  const canChoose = !oauth && supported && canWrite && spaceId === undefined && spaces !== undefined && spaces.length > 0
  const target = spaceId ?? (canChoose ? spaces?.find((space) => space.id === picked)?.id : undefined)
  const label = spaces?.find((space) => space.id === target)?.name || target
  const mayRemember = supported && canWrite && target !== undefined && (!oauth || access === "write")
  const projectMemory = mayRemember && optIn === target
  const prompt = agentPrompt(method, { apiUrl, language, spaceId: target, spaceName: label, expectedKeyId, replacedKeyId, client, tools, access, projectMemory })
  const copied = result?.text === prompt ? result.ok : undefined
  return (
    <section className="x-con-prompt">
      {oauth ? !waiting && <p>{signInChoices(language, label, access)}</p> : (
        <>
          <NamedCode label={s("prompt.setKey")} code={readKeyCommand(keyVariable(expectedKeyId))} />
          <p className="x-con-text">{s("prompt.setKeyHint")}</p>
          <p>{s("prompt.paste")}</p>
          <p className="x-con-text">{s("prompt.secret")} {supported && s("prompt.skill")}</p>
        </>
      )}
      {canChoose && (
        <div className="x-con-row">
          <label htmlFor={id}>{s("prompt.chooseSpace")}</label>
          <select id={id} className="x-con-select" value={target ?? ""} onChange={(event) => { setPicked(event.target.value); setOptIn(undefined) }}>
            <option value="">{s("prompt.select")}</option>
            {spaces.map((space) => <option key={space.id} value={space.id}>{space.name}</option>)}
          </select>
        </div>
      )}
      {mayRemember && (
        <label className="check">
          <input type="checkbox" checked={projectMemory} onChange={(event) => { setOptIn(event.target.checked ? target : undefined) }} />
          <span>{s("prompt.memory")}<span className="x-con-hint">{s("prompt.memoryHint", { space: label ?? target })}</span></span>
        </label>
      )}
      <button type="button" className="x-button" data-primary={oauth ? "true" : undefined} disabled={waiting} onClick={() => {
        void copyText(prompt, "text", { notify, language }).then((ok) => { setResult({ text: prompt, ok }); if (ok) copiedText(prompt) })
      }}><i className="x-icon" data-icon="copy" data-size="12" aria-hidden="true" />{s("prompt.copy")}</button>
      {copied !== undefined && <p className="x-con-hint" role="status">{s(copied ? "prompt.copied" : "prompt.fallback")}</p>}
      {!waiting && (
        <details key={copied === false ? "fallback" : "preview"} open={copied === false}>
          <summary>{s("prompt.preview")}</summary>
          <pre className="x-con-code" tabIndex={0}>{prompt}</pre>
        </details>
      )}
    </section>
  )
}
