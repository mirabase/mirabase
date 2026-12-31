/**
 * An agent receives setup instructions, never a credential. The key and prompt have separate copy buttons.
 * Keep the installer pinned to a published version (scripts/check-installer-pin.mjs). The console can ship
 * before npm does, so the prompt also carries the exact same Markdown for clients missing the skill.
 */
import type { Language } from "./i18n.ts"

export const INSTALLER_VERSION = "0.12.0"
export const INSTALL_COMMAND = `npx -y @mirabase/mcp@${INSTALLER_VERSION} install`
const HOSTS = ["claude-code", "codex", "cursor", "windsurf", "vscode"]
type Method = "oauth" | "key"

type Setup = {
  readonly apiUrl: string
  readonly language: Language
  readonly client?: string | undefined
  readonly spaceId?: string | undefined
  readonly expectedKeyId?: string | undefined
  readonly projectMemory?: boolean | undefined
  readonly skill: string
}

/** Explicit origin even on Cloud: a shell may have MIRABASE_API_URL set to a different deployment. */
export function installCommand(apiUrl: string, client: string | undefined, method: Method): string {
  const url = new URL(apiUrl)
  if (!/^https?:$/u.test(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("Expected an API address")
  const address = url.href.replace(/\/+$/u, "")
  const host = client !== undefined && HOSTS.includes(client) ? client : "HOST"
  const target = /^[\w./:@%+=,-]+$/u.test(address) ? address : `'${address.replaceAll("'", "'\\''")}'`
  // Do not reuse the server's MIRABASE_API_KEY. The agent variable also works in Cursor's filtered shell.
  const keyOption = method === "key" ? " --key-env MIRABASE_AGENT_AUTH" : ""
  return `${INSTALL_COMMAND} --auth ${method} --host ${host} --api-url ${target}${keyOption} --tools full --keep-existing --yes`
}

export function agentPrompt(method: Method, input: Setup): string {
  const { apiUrl, client, spaceId, language, skill } = input
  const command = installCommand(apiUrl, client, method)
  const choose = command.includes("--host HOST ")
  const oauth = method === "oauth"
  const target = spaceId !== undefined && /^[a-zA-Z0-9_.:-]{1,256}$/u.test(spaceId) ? spaceId : undefined
  const includeSkill = client === undefined || client === "codex" || client === "claude-code"
  const memory = includeSkill && input.projectMemory === true && target !== undefined
  const key = !oauth && input.expectedKeyId !== undefined && /^[a-zA-Z0-9_.:-]{1,256}$/u.test(input.expectedKeyId) ? input.expectedKeyId : undefined
  const claude = choose || client === "claude-code"
  const zh = language === "zh"
  const steps = zh ? [
    "请帮我连接 Mirabase。先检查当前客户端的配置。只配置这个客户端，保留已有连接、项目文件和其他服务。地址或身份冲突时请停下说明。",
    choose ? `将命令中的 HOST 换成当前客户端（${HOSTS.join("、")}）。无法判断时先问我。客户端不受支持或不能运行命令时，说明手动接入步骤，不要猜测或配置所有客户端。` : "",
    oauth
      ? "我选择了浏览器授权。请运行下方命令，并帮我打开登录页，由我选择 Space 和权限。"
      : "使用已有的 API Key。只通过本机专用变量 MIRABASE_AGENT_AUTH 引用它。如果尚未设置，请先指导我在本机终端隐藏输入并从该环境启动客户端。不要让我粘贴到对话中，不要打印、保存或生成另一把 Key。变量就绪后运行下方命令。",
    key === undefined ? "" : `先在本机用这把 Key 只读请求下方部署的 /v2/whoami，安装后再用 mira.whoami 核对。两次都必须确认 key.id 为 ${key}。无法确认或不一致就停下，不要沿用旧 Key。`,
    command,
    oauth
      ? "如果安装器只打印了 Claude Code 的配置命令，核对后按用户范围执行。需要登录时在 Claude Code 用 /mcp → mirabase → Authenticate，Codex 用 codex mcp login mirabase。不要改用 Key。"
      : claude ? "在 Claude Code 中，不要执行会把 Key 展开到参数的命令。只在用户范围添加连接，用单引号包住整个请求头并保留字面量 ${MIRABASE_AGENT_AUTH}。若客户端不支持变量替换，请停止并说明。" : "",
    includeSkill ? "仅限 Codex 和 Claude Code：检查当前客户端的用户级 Mirabase 技能。Codex 用 ~/.agents/skills/mirabase/SKILL.md，Claude Code 用 ~/.claude/skills/mirabase/SKILL.md。如果安装器没有安装且目录不存在，请把文末的 Markdown 原样安装到对应位置。不要覆盖已有技能，不启用对话上传或 hooks。" : "",
    `只读验证。调用 mira.whoami 并核对可见 Space，精简工具用 mira_list_spaces。${target === undefined ? "列出可用范围。" : `核对目标 Space ID ${target}，不可见时停止，不要改用其他空间。`}不要写入示例、测试文件或记忆。若需重启，先告诉我在新会话里如何继续验证。分别报告技能安装、连接和实际权限，未验证的部分请明确说明。`,
    memory ? `我选择为这个项目自动提取记忆。核实我的身份和写权限后，按下方技能规则将当前项目关联到 ${target}。仅在今后的真实任务中记录决策、分工和下一步，保留审核要求，不上传对话原文。` : "本次接入不启用自动记忆，不要自动向团队共享内容。",
  ] : [
    "Connect yourself to Mirabase. Inspect this client's setup first. Configure only this client. Preserve other connections and project files. Stop and explain any server or identity conflict.",
    choose ? `Replace HOST with the current client (${HOSTS.join(", ")}). Ask if uncertain. If unsupported or unable to run commands, give manual instructions. Never configure all clients.` : "",
    oauth
      ? "I chose to sign in with OAuth. Run the command below and open the browser so I can approve the Spaces and permissions."
      : "Use my existing key via the dedicated MIRABASE_AGENT_AUTH variable. If unset, first guide me through hidden local terminal input and launching this client from that environment. Never ask for the key in chat, print it, persist its value or issue another key. Run this when the variable is available.",
    key === undefined ? "" : `Before installing, check /v2/whoami locally on the deployment below with this key. After installing, check mira.whoami. Both must report key.id = ${key}. Stop if missing or different. Never use an old key instead.`,
    command,
    oauth
      ? "If the installer only prints a Claude Code setup command, check it and run it at user scope. For sign-in use /mcp → mirabase → Authenticate in Claude Code or codex mcp login mirabase in Codex. Keep OAuth."
      : claude ? "In Claude Code never run a command that expands the secret into its arguments. Add the user-scope connection only with the literal placeholder ${MIRABASE_AGENT_AUTH} in a single-quoted header. Stop if the client does not support variable expansion." : "",
    includeSkill ? "For Codex and Claude Code only, verify the user-level skill for this client. Codex uses ~/.agents/skills/mirabase/SKILL.md and Claude Code uses ~/.claude/skills/mirabase/SKILL.md. If the installer omitted it and the directory is absent, install the Markdown at the end verbatim there. Never overwrite an existing skill or enable hooks or transcript uploads." : "",
    `Verify read-only with mira.whoami and the Space directory, or mira_list_spaces on lean. ${target === undefined ? "Report visible access." : `Check target Space ID ${target}. Stop if unavailable. Never substitute another Space.`} Do not write samples, test files or memories. If a restart is needed, tell me first how to resume verification. Report skill installation, connection and actual permissions separately in my language. Say what remains unverified.`,
    memory ? `I opt in to automatic project memory. After checking my identity and write access, associate only this project with ${target} as described in the skill. Keep decisions, owners and next steps from future real tasks, respecting review. Never share raw chat.` : "Do not enable automatic memory or automatic sharing during setup.",
  ]
  if (includeSkill) steps.push(`SKILL.md\n\n${skill.trim()}`)
  return steps.filter(Boolean).join("\n\n")
}
