/**
 * An agent receives setup instructions, never a credential. The key and prompt have separate copy buttons.
 * Keep the installer pinned to a published version (scripts/check-installer-pin.mjs). The console can ship
 * before npm does, so the prompt also carries the exact same Markdown for clients missing the skill.
 */
import type { Language } from "./i18n.ts"
import { DEFAULT_KEY_VARIABLE, keyVariable, readKeyCommand } from "./key-env.ts"
import { mcpUrl, type McpToolChoice } from "./mcp-toolsets.ts"
import { claudeKeyCommand, codexKeyCommand, whoamiCommand } from "./snippets.ts"

export const INSTALLER_VERSION = "0.12.0"
export const INSTALL_COMMAND = `npx -y @mirabase/mcp@${INSTALLER_VERSION} install`
const HOSTS = ["claude-code", "codex", "cursor", "windsurf", "vscode"]
type Method = "oauth" | "key"

type Setup = {
  readonly apiUrl: string
  readonly tools?: McpToolChoice | undefined
  readonly language: Language
  readonly client?: string | undefined
  readonly spaceId?: string | undefined
  /** The name the sign-in page lists the Space under; the page does not show its ID. */
  readonly spaceName?: string | undefined
  readonly expectedKeyId?: string | undefined
  /** The key this one replaces: the client's entry still names that key's variable. */
  readonly replacedKeyId?: string | undefined
  readonly projectMemory?: boolean | undefined
  readonly skill: string
}

/** Explicit origin even on Cloud: a shell may have MIRABASE_API_URL set to a different deployment. */
function deployment(apiUrl: string): string {
  const url = new URL(apiUrl)
  if (!/^https?:$/u.test(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("Expected an API address")
  return url.href.replace(/\/+$/u, "")
}

/**
 * The command that sets one client up, or `undefined` for a client without one. Claude Code with a key does not go
 * through the installer: version 0.12.0 prints a command in which the shell would write the key itself into the
 * arguments and Claude Code's configuration.
 */
export function installCommand(apiUrl: string, client: string | undefined, method: Method, variable: string = keyVariable(undefined)): string | undefined {
  const address = deployment(apiUrl)
  if (!client || !HOSTS.includes(client)) return undefined
  if (client === "claude-code" && method === "key") return claudeKeyCommand(mcpUrl(address, "full"), variable)
  const target = /^[\w./:@%+=,-]+$/u.test(address) ? address : `'${address.replaceAll("'", "'\\''")}'`
  // Do not reuse the server's MIRABASE_API_KEY. The agent's own variable also works in Cursor's filtered shell.
  const keyOption = method === "key" ? ` --key-env ${variable}` : ""
  return `${INSTALL_COMMAND} --auth ${method} --host ${client} --api-url ${target}${keyOption} --tools full --keep-existing --yes`
}

/**
 * `Docs (col_1)`. A name is text a member typed: control characters, line breaks and quotation marks are taken out, so it
 * stays inside its quotes and cannot read as another line of the prompt.
 */
function spaceLabel(language: Language, id: string, name: string | undefined): string {
  const plain = (name ?? "").replace(/[\p{Cc}\p{Cf}\p{Z}]+/gu, " ").replace(/["“”«»`]/gu, "").trim()
  const short = [...plain].slice(0, 80).join("").trim()
  if (short === "" || short === id) return id
  return language === "zh" ? `${short}（${id}）` : `${short} (${id})`
}

/** The same consent instructions appear beside the opt-in and in the prompt. Write includes proposals for review. */
export function projectMemoryConsent(language: Language, space: string): string {
  if (language === "zh") return `在浏览器授权时，只选“${space}”，取消勾选“仅授予只读权限”，再勾选“写入”。提交待审核记忆无需勾选“记忆”。`
  if (language === "es") return `Al autorizar en el navegador, elige solo «${space}», desmarca «Limitar el acceso a solo lectura» y marca «Escritura». Para enviar recuerdos a revisión, deja «Memoria» sin marcar.`
  return `In the browser, select only “${space}”, clear “Limit access to read-only” and select “Write”. Leave “Memory” unchecked to submit memories for review.`
}

function memoryApproval(language: Language, space: string): string {
  const steps = projectMemoryConsent(language, space)
  if (language === "zh") return `如果需要新授权，先提醒我按以下步骤操作。${steps} 如果已有连接缺少所需权限，保持原样，先征得我同意再重新授权。`
  if (language === "es") return `Si hace falta una autorización nueva, recuérdame estos pasos. ${steps} Si una conexión existente carece de permisos, consérvala y pide mi aprobación antes de volver a autorizarla.`
  return `If a new sign-in is needed, remind me of these steps first. ${steps} If an existing connection lacks access, leave it unchanged and ask me before reauthorizing.`
}

const SKILL_FILE: Readonly<Record<string, string>> = {
  codex: "~/.agents/skills/mirabase/SKILL.md",
  "claude-code": "~/.claude/skills/mirabase/SKILL.md",
}

/** What the steps are written from. An absent part leaves its step or sentence out. */
type Facts = {
  /** The endpoint to add, with the chosen tools, and the plain one it is compared with. */
  readonly address: string
  readonly endpoint: string
  /** No installer for this client: it is set up in its own MCP settings. */
  readonly manual: boolean
  /** The client was not named: the prompt goes to whichever one the person pastes it into. */
  readonly anyClient: boolean
  readonly variable: string
  readonly readKey: string
  /** The whole command that asks who the key is, with the key out of its arguments. */
  readonly whoami: string
  readonly keyId: string | undefined
  readonly replacedKeyId: string | undefined
  readonly lean: boolean
  readonly skillFile: string | undefined
  /** The Space as text for the person, and its bare ID. */
  readonly space: string | undefined
  readonly spaceId: string | undefined
}

type Text = {
  readonly intro: string
  readonly manual: (facts: Facts) => string
  readonly existing: (facts: Facts) => string
  readonly oauth: (facts: Facts) => string
  readonly key: (facts: Facts) => string
  /** How to send the key without an installer. */
  readonly keyHeader: (facts: Facts) => string
  readonly keyId: (facts: Facts) => string
  /** What to do with an entry that already reads another key: the one change to make in it, once the person agrees. */
  readonly otherKey: (facts: Facts) => string
  readonly oauthPrinted: string
  readonly claudeKey: string
  readonly reload: string
  readonly skill: (facts: Facts) => string
  readonly verify: (facts: Facts) => string
  readonly memory: (facts: Facts) => string
  readonly noMemory: string
}

const TEXTS: Readonly<Record<Language, Text>> = {
  zh: {
    intro: "请帮我连接 Mirabase。先检查当前客户端的配置。只配置这个客户端，保留已有连接、项目文件和其他服务。地址或身份冲突时请停下说明。",
    manual: ({ address }) => `使用当前客户端自带的 MCP 设置添加或复用 mirabase，选择 Streamable HTTP，地址为 ${address}。查当前客户端的配置格式，只合并这一项。`,
    existing: ({ endpoint }) => `先检查同一部署的已有连接。${endpoint} 和 ${endpoint}/full 均可提供完整工具，保留已配置的路径和授权，不因路径不同要求重配。不要覆盖其他部署、身份或权限范围。`,
    oauth: ({ manual }) => `我选择浏览器 OAuth。新建连接时不要手动设置 Authorization，也不要填空的 Bearer。已有连接的认证方式不同时，停下说明。${manual ? "从当前客户端的 MCP 服务启动授权。在 Antigravity 只检查 mirabase 一项。保留现有 url 或 serverUrl。缺少时用 serverUrl 新建，选 Automatic，再点 Authenticate。若只支持 stdio，可在我确认信任第三方工具后使用命令 npx，参数依次为 -y、mcp-remote@0.16.6、上方完整地址、--transport、http-only。该工具会在本机缓存授权，不要自行切换凭据。" : "如无可用的现有连接，运行下方命令。"}由我选择 Space 和权限。不要改用 API Key。`,
    key: ({ variable, readKey }) => `使用我已有的 API Key，从环境变量 ${variable} 读取。先只检查变量是否已设置、是否以 mb_ 开头。不要在聊天中索取 Key，也不要显示、另存或新建 Key。如果变量未设置或开头不对，把下面这条命令发给我，然后停下。提醒我先在 Bash 或 Zsh 中运行命令，再复制并粘贴 Key：\n\n${readKey}\n\n这个变量只在该终端中有效，新开终端需要重新输入 Key。已经在运行的客户端读不到之后设置的变量。请让我退出当前客户端，从同一个终端重新启动，再粘贴一次本提示词。从程序坞或菜单打开的应用读不到这个变量。`,
    keyHeader: ({ address, variable, anyClient }) => `${anyClient ? `仅在当前客户端还没有 mirabase 配置时添加。如果你是 Claude Code，原样运行：\n\n${claudeKeyCommand(address, variable)}\n\n如果你是 Codex，运行：\n\n${codexKeyCommand(address, variable)}\n\n其他客户端通过` : "通过"}安全凭据设置，在 Authorization 请求头中以 Bearer 令牌引用这个变量。不要执行会把 Key 展开到参数的命令。如果客户端只支持 stdio，请停下，让我在控制台的“只支持本地命令（stdio）”中下载 mirabase-stdio.mjs 并告诉你文件路径。用 node 运行它，将 MIRABASE_MCP_URL 设为 ${address}。${variable === DEFAULT_KEY_VARIABLE ? `它只从启动环境中的 ${variable} 读取 Key。` : `它只读取 ${DEFAULT_KEY_VARIABLE}，请在启动环境中让 ${DEFAULT_KEY_VARIABLE} 引用 ${variable} 的值，不要写入 Key 本身。`}`,
    keyId: ({ whoami, keyId, lean }) => lean
      ? `先在本机原样运行下面的只读命令。它不会把 Key 放进进程参数：\n\n${whoami}\n\n确认 key.id 为 ${keyId}，与控制台中 Key 下方的 ID 相同。连接后用 mira_list_spaces 核实范围。无法单独确认 MCP 使用的 Key ID 时请明确标为未验证，禁止写入。`
      : `先在本机原样运行下面的只读命令。它不会把 Key 放进进程参数：\n\n${whoami}\n\n连接后再用 mira.whoami 核对。两次都必须确认 key.id 为 ${keyId}，与控制台中 Key 下方的 ID 相同。无法确认或不一致就停下，不要沿用旧 Key。`,
    otherKey: ({ variable, replacedKeyId }) => `${replacedKeyId === undefined ? "" : `这个 Key 用来替换 ${replacedKeyId}。`}如果同一部署已有 mirabase 配置，但它从其他变量读取 Key，或直接保存了 Key，它仍会使用原来的 Key。请说明这一点，不要显示 Key，并等我同意。我同意后，只把这一处改为引用 ${variable}，地址、路径和其他设置都不变，也不要再添加一项。这是对已有配置唯一允许的改动。我不同意就停下。`,
    oauthPrinted: "如果安装器只打印了 Claude Code 的配置命令，核对后按用户范围执行。需要登录时在 Claude Code 用 /mcp → mirabase → Authenticate，Codex 用 codex mcp login mirabase。",
    claudeKey: "没有 mirabase 连接时，原样运行上面的命令并保留单引号。这样 Claude Code 保存的是变量名，不是 Key。不要执行会把 Key 展开到参数的命令。",
    reload: "刷新 MCP 服务或开启新会话，确认工具已经加载。仅写入配置、完成登录和实际可调用是三个不同状态。若连接失败，报告失败步骤和去除敏感内容的错误，不要仅因当前对话没工具就认定授权失败。",
    skill: ({ skillFile }) => `${skillFile === undefined ? `仅限 Codex（${SKILL_FILE["codex"]}）和 Claude Code（${SKILL_FILE["claude-code"]}）：如果当前客户端的技能文件不存在，` : `如果 ${skillFile} 不存在，`}把文末的 Markdown 原样保存到该位置。不要覆盖已有技能，不启用对话上传或 hooks。`,
    verify: ({ space }) => `只读验证。调用 mira.whoami 并核对可见 Space。如果只有精简工具，用 mira_list_spaces 核对范围。仅凭空间列表无法核实身份或写权限，未核实前不要启用自动记忆。${space === undefined ? "列出可用范围。" : `核对目标 Space“${space}”，不可见时停止，不要改用其他空间。`}不要写入示例、测试文件或记忆。若需重启，先告诉我在新会话里如何继续验证。分别报告连接和实际权限，未验证的部分请明确说明。`,
    memory: ({ spaceId }) => `我选择为这个项目自动提取记忆，仅限 Codex 和 Claude Code。核实我的身份和写权限后，按下方技能规则将当前项目关联到 ${spaceId}。仅在今后的真实任务中记录决策、分工和下一步，保留审核要求，不上传对话原文。`,
    noMemory: "本次接入不启用自动记忆，不要自动向团队共享内容。",
  },
  en: {
    intro: "Connect yourself to Mirabase. Inspect this client's setup first. Configure only this client. Preserve other connections and project files. Stop and explain any server or identity conflict.",
    manual: ({ address }) => `Add or reuse mirabase in this client's native MCP settings. Use Streamable HTTP at ${address}. Check the client's format and merge only this server.`,
    existing: ({ endpoint }) => `Check existing connections first. On the same deployment, ${endpoint} and ${endpoint}/full both support full tools. Keep the current path and authorization. Never change the deployment, identity or access scope silently.`,
    oauth: ({ manual }) => `I chose to sign in with OAuth in my browser. Do not set Authorization manually or add an empty Bearer. Let the client manage the header. Stop and explain if an existing connection uses a different sign-in method. ${manual ? "Start authorization from the client. In Antigravity check only mirabase. Keep any existing url or serverUrl. Use serverUrl for a new entry. Select Automatic, then Authenticate. For stdio only, ask before trusting the third-party mcp-remote bridge, which caches OAuth credentials locally. With approval use npx with separate arguments -y, mcp-remote@0.16.6, the exact endpoint above, --transport, http-only. Do not switch credentials." : "If no usable connection exists, run the command below."} Let me approve Spaces and access. Never switch to an API key.`,
    key: ({ variable, readKey }) => `Use my existing API key from the environment variable ${variable}. First check only that it is set and starts with mb_. Never ask for the key in chat, print it, save its value or create another one. If it is not set or starts differently, give me this command, then stop. Tell me to run it in Bash or Zsh first, and only then copy and paste the key:\n\n${readKey}\n\nThe variable lasts only in that terminal. A new terminal needs the key again. A client that is already running cannot read a variable set later. Ask me to quit this client, start it again from that same terminal and paste this prompt again. An app opened from the Dock or a menu cannot read the variable.`,
    keyHeader: ({ address, variable, anyClient }) => `${anyClient ? `Add an entry only if this client has no mirabase entry yet. If you are Claude Code, run this exactly as written:\n\n${claudeKeyCommand(address, variable)}\n\nIf you are Codex, run:\n\n${codexKeyCommand(address, variable)}\n\nIn any other client, use` : "Use"} the secure credential setting to send an Authorization header with this variable as the bearer token. Never run a command that expands the key into its arguments. If the client only supports stdio, stop and ask me to download mirabase-stdio.mjs from “Local command (stdio)” in the console and tell you its path. Run it with node, and set MIRABASE_MCP_URL to ${address}. ${variable === DEFAULT_KEY_VARIABLE ? `It reads the key only from ${variable} in the launcher's environment.` : `It reads the key only from ${DEFAULT_KEY_VARIABLE}: in the launcher's environment, set ${DEFAULT_KEY_VARIABLE} by reference to the value of ${variable}. Do not write the key itself.`}`,
    keyId: ({ whoami, keyId, lean }) => lean
      ? `First run this read-only command locally, exactly as written. It keeps the key out of the process arguments:\n\n${whoami}\n\nCheck that key.id = ${keyId}, the ID the console shows below the key. After connecting, use mira_list_spaces to check access. Report the MCP key ID as unverified if unavailable and do not write.`
      : `First run this read-only command locally, exactly as written. It keeps the key out of the process arguments:\n\n${whoami}\n\nAfter connecting, check mira.whoami. Both must report key.id = ${keyId}, the ID the console shows below the key. Stop if missing or different. Never use an old key instead.`,
    otherKey: ({ variable, replacedKeyId }) => `${replacedKeyId === undefined ? "" : `This key replaces ${replacedKeyId}. `}If this client already has a mirabase entry for this deployment, but it reads the key from another variable or holds a key itself, it still uses that other key. Tell me so without showing the key, and wait for my answer. If I agree, change only that part to refer to ${variable}. Keep the address, path and all other settings, and do not add a second entry. This is the only change allowed in an existing entry. If I do not agree, stop.`,
    oauthPrinted: "If the installer only prints a Claude Code setup command, check it and run it at user scope. For sign-in use /mcp → mirabase → Authenticate in Claude Code or codex mcp login mirabase in Codex.",
    claudeKey: "If there is no mirabase connection yet, run the command above exactly as written, with its single quotes. Claude Code then stores the variable's name, not the key. Never run a command that expands the key into its arguments.",
    reload: "Reload MCP or start a new session. Report configuration, authorization and working tools separately. A missing tool in the current chat does not prove authorization failed. Report the exact step and a sanitized error.",
    skill: ({ skillFile }) => `${skillFile === undefined ? `In Codex (${SKILL_FILE["codex"]}) and Claude Code (${SKILL_FILE["claude-code"]}) only: if this client's skill file does not exist,` : `If ${skillFile} does not exist,`} save the Markdown at the end there unchanged. Never overwrite an existing skill or enable hooks or transcript uploads.`,
    verify: ({ space }) => `Verify read-only with mira.whoami and the Space directory. If only the short tool list is loaded, use mira_list_spaces. A Space list alone cannot verify identity or write access. Keep automatic memory off until both are verified. ${space === undefined ? "Report visible access." : `Check the target Space “${space}”. Stop if unavailable. Never substitute another Space.`} Do not write samples, test files or memories. If a restart is needed, tell me first how to resume verification. Report the connection and actual permissions separately. Say what remains unverified.`,
    memory: ({ spaceId }) => `I opt in to automatic project memory in Codex or Claude Code only. After checking my identity and write access, associate only this project with ${spaceId} as described in the skill. Keep decisions, owners and next steps from future real tasks, respecting review. Never share raw chat.`,
    noMemory: "Do not enable automatic memory or automatic sharing during setup.",
  },
  es: {
    intro: "Conéctate a Mirabase. Revisa primero la configuración de este cliente. Configura solo este cliente y conserva las demás conexiones y los archivos del proyecto. Si hay un conflicto de servidor o identidad, detente y explícalo.",
    manual: ({ address }) => `Añade o reutiliza mirabase en los ajustes MCP de este cliente. Usa Streamable HTTP con la dirección ${address}. Consulta el formato del cliente e incorpora solo este servidor.`,
    existing: ({ endpoint }) => `Comprueba primero las conexiones existentes. En la misma instalación, ${endpoint} y ${endpoint}/full ofrecen todas las herramientas. Conserva la ruta y la autorización actuales. No cambies la instalación, la identidad ni el alcance sin avisar.`,
    oauth: ({ manual }) => `He elegido iniciar sesión con OAuth en el navegador. No definas Authorization a mano ni añadas un Bearer vacío. Si una conexión existente usa otro método, detente y explícalo. ${manual ? "Inicia la autorización desde el cliente. En Antigravity revisa solo mirabase. Conserva url o serverUrl si ya existe. Usa serverUrl para una entrada nueva. Elige Automatic y luego Authenticate. Si el cliente solo admite stdio, pregúntame antes de confiar en el programa externo mcp-remote, que guarda la autorización en este equipo. Con mi aprobación, usa npx con los argumentos separados -y, mcp-remote@0.16.6, la dirección exacta de arriba, --transport, http-only. No cambies de credenciales." : "Si no hay una conexión utilizable, ejecuta el comando de abajo."} Yo elijo los Spaces y los permisos. No uses una clave de API en su lugar.`,
    key: ({ variable, readKey }) => `Usa la clave de API que ya tengo, desde la variable de entorno ${variable}. Comprueba primero solo que esté definida y empiece por mb_. No pidas la clave en el chat, no la muestres, no guardes su valor ni crees otra. Si no está definida o empieza de otra forma, dame este comando y detente. Dime que lo ejecute primero en Bash o Zsh y que solo después copie y pegue la clave:\n\n${readKey}\n\nLa variable solo dura en esa terminal. En una terminal nueva hay que introducir la clave otra vez. Un cliente que ya está en marcha no puede leer una variable definida después. Pídeme que cierre este cliente, que lo inicie desde esa misma terminal y que vuelva a pegar este texto. Una aplicación abierta desde el Dock o un menú no puede leer la variable.`,
    keyHeader: ({ address, variable, anyClient }) => `${anyClient ? `Añade una entrada solo si este cliente aún no tiene una entrada mirabase. Si eres Claude Code, ejecuta esto tal como está:\n\n${claudeKeyCommand(address, variable)}\n\nSi eres Codex, ejecuta:\n\n${codexKeyCommand(address, variable)}\n\nEn cualquier otro cliente, usa` : "Usa"} el ajuste seguro de credenciales para enviar el encabezado Authorization con esta variable como token Bearer. No ejecutes ningún comando que ponga la clave en sus argumentos. Si el cliente solo admite stdio, detente y pídeme que descargue mirabase-stdio.mjs desde «Comando local (stdio)» en la consola y que te diga su ruta. Ejecútalo con node y define MIRABASE_MCP_URL como ${address}. ${variable === DEFAULT_KEY_VARIABLE ? `Solo lee la clave de ${variable} en el entorno del lanzador.` : `Solo lee la clave de ${DEFAULT_KEY_VARIABLE}: en el entorno del lanzador, haz que ${DEFAULT_KEY_VARIABLE} tome por referencia el valor de ${variable}. No escribas la clave.`}`,
    keyId: ({ whoami, keyId, lean }) => lean
      ? `Ejecuta primero en este equipo este comando de solo lectura, tal como está. No pone la clave en los argumentos del proceso:\n\n${whoami}\n\nComprueba que key.id = ${keyId}, el ID que la consola muestra debajo de la clave. Después de conectar, usa mira_list_spaces para comprobar el acceso. Si no puedes confirmar el ID de la clave que usa MCP, indica que no está verificado y no escribas nada.`
      : `Ejecuta primero en este equipo este comando de solo lectura, tal como está. No pone la clave en los argumentos del proceso:\n\n${whoami}\n\nDespués de conectar, comprueba mira.whoami. En ambos casos key.id = ${keyId}, el ID que la consola muestra debajo de la clave. Si falta o es distinto, detente. No uses una clave anterior.`,
    otherKey: ({ variable, replacedKeyId }) => `${replacedKeyId === undefined ? "" : `Esta clave sustituye a ${replacedKeyId}. `}Si este cliente ya tiene una entrada mirabase para esta instalación, pero lee la clave de otra variable o contiene una clave, sigue usando esa otra clave. Dímelo sin mostrar la clave y espera mi respuesta. Si acepto, cambia solo esa parte para que haga referencia a ${variable}. Conserva la dirección, la ruta y los demás ajustes, y no añadas otra entrada. Es el único cambio permitido en una entrada existente. Si no acepto, detente.`,
    oauthPrinted: "Si el instalador solo muestra un comando para Claude Code, revísalo y ejecútalo con alcance de usuario. Para iniciar sesión usa /mcp → mirabase → Authenticate en Claude Code o codex mcp login mirabase en Codex.",
    claudeKey: "Si aún no hay una conexión mirabase, ejecuta el comando de arriba tal como está, con sus comillas simples. Así Claude Code guarda el nombre de la variable, no la clave. No ejecutes ningún comando que ponga la clave en sus argumentos.",
    reload: "Recarga MCP o inicia una sesión nueva. Informa por separado de la configuración, la autorización y las herramientas que funcionan. Que falte una herramienta en este chat no demuestra que la autorización haya fallado. Indica el paso exacto y el error sin datos sensibles.",
    skill: ({ skillFile }) => `${skillFile === undefined ? `Solo en Codex (${SKILL_FILE["codex"]}) y Claude Code (${SKILL_FILE["claude-code"]}): si no existe el archivo de la habilidad de este cliente,` : `Si ${skillFile} no existe,`} guarda allí sin cambios el Markdown del final. No sobrescribas una habilidad existente ni actives hooks o la subida de conversaciones.`,
    verify: ({ space }) => `Verifica en modo de solo lectura con mira.whoami y la lista de Spaces. Si solo está cargada la lista corta de herramientas, usa mira_list_spaces. Una lista de Spaces no basta para verificar la identidad ni el permiso de escritura. No actives la memoria automática hasta verificar ambos. ${space === undefined ? "Indica el acceso visible." : `Comprueba el Space «${space}». Si no está disponible, detente. No uses otro Space.`} No escribas ejemplos, archivos de prueba ni recuerdos. Si hay que reiniciar, dime antes cómo continuar la verificación. Informa por separado de la conexión y de los permisos reales, e indica qué queda sin verificar.`,
    memory: ({ spaceId }) => `Acepto la memoria automática del proyecto solo en Codex o Claude Code. Tras comprobar mi identidad y el permiso de escritura, asocia solo este proyecto con ${spaceId} como describe la habilidad. Guarda decisiones, responsables y próximos pasos de tareas reales futuras y respeta la revisión. No compartas conversaciones.`,
    noMemory: "No actives la memoria automática ni compartas contenido automáticamente durante la configuración.",
  },
}

/** An ID as the engine makes them. Anything else could carry instructions and is left out. */
function plainId(id: string | undefined): string | undefined {
  return id !== undefined && /^[a-zA-Z0-9_.:-]{1,256}$/u.test(id) ? id : undefined
}

export function agentPrompt(method: Method, input: Setup): string {
  const { apiUrl, client, language, skill } = input
  const oauth = method === "oauth"
  const keyId = oauth ? undefined : plainId(input.expectedKeyId)
  const variable = keyVariable(keyId)
  const command = installCommand(apiUrl, client, method, variable)
  const manual = command === undefined
  const base = deployment(apiUrl)
  const choice = manual && !oauth ? input.tools ?? "full" : "full"
  const spaceId = plainId(input.spaceId)
  const skillFile = client === undefined ? undefined : SKILL_FILE[client]
  const includeSkill = client === undefined || skillFile !== undefined
  const memory = includeSkill && input.projectMemory === true && spaceId !== undefined
  const space = spaceId === undefined ? undefined : spaceLabel(language, spaceId, input.spaceName)
  const facts: Facts = {
    address: mcpUrl(base, choice), endpoint: `${base}/mcp`, manual, anyClient: client === undefined,
    variable, readKey: readKeyCommand(variable), whoami: whoamiCommand(base, variable), keyId, replacedKeyId: plainId(input.replacedKeyId), lean: choice === "minimal",
    skillFile, space, spaceId,
  }
  const text = TEXTS[language]
  const steps = [
    text.intro,
    manual ? text.manual(facts) : "",
    text.existing(facts),
    oauth ? text.oauth(facts) : text.key(facts),
    keyId === undefined ? "" : text.keyId(facts),
    oauth ? "" : text.otherKey(facts),
    oauth && memory && space !== undefined ? memoryApproval(language, space) : "",
    manual && !oauth ? text.keyHeader(facts) : "",
    command ?? "",
    manual ? "" : oauth ? text.oauthPrinted : client === "claude-code" ? text.claudeKey : "",
    text.reload,
    includeSkill ? text.skill(facts) : "",
    text.verify(facts),
    memory ? text.memory(facts) : text.noMemory,
    includeSkill ? `SKILL.md\n\n${skill.trim()}` : "",
  ]
  return steps.filter(Boolean).join("\n\n")
}
