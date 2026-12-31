/** Both key panels offer agent setup and an optional, read-only API check. Neither needs the key's value. */
import { useState } from "react"

import { useStrings, type StringTables } from "../../i18n.ts"
import { firstRunSnippets, LANGUAGES, type Language } from "../../snippets.ts"
import { RadioGroup } from "../../x/RadioGroup.tsx"
import { Code, Step, WaitForKey } from "./connect-parts.tsx"
import { CONNECT_STRINGS } from "./connect.strings.ts"
import type { FirstCallProps } from "./contract.ts"
import { mcpAddress } from "../../connect-clients.ts"
import { UniversalMcp } from "./UniversalMcp.tsx"
import { CopyAgentSetup } from "./CopyAgentSetup.tsx"

const LANGUAGE_NAMES: Readonly<Record<Language, string>> = { curl: "curl", typescript: "TypeScript", python: "Python" }
const READ_KEY = "read -rs MIRABASE_API_KEY && export MIRABASE_API_KEY"

const MANUAL: StringTables<"summary" | "input"> = {
  en: {
    summary: "Test the API key with code",
    input: "Run this in Bash or Zsh, then paste the key and press Enter. The key stays hidden. The check below won’t write to your Space.",
  },
  zh: {
    summary: "用代码验证 API Key",
    input: "在 Bash 或 Zsh 中运行这条命令，再粘贴 Key 并按回车。输入时不会显示 Key。下面的验证不会写入 Space。",
  },
  es: {
    summary: "Probar la clave de API con código",
    input: "Ejecuta este comando en Bash o Zsh, pega la clave y pulsa Intro. La clave quedará oculta. La comprobación no escribirá en tu Space.",
  },
}

export function FirstCall({ api, apiUrl, spaceId, spaces, keyId, canWrite = false, onOpenAgent }: FirstCallProps) {
  const s = useStrings(CONNECT_STRINGS)
  const manual = useStrings(MANUAL)
  const [language, setLanguage] = useState<Language>("curl")
  const check = firstRunSnippets({ apiUrl }).call[language]
  return (
    <>
      <UniversalMcp url={mcpAddress(apiUrl)} oauth={false} />
      <CopyAgentSetup apiUrl={apiUrl} spaceId={spaceId} spaces={spaces} expectedKeyId={keyId} canWrite={canWrite} />
      <details className="x-con-manual">
        <summary>{manual("summary")}</summary>
        <Step n={1} title={s("call.variable")} copy={READ_KEY}>
          <p className="x-con-text">{manual("input")}</p>
          <Code code={READ_KEY} label={s("call.variable")} />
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
