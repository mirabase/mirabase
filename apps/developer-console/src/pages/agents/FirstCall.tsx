/** Both key panels offer agent setup and an optional, read-only API check. Neither needs the key's value. */
import { useId, useState } from "react"

import { useI18n, useStrings, type StringTables } from "../../i18n.ts"
import { keyVariable, readKeyCommand } from "../../key-env.ts"
import { firstRunSnippets, LANGUAGES, type Language } from "../../snippets.ts"
import { RadioGroup } from "../../x/RadioGroup.tsx"
import { Code, Step, WaitForKey } from "./connect-parts.tsx"
import { CONNECT_STRINGS } from "./connect.strings.ts"
import type { FirstCallProps } from "./contract.ts"
import { connectClient, localText, mcpAddress } from "../../connect-clients.ts"
import { UniversalMcp } from "./UniversalMcp.tsx"
import { CopyAgentSetup } from "./CopyAgentSetup.tsx"

const LANGUAGE_NAMES: Readonly<Record<Language, string>> = { curl: "curl", typescript: "TypeScript", python: "Python" }
/** The clients the prompt has steps of their own for. */
const PROMPT_CLIENTS = ["claude-code", "codex", "cursor", "vscode", "windsurf", "other"] as const

const MANUAL: StringTables<"summary" | "input"> = {
  en: {
    summary: "Test the API key with code",
    input: "Run this in Bash or Zsh first. Then copy the key above, paste it and press Enter. The key stays hidden. The check below won’t write to your Space.",
  },
  zh: {
    summary: "用代码验证 API Key",
    input: "先在 Bash 或 Zsh 中运行这条命令，再复制上方的 Key，粘贴并按回车。输入时不会显示 Key。下面的验证不会写入 Space。",
  },
  es: {
    summary: "Probar la clave de API con código",
    input: "Ejecuta primero este comando en Bash o Zsh. Después copia la clave de arriba, pégala y pulsa Intro. La clave quedará oculta. La comprobación no escribirá en tu Space.",
  },
}

export function FirstCall({ api, apiUrl, spaceId, spaces, keyId, replacedKeyId, canWrite = false, onOpenAgent }: FirstCallProps) {
  const s = useStrings(CONNECT_STRINGS)
  const manual = useStrings(MANUAL)
  const [language, setLanguage] = useState<Language>("curl")
  const { language: spoken } = useI18n()
  const id = useId()
  const [client, setClient] = useState("")
  const variable = keyVariable(keyId)
  const readKey = readKeyCommand(variable)
  const check = firstRunSnippets({ apiUrl, variable }).call[language]
  return (
    <>
      <UniversalMcp url={mcpAddress(apiUrl)} oauth={false} />
      <div className="x-con-row">
        <label htmlFor={id}>{s("clients")}</label>
        <select id={id} className="x-con-select" value={client} onChange={(event) => { setClient(event.target.value) }}>
          <option value="">{s("prompt.anyClient")}</option>
          {PROMPT_CLIENTS.map((item) => <option key={item} value={item}>{localText(connectClient(item).name, spoken)}</option>)}
        </select>
      </div>
      <CopyAgentSetup client={client === "" ? undefined : client} apiUrl={apiUrl} spaceId={spaceId} spaces={spaces} expectedKeyId={keyId} replacedKeyId={replacedKeyId} canWrite={canWrite} />
      <details className="x-con-manual">
        <summary>{manual("summary")}</summary>
        <Step n={1} title={s("call.variable")} copy={readKey}>
          <p className="x-con-text">{manual("input")}</p>
          <Code code={readKey} label={s("call.variable")} />
        </Step>
        <Step n={2} title={s("call.whoami")} copy={check}>
          <RadioGroup<Language> label={s("call.language")} value={language} onChange={setLanguage} options={LANGUAGES.map((id) => ({ id, label: LANGUAGE_NAMES[id] }))} />
          <Code code={check} label={s("call.whoami")} />
        </Step>
      </details>
      <WaitForKey api={api} keyId={keyId} onOpenAgent={onOpenAgent} />
    </>
  )
}
