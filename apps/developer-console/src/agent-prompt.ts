/**
 * An agent receives setup instructions, never a credential. The key and prompt have separate copy buttons.
 * Keep the installer pinned to a published version (scripts/check-installer-pin.mjs). The console can ship
 * before npm does, so the prompt also carries the exact same Markdown for clients missing the skill.
 */
import type { Language } from "./i18n.ts"
import { mcpUrl, type McpToolChoice } from "./mcp-toolsets.ts"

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
  readonly expectedKeyId?: string | undefined
  readonly projectMemory?: boolean | undefined
  readonly skill: string
}

/** Explicit origin even on Cloud: a shell may have MIRABASE_API_URL set to a different deployment. */
function deployment(apiUrl: string): string {
  const url = new URL(apiUrl)
  if (!/^https?:$/u.test(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("Expected an API address")
  return url.href.replace(/\/+$/u, "")
}

export function installCommand(apiUrl: string, client: string | undefined, method: Method): string | undefined {
  const address = deployment(apiUrl)
  if (!client || !HOSTS.includes(client)) return undefined
  const host = client
  const target = /^[\w./:@%+=,-]+$/u.test(address) ? address : `'${address.replaceAll("'", "'\\''")}'`
  // Do not reuse the server's MIRABASE_API_KEY. The agent variable also works in Cursor's filtered shell.
  const keyOption = method === "key" ? " --key-env MIRABASE_AGENT_AUTH" : ""
  return `${INSTALL_COMMAND} --auth ${method} --host ${host} --api-url ${target}${keyOption} --tools full --keep-existing --yes`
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

export function agentPrompt(method: Method, input: Setup): string {
  const { apiUrl, client, spaceId, language, skill } = input
  const command = installCommand(apiUrl, client, method)
  const manual = command === undefined
  const oauth = method === "oauth"
  const base = deployment(apiUrl)
  const endpoint = base + "/mcp"
  const choice = manual && !oauth ? input.tools ?? "full" : "full"
  const address = mcpUrl(base, choice)
  const target = spaceId !== undefined && /^[a-zA-Z0-9_.:-]{1,256}$/u.test(spaceId) ? spaceId : undefined
  const includeSkill = client === undefined || client === "codex" || client === "claude-code"
  const memory = includeSkill && input.projectMemory === true && target !== undefined
  const approval = oauth && memory ? memoryApproval(language, target) : ""
  const key = !oauth && input.expectedKeyId !== undefined && /^[a-zA-Z0-9_.:-]{1,256}$/u.test(input.expectedKeyId) ? input.expectedKeyId : undefined
  const claude = client === "claude-code"
  const zh = language === "zh"
  const steps = zh ? [
    "请帮我连接 Mirabase。先检查当前客户端的配置。只配置这个客户端，保留已有连接、项目文件和其他服务。地址或身份冲突时请停下说明。",
    manual ? `直接使用当前客户端原生的 MCP 设置添加或复用 mirabase，选择 Streamable HTTP，地址为 ${address}。查当前客户端的配置格式，只合并这一项。无需安装器。` : "",
    `先检查同一部署的已有连接。${endpoint} 和 ${endpoint}/full 均可提供完整工具，保留已配置的路径和授权，不因路径不同要求重配。以实际加载的工具为准，旧授权可能只有精简工具。若只支持无点号工具名，可在我确认后另选 ${endpoint}/lean 并按该地址授权。不要覆盖其他部署、身份或权限范围。`,
    oauth
      ? `我选择浏览器 OAuth。新建连接时不要手动设置 Authorization，也不要填空的 Bearer。已有连接的认证方式不同时，停下说明。${manual ? "从当前客户端的 MCP 服务启动授权。在 Antigravity 只检查 mirabase 一项。保留现有 url 或 serverUrl。缺少时用 serverUrl 新建，选 Automatic，再点 Authenticate。若只支持 stdio，可在我确认信任第三方工具后使用命令 npx，参数依次为 -y、mcp-remote@0.16.6、上方完整地址、--transport、http-only。该工具会在本机缓存授权，不要自行切换凭据。" : "如无可用的现有连接，运行下方命令。"}由我选择 Space 和权限。不要改用 API Key。`
      : `使用已有的 API Key，仅从本机专用环境变量 MIRABASE_AGENT_AUTH 安全引用。未设置时指导我在本机隐藏输入。不要在聊天中索取、显示、保存或另建 Key。${manual ? "通过客户端的安全凭据设置为 Authorization 请求头提供 Bearer 令牌。仅支持 stdio 或不能安全设置请求头时，使用控制台提供的本地适配器，将 MIRABASE_MCP_URL 设为第一步的精确地址，Key 只能通过环境传递。旧版 HTTP + SSE 仅在客户端能给 GET 和 POST 安全加同一个 Bearer 请求头时，才使用控制台里的本机兼容工具。" : "变量就绪后运行下方命令。"}`,
    key !== undefined && choice === "minimal" ? `先在本机只读调用 ${base}/v2/whoami，确认 key.id 为 ${key}。精简模式通过 mira_list_spaces 核实范围，无法单独确认 MCP 使用的 Key ID 时请明确标为未验证，禁止写入。` :
    key === undefined ? "" : `先在本机用这把 Key 只读请求 ${deployment(apiUrl)}/v2/whoami，连接后再用 mira.whoami 核对。两次都必须确认 key.id 为 ${key}。无法确认或不一致就停下，不要沿用旧 Key。`,
    approval,
    command ?? "",
    !manual && oauth
      ? "如果安装器只打印了 Claude Code 的配置命令，核对后按用户范围执行。需要登录时在 Claude Code 用 /mcp → mirabase → Authenticate，Codex 用 codex mcp login mirabase。"
      : claude ? "在 Claude Code 中，不要执行会把 Key 展开到参数的命令。只在用户范围添加连接，用单引号包住整个请求头并保留字面量 ${MIRABASE_AGENT_AUTH}。若客户端不支持变量替换，请停止并说明。" : "",
    "刷新 MCP 服务或开启新会话，确认工具已经加载。仅写入配置、完成登录和实际可调用是三个不同状态。若连接失败，报告失败步骤和去除敏感内容的错误，不要仅因当前对话没工具就认定授权失败。",
    includeSkill ? "仅限 Codex 和 Claude Code：检查当前客户端的用户级 Mirabase 技能。Codex 用 ~/.agents/skills/mirabase/SKILL.md，Claude Code 用 ~/.claude/skills/mirabase/SKILL.md。如果安装器没有安装且目录不存在，请把文末的 Markdown 原样安装到对应位置。不要覆盖已有技能，不启用对话上传或 hooks。" : "",
    `只读验证。调用 mira.whoami 并核对可见 Space，精简工具用 mira_list_spaces 核对范围。仅凭空间列表无法核实身份或写权限，未核实前不要启用自动记忆。${target === undefined ? "列出可用范围。" : `核对目标 Space ID ${target}，不可见时停止，不要改用其他空间。`}不要写入示例、测试文件或记忆。若需重启，先告诉我在新会话里如何继续验证。分别报告技能安装、连接和实际权限，未验证的部分请明确说明。`,
    memory ? `我选择为这个项目自动提取记忆，仅限 Codex 和 Claude Code。核实我的身份和写权限后，按下方技能规则将当前项目关联到 ${target}。仅在今后的真实任务中记录决策、分工和下一步，保留审核要求，不上传对话原文。` : "本次接入不启用自动记忆，不要自动向团队共享内容。",
  ] : [
    "Connect yourself to Mirabase. Inspect this client's setup first. Configure only this client. Preserve other connections and project files. Stop and explain any server or identity conflict.",
    manual ? `Add or reuse mirabase in this client's native MCP settings. Use Streamable HTTP at ${address}. Check the client's format and merge only this server. No installer is required.` : "",
    `Check existing connections first. On the same deployment, ${endpoint} and ${endpoint}/full both support full tools. Keep the current path and authorization. Check the tools actually loaded. An older grant may only expose lean tools. If dots in tool names are unsupported, offer ${endpoint}/lean with separate approval. Never change the deployment, identity or access scope silently.`,
    oauth
      ? `I chose to sign in with OAuth in my browser. Do not set Authorization manually or add an empty Bearer. Let the client manage the header. Stop and explain if an existing connection uses a different sign-in method. ${manual ? "Start authorization from the client. In Antigravity check only mirabase. Keep any existing url or serverUrl. Use serverUrl for a new entry. Select Automatic, then Authenticate. For stdio only, ask before trusting the third-party mcp-remote bridge, which caches OAuth credentials locally. With approval use npx with separate arguments -y, mcp-remote@0.16.6, the exact endpoint above, --transport, http-only. Do not switch credentials." : "If no usable connection exists, run the command below."} Let me approve Spaces and access. Never switch to an API key.`
      : `Use my existing key via MIRABASE_AGENT_AUTH. If unset, guide me through hidden local input. Never ask for the key in chat, print it, save its value or create another one. ${manual ? "Use the client's secure credential field to send an Authorization header with a bearer token. For stdio-only clients or those without a secure header setting, use the local adapter from the console with MIRABASE_MCP_URL set to the exact first endpoint. Pass the key to the stdio process only via its environment. For legacy HTTP + SSE use the local compatibility adapter only if the client can securely send the same bearer header on both GET and POST." : "Run the command below once the variable is available."}`,
    key !== undefined && choice === "minimal" ? `Verify key.id = ${key} locally via ${base}/v2/whoami. In lean mode use mira_list_spaces for access. Report the MCP key ID as unverified if unavailable and do not write.` :
    key === undefined ? "" : `First check ${deployment(apiUrl)}/v2/whoami locally using this key. After connecting, check mira.whoami. Both must report key.id = ${key}. Stop if missing or different. Never use an old key instead.`,
    approval,
    command ?? "",
    !manual && oauth
      ? "If the installer only prints a Claude Code setup command, check it and run it at user scope. For sign-in use /mcp → mirabase → Authenticate in Claude Code or codex mcp login mirabase in Codex."
      : claude ? "In Claude Code never run a command that expands the secret into its arguments. Add the user-scope connection only with the literal placeholder ${MIRABASE_AGENT_AUTH} in a single-quoted header. Stop if the client cannot substitute variables." : "",
    "Reload MCP or start a new session. Report configuration, authorization and working tools separately. A missing tool in the current chat does not prove authorization failed. Report the exact step and a sanitized error.",
    includeSkill ? "For Codex and Claude Code only, verify the user-level skill for this client. Codex uses ~/.agents/skills/mirabase/SKILL.md and Claude Code uses ~/.claude/skills/mirabase/SKILL.md. If the installer omitted it and the directory is absent, install the Markdown at the end verbatim there. Never overwrite an existing skill or enable hooks or transcript uploads." : "",
    `Verify read-only with mira.whoami and the Space directory, or mira_list_spaces on lean. A Space list alone cannot verify identity or write access. Keep automatic memory off until both are verified. ${target === undefined ? "Report visible access." : `Check target Space ID ${target}. Stop if unavailable. Never substitute another Space.`} Do not write samples, test files or memories. If a restart is needed, tell me first how to resume verification. Report skill installation, connection and actual permissions separately in my language. Say what remains unverified.`,
    memory ? `I opt in to automatic project memory in Codex or Claude Code only. After checking my identity and write access, associate only this project with ${target} as described in the skill. Keep decisions, owners and next steps from future real tasks, respecting review. Never share raw chat.` : "Do not enable automatic memory or automatic sharing during setup.",
  ]
  if (includeSkill) steps.push(`SKILL.md\n\n${skill.trim()}`)
  return steps.filter(Boolean).join("\n\n")
}
