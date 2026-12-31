/**
 * An agent receives setup instructions, never a credential. The key and prompt have separate copy buttons.
 * Keep the installer pinned to a published version (scripts/check-installer-pin.mjs). A prompt holds the steps of one
 * client and one way to connect; what only some people need is in the panel beside it.
 */
import { connectClient, localText, parseConnectClient } from "./connect-clients.ts"
import type { Language } from "./i18n.ts"
import { DEFAULT_KEY_VARIABLE, keyVariable, readKeyCommand } from "./key-env.ts"
import { mcpUrl, type McpToolChoice } from "./mcp-toolsets.ts"
import { agentSetup, claudeKeyCommand, codexKeyCommand, whoamiCommand } from "./snippets.ts"

export const INSTALLER_VERSION = "0.12.0"
export const INSTALL_COMMAND = `npx -y @mirabase/mcp@${INSTALLER_VERSION} install`
const HOSTS = ["claude-code", "codex", "cursor", "windsurf", "vscode"]
/**
 * The Mirabase skill, at a commit of the public repository. Version 0.12.0 of the installer does not bring it, so the
 * prompt downloads this one file. Once the pinned version installs it, take this and its step out.
 */
export const SKILL_URL = "https://raw.githubusercontent.com/mirabase/mirabase/5989811d88a957f44b3273b1fd60d78288db76fe/integrations/mcp/skills/mirabase/SKILL.md"
type Method = "oauth" | "key"
/** What the person wants the agent to do. With sign-in they grant it on the sign-in page. */
export type PromptAccess = "read" | "write"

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
  /** For sign-in; a key has its own access. Project memory needs `write`. */
  readonly access?: PromptAccess | undefined
  readonly projectMemory?: boolean | undefined
}

/** Explicit origin even on Cloud: a shell may have MIRABASE_API_URL set to a different deployment. */
function deployment(apiUrl: string): string {
  const url = new URL(apiUrl)
  if (!/^https?:$/u.test(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("Expected an API address")
  return url.href.replace(/\/+$/u, "")
}

/**
 * The command that sets one client up, or `undefined` for a client without one. Claude Code does not go through the
 * installer: version 0.12.0 only prints a command for it, and with a key one in which the shell would write the key
 * itself into the arguments and Claude Code's configuration.
 */
export function installCommand(apiUrl: string, client: string | undefined, method: Method, variable: string = keyVariable(undefined)): string | undefined {
  const address = deployment(apiUrl)
  if (!client || !HOSTS.includes(client)) return undefined
  if (client === "claude-code") return method === "key" ? claudeKeyCommand(mcpUrl(address, "full"), variable) : agentSetup(client, { url: mcpUrl(address, "full") }).code
  const target = /^[\w./:@%+=,-]+$/u.test(address) ? address : `'${address.replaceAll("'", "'\\''")}'`
  // Do not reuse the server's MIRABASE_API_KEY. The agent's own variable also works in Cursor's filtered shell.
  const keyOption = method === "key" ? ` --key-env ${variable}` : ""
  return `${INSTALL_COMMAND} --auth ${method} --host ${client} --api-url ${target}${keyOption} --tools full --keep-existing --yes`
}

/**
 * A name is text a member typed: control characters, line breaks and quotation marks are taken out, so it stays inside
 * its quotes and cannot read as another line of the prompt. `undefined`: there is no name to show.
 */
function plainName(name: string | undefined): string | undefined {
  const plain = (name ?? "").replace(/[\p{Cc}\p{Cf}\p{Z}]+/gu, " ").replace(/["“”«»`]/gu, "").trim()
  return [...plain].slice(0, 80).join("").trim() || undefined
}

/** `Docs (col_1)`. */
function spaceLabel(language: Language, id: string, name: string | undefined): string {
  if (name === undefined || name === id) return id
  return language === "zh" ? `${name}（${id}）` : `${name} (${id})`
}

/**
 * What to choose on the sign-in page, for the panel and the prompt alike. `space` is the name the page lists; without
 * one the person picks the Spaces there. “Memory” would let memories take effect without review.
 */
export function signInChoices(language: Language, spaceName: string | undefined, access: PromptAccess): string {
  const space = plainName(spaceName)
  if (language === "zh") {
    const pick = space === undefined ? "选择要授权的 Space" : `只选“${space}”`
    return access === "read" ? `在登录页${pick}，并确认已勾选“仅授予只读权限”。` : `在登录页${pick}，取消勾选“仅授予只读权限”，再勾选“写入”。不要勾选“记忆”，这样记忆会先等待审核。`
  }
  if (language === "es") {
    const pick = space === undefined ? "elige los Spaces" : `elige solo «${space}»`
    return access === "read" ? `En la página de inicio de sesión, ${pick} y comprueba que «Limitar el acceso a solo lectura» esté marcado.` : `En la página de inicio de sesión, ${pick}, desmarca «Limitar el acceso a solo lectura» y marca «Escritura». Deja «Memoria» sin marcar para que los recuerdos esperen revisión.`
  }
  const pick = space === undefined ? "select the Spaces" : `select only “${space}”`
  return access === "read" ? `On the sign-in page, ${pick} and make sure “Limit access to read-only” is checked.` : `On the sign-in page, ${pick}, clear “Limit access to read-only” and select “Write”. Leave “Memory” unchecked so that memories wait for review.`
}

const SKILL_FILE: Readonly<Record<string, string>> = {
  codex: "~/.agents/skills/mirabase/SKILL.md",
  "claude-code": "~/.claude/skills/mirabase/SKILL.md",
}

/** Downloads the skill unless there is one. It gets its name once it is complete: a cut-off file would be kept for good. */
function skillCommand(file: string): string {
  return `test -e ${file} || { curl -fsSL --create-dirs -o ${file}.part \\\n  ${SKILL_URL} \\\n  && mv ${file}.part ${file}; }`
}

/** What the steps are written from. An absent part leaves its step or sentence out. */
type Facts = {
  /** The endpoint to add, with the chosen tools, and the server an entry is compared with. */
  readonly address: string
  readonly base: string
  /** The client by name; absent, the prompt goes to whichever one the person pastes it into. */
  readonly name: string | undefined
  readonly client: string | undefined
  readonly variable: string
  readonly readKey: string
  /** The whole command that asks who the key is, with the key out of its arguments. */
  readonly whoami: string
  readonly keyId: string | undefined
  readonly replacedKeyId: string | undefined
  readonly lean: boolean
  readonly command: string | undefined
  /** The Space as text for the person, and its bare ID. */
  readonly space: string | undefined
  readonly spaceId: string | undefined
  readonly choices: string
  /** The person opted in to project memory. */
  readonly memory: boolean
}

type Text = {
  readonly intro: (facts: Facts) => string
  readonly oauthRule: string
  readonly keyRule: string
  /** With a key: whether the variable is there, and what the person does when it is not. */
  readonly key: (facts: Facts) => string
  readonly keyId: (facts: Facts) => string
  readonly existingSignIn: (facts: Facts) => string
  /** An entry that already reads another key: the one change to make in it, once the person agrees. */
  readonly existingKey: (facts: Facts) => string
  readonly add: (facts: Facts) => string
  /** Without a command: the client's own settings. `start` says when. */
  readonly addByHand: (facts: Facts, start?: string) => string
  /** For whichever client it is: the two commands that must not be guessed (another quoting stores the key), then the rest. */
  readonly addAny: (claude: string, codex: string) => string
  readonly otherClient: string
  readonly header: (facts: Facts) => string
  readonly noHeader: string
  readonly skill: (facts: Facts) => string
  /** Without a command it stands before the entry is added: some clients open the sign-in page as soon as it is. */
  readonly signIn: (facts: Facts) => string
  /** Where each client with a command starts the sign-in, as its own menus name it. */
  readonly signInAt: Readonly<Record<string, string>>
  /** The other clients, after the entry was added. */
  readonly startSignIn: string
  /** The line for the new session, which knows nothing of this prompt: it carries every condition and the opt-in. */
  readonly reload: (facts: Facts) => string
  readonly verify: (facts: Facts) => string
  readonly noWrites: string
  readonly memory: (facts: Facts) => string
  readonly noMemory: string
}

const TEXTS: Readonly<Record<Language, Text>> = {
  zh: {
    intro: ({ name }) => name === undefined ? "请帮我连接 Mirabase，只配置当前客户端。" : `请帮我把 ${name} 连接到 Mirabase。`,
    oauthRule: "我在浏览器中登录。不要在聊天中索取、显示或保存任何凭据，也不要改用 API Key。",
    keyRule: "使用我已有的 API Key。不要在聊天中索取或显示 Key，不要保存它的值，也不要新建 Key。",
    key: ({ variable, readKey }) => `只检查环境变量 ${variable} 是否已设置、是否以 mb_ 开头。如果不是，把下面这条命令发给我，然后停下：\n\n${readKey}\n\n提醒我先在 Bash 或 Zsh 中运行命令，再复制并粘贴 Key。之后我会退出客户端，从同一个终端重新启动，再粘贴一次本提示词。新开终端需要重新输入 Key。从程序坞或菜单打开的应用读不到这个变量。`,
    keyId: ({ whoami, keyId }) => `原样运行下面的只读命令，确认 key.id 为 ${keyId}。不一致就停下，不要沿用旧 Key。\n\n${whoami}`,
    existingSignIn: ({ base }) => `检查是否已有 mirabase 配置。如果指向 ${base}，保留它的地址和已有授权。如果是其他服务器、账号或认证方式，停下告诉我。不要改动其他连接和项目文件。`,
    existingKey: ({ variable, replacedKeyId }) => `检查是否已有 mirabase 配置。如果指向其他服务器，或不使用 Key，停下告诉我。${replacedKeyId === undefined ? "" : `这个 Key 用来替换 ${replacedKeyId}。`}如果它从其他变量读取 Key，或直接保存了 Key，告诉我但不要显示 Key，并等我同意。我同意后，只把这一处改为引用 ${variable}，地址和其他设置都不变，也不要再添加一项。我不同意就停下。不要改动其他连接和项目文件。`,
    add: ({ command }) => `如果没有配置，原样运行：\n\n${command}`,
    addByHand: ({ address }, start = "如果没有配置，") => `${start}在客户端自带的 MCP 设置中添加 mirabase，选择 Streamable HTTP，地址为 ${address}。按它的格式只合并这一项。`,
    addAny: (claude, codex) => `如果没有配置，按你所在的客户端添加。Claude Code 原样运行：\n\n${claude}\n\nCodex 原样运行：\n\n${codex}`,
    otherClient: "其他客户端：",
    header: ({ variable, address }) => `通过安全凭据设置，在 Authorization 请求头中以 bearer 令牌引用 ${variable}。不要执行会把 Key 展开到参数的命令。如果只支持 stdio，让我从控制台的“只支持本地命令（stdio）”下载 mirabase-stdio.mjs，再用 node 运行。将 MIRABASE_MCP_URL 设为 ${address}${variable === DEFAULT_KEY_VARIABLE ? "" : `，让 ${DEFAULT_KEY_VARIABLE} 引用 ${variable} 的值`}。`,
    noHeader: "登录由客户端处理，不要设置 Authorization 请求头。如果只支持 stdio，停下，让我查看控制台的“只支持本地命令（stdio）”。",
    skill: ({ client }) => client === undefined
      ? `仅限 Claude Code（${SKILL_FILE["claude-code"]}）和 Codex（${SKILL_FILE["codex"]}）：如果技能文件不存在，用 curl 把下面的文件原样下载为同一文件夹中的 SKILL.md.part，下载完整后再改名。下载失败就跳过并告诉我。\n\n${SKILL_URL}`
      : `安装 Mirabase 技能。已有的技能会保留。下载失败就跳过并告诉我。\n\n${skillCommand(SKILL_FILE[client] ?? "")}`,
    signIn: ({ client = "", command, choices }) => `如果已有连接可用，跳过登录。如果权限不够，先征得我同意再重新登录。需要登录时，${command === undefined ? "在添加配置之前" : ""}先把这句话发给我${command === undefined ? "，因为添加后可能立即打开登录页" : ""}：\n\n${choices}${command === undefined ? "" : `\n\n然后${TEXTS.zh.signInAt[client] ?? ""}`}`,
    signInAt: {
      "claude-code": "让我开启新会话，输入 /mcp，选择 mirabase，再选 Authenticate，然后粘贴上一步的那句话。",
      codex: "运行 codex mcp login mirabase，浏览器会打开登录页。",
      cursor: "让我在侧边栏打开 Customize，选择 MCPs，点击 mirabase 旁的 Sign In。",
      vscode: "让我运行 Chat: Open Customizations，选择 MCP Servers，打开 mirabase 旁的菜单，选择 Authenticate。",
      windsurf: "让我在 Agents 窗口打开 Customize，选择 MCPs，再选 This computer，刷新列表，点击 mirabase 旁的 Authenticate。",
    },
    startSignIn: "如果需要登录但登录页没有打开，从当前客户端的 MCP 设置启动登录。",
    reload: (facts) => `新工具在刷新 MCP 或开启新会话后才会出现。需要重启时，先把这句话发给我，让我在新会话中粘贴：\n\n用 ${facts.lean ? "mira_list_spaces" : "mira.whoami"} 检查 Mirabase 连接${facts.spaceId === undefined ? "，列出可见的 Space。" : `，确认能看到 Space ${facts.spaceId}。看不到就停下。`}${facts.lean || facts.keyId === undefined ? "" : `key.id 必须是 ${facts.keyId}，否则停下。`}${facts.memory ? `${TEXTS.zh.memory(facts)}现在不要写入其他内容。` : "不要写入任何内容。"}`,
    verify: ({ space, keyId, lean }) => `只读验证。${lean ? "用 mira_list_spaces 查看 Space，并说明未核实 MCP 使用的 Key ID。" : `调用 mira.whoami 并列出 Space。如果只有精简工具，用 mira_list_spaces。${keyId === undefined ? "" : `mira.whoami 的 key.id 也必须是 ${keyId}，否则停下。`}`}${space === undefined ? "" : `必须能看到“${space}”，否则停下，不要改用其他 Space。`}告诉我连接是否可用、能看到哪些 Space、有哪些权限，以及哪些没能核实。`,
    noWrites: "不要写入示例、测试文件或记忆。不要上传对话或启用 hooks。",
    memory: ({ spaceId, client }) => `我选择为当前项目自动提取记忆${client === undefined ? "，仅限 Codex 和 Claude Code" : ""}。用 mira.whoami 核实我的身份和写入权限后，按 Mirabase 技能的说明把当前项目关联到 ${spaceId}。技能没有安装就不启用。只记录今后真实任务中的决策、分工和下一步，不上传对话原文。`,
    noMemory: "不要启用自动记忆。",
  },
  en: {
    intro: ({ name }) => name === undefined ? "Connect yourself to Mirabase. Set up only this client." : `Connect ${name} to Mirabase.`,
    oauthRule: "I sign in through my browser. Never ask for, show or save a credential in this chat, and never switch to an API key.",
    keyRule: "Use my existing API key. Never ask for the key in chat, show it, save its value or create another one.",
    key: ({ variable, readKey }) => `Check only that the environment variable ${variable} is set and starts with mb_. If not, give me this command and stop:\n\n${readKey}\n\nTell me to run it in Bash or Zsh first, and only then copy and paste the key. I then quit the client, start it again from the same terminal and paste this prompt again. A new terminal needs the key again. An app opened from the Dock or a menu cannot read the variable.`,
    keyId: ({ whoami, keyId }) => `Run this read-only command exactly as written. It must report key.id = ${keyId}. If not, stop. Never use an old key instead.\n\n${whoami}`,
    existingSignIn: ({ base }) => `Look for an existing mirabase entry. If it points to ${base}, keep its address and authorization. If it uses another server, account or sign-in method, stop and tell me. Do not change other connections or project files.`,
    existingKey: ({ variable, replacedKeyId }) => `Look for an existing mirabase entry. If it points to another server or does not use a key, stop and tell me. ${replacedKeyId === undefined ? "" : `This key replaces ${replacedKeyId}. `}If it reads the key from another variable or holds a key itself, tell me without showing the key and wait for my answer. If I agree, change only that part to refer to ${variable}. Keep the address and all other settings, and do not add a second entry. If I do not agree, stop. Do not change other connections or project files.`,
    add: ({ command }) => `If there is no entry, run this exactly as written:\n\n${command}`,
    addByHand: ({ address }, start = "If there is no entry, add") => `${start} mirabase in this client's own MCP settings. Use Streamable HTTP at ${address}. Follow the client's format and merge only this server.`,
    addAny: (claude, codex) => `If there is no entry, add one the way your client does. In Claude Code, run exactly:\n\n${claude}\n\nIn Codex, run exactly:\n\n${codex}`,
    otherClient: "In any other client, add",
    header: ({ variable, address }) => `Use the secure credential setting to send an Authorization header that refers to ${variable} as the bearer token. Never run a command that expands the key into its arguments. If only stdio is supported, ask me to download mirabase-stdio.mjs from “Local command (stdio)” in the console, then run it with node. Set MIRABASE_MCP_URL to ${address}${variable === DEFAULT_KEY_VARIABLE ? "" : ` and set ${DEFAULT_KEY_VARIABLE} by reference to the value of ${variable}`}.`,
    noHeader: "The client handles the sign-in, so do not set an Authorization header. If only stdio is supported, stop and point me to “Local command (stdio)” in the console.",
    skill: ({ client }) => client === undefined
      ? `Only in Claude Code (${SKILL_FILE["claude-code"]}) or Codex (${SKILL_FILE["codex"]}): if the skill file does not exist, download this file with curl, unchanged, as SKILL.md.part beside it and rename it once complete. If the download fails, go on without it and tell me.\n\n${SKILL_URL}`
      : `Install the Mirabase skill. An existing one is kept. If the download fails, go on without it and tell me.\n\n${skillCommand(SKILL_FILE[client] ?? "")}`,
    signIn: ({ client = "", command, choices }) => `If an existing connection works, skip the sign-in. If it lacks access, ask me before signing in again. When a sign-in is needed, first send me this${command === undefined ? " before you add an entry, because adding it can open the sign-in page at once" : ""}:\n\n${choices}${command === undefined ? "" : `\n\nThen ${TEXTS.en.signInAt[client] ?? ""}`}`,
    signInAt: {
      "claude-code": "ask me to start a new session, enter /mcp, select mirabase and then Authenticate, and paste the line from the previous step.",
      codex: "run codex mcp login mirabase. It opens the sign-in page in the browser.",
      cursor: "ask me to open Customize in the sidebar, select MCPs, then Sign In next to mirabase.",
      vscode: "ask me to run Chat: Open Customizations, select MCP Servers, open the menu next to mirabase and select Authenticate.",
      windsurf: "ask me to open Customize in the Agents window, select MCPs, then This computer, refresh the list and select Authenticate next to mirabase.",
    },
    startSignIn: "If a sign-in is needed and no sign-in page opens, start it from this client's MCP settings.",
    reload: (facts) => `New tools appear after MCP reloads or in a new session. If a restart is needed, first give me this line to paste there:\n\nCheck my Mirabase connection with ${facts.lean ? "mira_list_spaces" : "mira.whoami"}${facts.spaceId === undefined ? " and list the visible Spaces." : ` and confirm that Space ${facts.spaceId} is visible. If it is not, stop.`}${facts.lean || facts.keyId === undefined ? "" : ` key.id must be ${facts.keyId}. If not, stop.`} ${facts.memory ? `${TEXTS.en.memory(facts)} Do not write anything else now.` : "Do not write anything."}`,
    verify: ({ space, keyId, lean }) => `Verify read-only. ${lean ? "List the Spaces with mira_list_spaces and say that the key ID MCP uses is unverified." : `Call mira.whoami and list the Spaces. If only the short tool list is loaded, use mira_list_spaces.${keyId === undefined ? "" : ` mira.whoami must also report key.id = ${keyId}. If not, stop.`}`} ${space === undefined ? "" : `“${space}” must be visible. If it is not, stop. Never use another Space instead. `}Tell me whether the connection works, which Spaces it sees, what it may do and what you could not verify.`,
    noWrites: "Do not write samples, test files or memories. Do not upload conversations or enable hooks.",
    memory: ({ spaceId, client }) => `I opt in to automatic memory for this project${client === undefined ? ", in Codex or Claude Code only" : ""}. After mira.whoami confirms my identity and write access, associate this project with ${spaceId} as the Mirabase skill describes. Without the skill, leave it off. Save only decisions, owners and next steps from future real tasks, never raw chat.`,
    noMemory: "Do not enable automatic memory.",
  },
  es: {
    intro: ({ name }) => name === undefined ? "Conéctate a Mirabase. Configura solo este cliente." : `Conecta ${name} a Mirabase.`,
    oauthRule: "Inicio sesión en el navegador. No pidas, muestres ni guardes credenciales en este chat y no uses una clave de API en su lugar.",
    keyRule: "Usa la clave de API que ya tengo. No la pidas en el chat, no la muestres, no guardes su valor ni crees otra.",
    key: ({ variable, readKey }) => `Comprueba solo que la variable de entorno ${variable} esté definida y empiece por mb_. Si no es así, dame este comando y detente:\n\n${readKey}\n\nDime que lo ejecute primero en Bash o Zsh y que solo después copie y pegue la clave. Luego cerraré el cliente, lo iniciaré desde la misma terminal y volveré a pegar este texto. En una terminal nueva hay que introducir la clave otra vez. Una aplicación abierta desde el Dock o un menú no puede leer la variable.`,
    keyId: ({ whoami, keyId }) => `Ejecuta este comando de solo lectura tal como está. Debe mostrar key.id = ${keyId}. Si no, detente. No uses una clave anterior.\n\n${whoami}`,
    existingSignIn: ({ base }) => `Busca una entrada mirabase existente. Si apunta a ${base}, conserva su dirección y su autorización. Si usa otro servidor, cuenta o método de inicio de sesión, detente y dímelo. No cambies otras conexiones ni archivos del proyecto.`,
    existingKey: ({ variable, replacedKeyId }) => `Busca una entrada mirabase existente. Si apunta a otro servidor o no usa una clave, detente y dímelo. ${replacedKeyId === undefined ? "" : `Esta clave sustituye a ${replacedKeyId}. `}Si lee la clave de otra variable o contiene una clave, dímelo sin mostrar la clave y espera mi respuesta. Si acepto, cambia solo esa parte para que haga referencia a ${variable}. Conserva la dirección y los demás ajustes, y no añadas otra entrada. Si no acepto, detente. No cambies otras conexiones ni archivos del proyecto.`,
    add: ({ command }) => `Si no hay ninguna entrada, ejecuta esto tal como está:\n\n${command}`,
    addByHand: ({ address }, start = "Si no hay ninguna entrada, añade") => `${start} mirabase en los ajustes MCP de este cliente. Usa Streamable HTTP con la dirección ${address}. Sigue el formato del cliente e incorpora solo este servidor.`,
    addAny: (claude, codex) => `Si no hay ninguna entrada, añádela según tu cliente. En Claude Code, ejecuta exactamente:\n\n${claude}\n\nEn Codex, ejecuta exactamente:\n\n${codex}`,
    otherClient: "En cualquier otro cliente, añade",
    header: ({ variable, address }) => `Usa el ajuste seguro de credenciales para enviar un encabezado Authorization que haga referencia a ${variable} como token bearer. No ejecutes ningún comando que ponga la clave en sus argumentos. Si solo admite stdio, pídeme que descargue mirabase-stdio.mjs desde «Comando local (stdio)» en la consola y ejecútalo con node. Define MIRABASE_MCP_URL como ${address}${variable === DEFAULT_KEY_VARIABLE ? "" : ` y haz que ${DEFAULT_KEY_VARIABLE} tome por referencia el valor de ${variable}`}.`,
    noHeader: "El cliente gestiona el inicio de sesión, así que no definas el encabezado Authorization. Si solo admite stdio, detente e indícame «Comando local (stdio)» en la consola.",
    skill: ({ client }) => client === undefined
      ? `Solo en Claude Code (${SKILL_FILE["claude-code"]}) o Codex (${SKILL_FILE["codex"]}): si no existe el archivo de la habilidad, descarga este con curl, sin cambios, como SKILL.md.part en la misma carpeta y renómbralo al completarse. Si la descarga falla, continúa sin él y dímelo.\n\n${SKILL_URL}`
      : `Instala la habilidad de Mirabase. Si ya existe una, se conserva. Si la descarga falla, continúa sin ella y dímelo.\n\n${skillCommand(SKILL_FILE[client] ?? "")}`,
    signIn: ({ client = "", command, choices }) => `Si una conexión existente funciona, omite el inicio de sesión. Si le faltan permisos, pregúntame antes de volver a iniciar sesión. Cuando haga falta iniciar sesión, envíame primero esto${command === undefined ? " antes de añadir la entrada, porque al añadirla puede abrirse la página" : ""}:\n\n${choices}${command === undefined ? "" : `\n\nDespués, ${TEXTS.es.signInAt[client] ?? ""}`}`,
    signInAt: {
      "claude-code": "pídeme que abra una sesión nueva, escriba /mcp, elija mirabase y luego Authenticate, y pegue la línea del paso anterior.",
      codex: "ejecuta codex mcp login mirabase. Abre la página de inicio de sesión en el navegador.",
      cursor: "pídeme que abra Customize en la barra lateral, seleccione MCPs y luego Sign In junto a mirabase.",
      vscode: "pídeme que ejecute Chat: Open Customizations, seleccione MCP Servers, abra el menú junto a mirabase y elija Authenticate.",
      windsurf: "pídeme que abra Customize en la ventana Agents, seleccione MCPs y luego This computer, actualice la lista y elija Authenticate junto a mirabase.",
    },
    startSignIn: "Si hace falta iniciar sesión y no se abre la página, inicia la sesión desde los ajustes MCP de este cliente.",
    reload: (facts) => `Las herramientas nuevas aparecen al recargar MCP o en una sesión nueva. Si hay que reiniciar, dame primero esta línea para pegarla allí:\n\nComprueba mi conexión de Mirabase con ${facts.lean ? "mira_list_spaces" : "mira.whoami"}${facts.spaceId === undefined ? " y muestra los Spaces visibles." : ` y confirma que el Space ${facts.spaceId} es visible. Si no lo es, detente.`}${facts.lean || facts.keyId === undefined ? "" : ` key.id debe ser ${facts.keyId}. Si no, detente.`} ${facts.memory ? `${TEXTS.es.memory(facts)} No escribas nada más ahora.` : "No escribas nada."}`,
    verify: ({ space, keyId, lean }) => `Verifica en modo de solo lectura. ${lean ? "Muestra los Spaces con mira_list_spaces e indica que el ID de la clave que usa MCP no está verificado." : `Llama a mira.whoami y muestra los Spaces. Si solo está cargada la lista corta de herramientas, usa mira_list_spaces.${keyId === undefined ? "" : ` mira.whoami también debe mostrar key.id = ${keyId}. Si no, detente.`}`} ${space === undefined ? "" : `«${space}» debe ser visible. Si no lo es, detente. No uses otro Space. `}Dime si la conexión funciona, qué Spaces ve, qué permisos tiene y qué no pudiste verificar.`,
    noWrites: "No escribas ejemplos, archivos de prueba ni recuerdos. No subas conversaciones ni actives hooks.",
    memory: ({ spaceId, client }) => `Acepto la memoria automática de este proyecto${client === undefined ? ", solo en Codex o Claude Code" : ""}. Cuando mira.whoami confirme mi identidad y el permiso de escritura, asocia este proyecto con ${spaceId} como describe la habilidad de Mirabase. Sin la habilidad, no la actives. Guarda solo decisiones, responsables y próximos pasos de tareas reales futuras, nunca conversaciones.`,
    noMemory: "No actives la memoria automática.",
  },
}

/** An ID as the engine makes them. Anything else could carry instructions and is left out. */
function plainId(id: string | undefined): string | undefined {
  return id !== undefined && /^[a-zA-Z0-9_.:-]{1,256}$/u.test(id) ? id : undefined
}

export function agentPrompt(method: Method, input: Setup): string {
  const { apiUrl, client, language } = input
  const oauth = method === "oauth"
  const keyId = oauth ? undefined : plainId(input.expectedKeyId)
  const variable = keyVariable(keyId)
  const command = installCommand(apiUrl, client, method, variable)
  const base = deployment(apiUrl)
  const choice = command === undefined && !oauth ? input.tools ?? "full" : "full"
  const spaceId = plainId(input.spaceId)
  const spaceName = spaceId === undefined ? undefined : plainName(input.spaceName)
  const takesSkill = client === undefined || SKILL_FILE[client] !== undefined
  const memory = takesSkill && input.projectMemory === true && spaceId !== undefined
  const known = parseConnectClient(client)
  const address = mcpUrl(base, choice)
  const facts: Facts = {
    address, base, client, name: command === undefined || known === undefined ? undefined : localText(connectClient(known).name, language),
    variable, readKey: readKeyCommand(variable), whoami: whoamiCommand(base, variable), keyId, replacedKeyId: plainId(input.replacedKeyId), lean: choice === "minimal",
    command, space: spaceId === undefined ? undefined : spaceLabel(language, spaceId, spaceName), spaceId,
    choices: signInChoices(language, spaceName ?? spaceId, memory ? "write" : input.access ?? "read"), memory,
  }
  const text = TEXTS[language]
  const gap = language === "zh" ? "" : " "
  const settings = (start?: string) => `${text.addByHand(facts, start)}${gap}${oauth ? `${text.noHeader}${gap}${text.startSignIn}` : text.header(facts)}`
  const add = command !== undefined ? text.add(facts)
    : client === undefined && !oauth ? `${text.addAny(claudeKeyCommand(address, variable), codexKeyCommand(address, variable))}\n\n${settings(text.otherClient)}`
      : settings()
  const skill = takesSkill ? text.skill(facts) : ""
  const reload = text.reload(facts)
  const steps = [
    oauth ? "" : text.key(facts),
    keyId === undefined ? "" : text.keyId(facts),
    oauth ? text.existingSignIn(facts) : text.existingKey(facts),
    ...!oauth ? [add, skill, reload]
      : command === undefined ? [skill, text.signIn(facts), add, reload]
        // Claude Code signs in from a new session, so its line has to be there first.
        : client === "claude-code" ? [add, skill, reload, text.signIn(facts)] : [add, skill, text.signIn(facts), reload],
    text.verify(facts),
  ].filter(Boolean).map((step, index) => `${String(index + 1)}. ${step}`)
  return [
    `${text.intro(facts)}${gap}${oauth ? text.oauthRule : text.keyRule}`,
    ...steps,
    `${text.noWrites}${gap}${memory ? text.memory(facts) : text.noMemory}`,
  ].join("\n\n")
}
