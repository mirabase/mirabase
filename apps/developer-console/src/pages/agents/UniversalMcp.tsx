import { useStrings, type StringTables } from "../../i18n.ts"
import { NamedCode } from "./connect-parts.tsx"
import adapter from "./mirabase-stdio.mjs?raw"
import legacy from "./mirabase-legacy-sse.mjs?raw"

const HELP: StringTables<"browser" | "key" | "local" | "oauthBridge" | "keyBridge" | "download" | "entry" | "verify" | "antigravity" | "legacy" | "legacyHelp" | "legacyDownload"> = {
  en: {
    browser: "Add mirabase in your client’s MCP settings. Sign in and approve the Space and access in your browser.",
    antigravity: "In Antigravity, use serverUrl for a new entry. Keep an existing url. Choose Automatic, then Authenticate.",
    key: "Already have a key? Set Authorization to Bearer followed by a space and the key in your client’s secure header field. Keep it out of chat.",
    local: "Local command (stdio)",
    oauthBridge: "For clients that only run commands, this entry downloads the third-party mcp-remote bridge via npx. Use it only if you trust it with OAuth access. Sign in through your browser. The bridge caches authorization locally.",
    keyBridge: "Use Node.js 22+ and replace the path below. Pass the address above as MIRABASE_MCP_URL and your key as MIRABASE_AGENT_AUTH in the launcher’s secure environment. Never put the key in arguments.",
    download: "Download mirabase-stdio.mjs",
    entry: "mirabase command and arguments",
    verify: "Reload MCP and check access with mira.whoami or mira_list_spaces. No test files needed.",
    legacy: "Legacy HTTP + SSE",
    legacyHelp: "Only for older clients. Set MIRABASE_MCP_URL to the address above and run the command with Node.js 22+. Use the local /sse address it prints. Your client must send the same Bearer header on GET and POST. Stop with Ctrl+C.",
    legacyDownload: "Download mirabase-legacy-sse.mjs",
  },
  zh: {
    browser: "在客户端的 MCP 设置里添加 mirabase，在浏览器中登录并选择 Space 和权限。",
    antigravity: "Antigravity 新配置用 serverUrl，已有的 url 可保留。选 Automatic，再点 Authenticate。",
    key: "已有 Key 可直接使用。在客户端的安全请求头设置中填写 Authorization，值为 Bearer、一个空格和 Key。不要把 Key 发到聊天里。",
    local: "只支持本地命令（stdio）",
    oauthBridge: "这条配置会通过 npx 下载第三方工具 mcp-remote。确认信任它处理 OAuth 授权后再使用。登录后它会在本机缓存授权。",
    keyBridge: "需要 Node.js 22 或以上版本。把下方路径换成下载文件的绝对路径。在启动器的安全环境变量中，将 MIRABASE_MCP_URL 设为上方地址，将 MIRABASE_AGENT_AUTH 设为 Key。不要把 Key 写入参数。",
    download: "下载 mirabase-stdio.mjs",
    entry: "mirabase 命令与参数",
    verify: "刷新 MCP，用 mira.whoami 或 mira_list_spaces 核对权限和 Space，无需写入测试文件。",
    legacy: "旧版 HTTP + SSE",
    legacyHelp: "仅用于旧客户端。把 MIRABASE_MCP_URL 设为上方地址，用 Node.js 22 或以上版本运行下方命令，再把输出的本机 /sse 地址填入客户端。GET 和 POST 都需由客户端发送同一 Bearer 凭据。按 Ctrl+C 停止。",
    legacyDownload: "下载 mirabase-legacy-sse.mjs",
  },
  es: {
    browser: "Añade mirabase a los ajustes MCP de tu cliente. Inicia sesión y autoriza el Space y los permisos en el navegador.",
    antigravity: "En Antigravity, usa serverUrl al crear la entrada. Conserva url si ya existe. Elige Automatic y luego Authenticate.",
    key: "Si ya tienes una clave, usa el campo seguro del cliente. En Authorization escribe Bearer, un espacio y la clave. No la pegues en el chat.",
    local: "Comando local (stdio)",
    oauthBridge: "Esta entrada descarga el programa externo mcp-remote con npx. Úsalo solo si confías en él para gestionar OAuth. Guarda la autorización en tu equipo.",
    keyBridge: "Requiere Node.js 22 o posterior. Sustituye la ruta del archivo. En el entorno seguro del lanzador usa MIRABASE_MCP_URL para la dirección y MIRABASE_AGENT_AUTH para la clave. No pongas la clave en los argumentos.",
    download: "Descargar mirabase-stdio.mjs",
    entry: "Comando y argumentos de mirabase",
    verify: "Recarga MCP y comprueba el acceso con mira.whoami o mira_list_spaces. No necesitas archivos de prueba.",
    legacy: "HTTP + SSE antiguo",
    legacyHelp: "Solo para clientes antiguos. Define MIRABASE_MCP_URL con la dirección de arriba y usa Node.js 22 o posterior. Copia la dirección local /sse que aparezca. El cliente debe enviar el mismo encabezado Bearer en GET y POST. Detén el proceso con Ctrl+C.",
    legacyDownload: "Descargar mirabase-legacy-sse.mjs",
  },
}

function downloadAdapter(kind: "stdio" | "legacy-sse") {
  const link = document.createElement("a")
  link.href = URL.createObjectURL(new Blob([kind === "stdio" ? adapter : legacy], { type: "text/javascript" }))
  link.download = `mirabase-${kind}.mjs`
  link.click()
  setTimeout(() => { URL.revokeObjectURL(link.href) }, 30_000)
}

/** A single server entry, never a whole config file or a credential. */
export function UniversalMcp({ url, oauth }: { readonly url: string; readonly oauth: boolean }) {
  const s = useStrings(HELP)
  const entry = oauth
    ? { command: "npx", args: ["-y", "mcp-remote@0.16.6", url, "--transport", "http-only"] }
    : { command: "node", args: ["/absolute/path/mirabase-stdio.mjs"] }
  return (
    <section className="x-con-universal">
      <NamedCode label="MCP (Streamable HTTP)" code={url} />
      <p className="x-con-text">{s(oauth ? "browser" : "key")}</p>
      {oauth && <p className="x-con-hint">{s("antigravity")}</p>}
      <details className="x-con-local" key={String(oauth)}>
        <summary>{s("local")}</summary>
        <p className="x-con-text">{s(oauth ? "oauthBridge" : "keyBridge")}</p>
        {!oauth && <button className="x-button" type="button" onClick={() => { downloadAdapter("stdio") }}>{s("download")}</button>}
        <NamedCode label={s("entry")} code={JSON.stringify(entry, null, 2)} />
        <p className="x-con-hint">{s("verify")}</p>
      </details>
      {!oauth && (
        <details className="x-con-legacy">
          <summary>{s("legacy")}</summary>
          <p className="x-con-text">{s("legacyHelp")}</p>
          <button className="x-button" type="button" onClick={() => { downloadAdapter("legacy-sse") }}>{s("legacyDownload")}</button>
          <NamedCode label={s("legacy")} code="node /absolute/path/mirabase-legacy-sse.mjs --start" />
        </details>
      )}
    </section>
  )
}
