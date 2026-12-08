<p align="center"><img src="docs/assets/brand/mirabase-banner-dark.webp" alt="Mirabase" width="600"></p>

<p align="center">
  <a href="https://github.com/mirabase/mirabase/actions/workflows/ci.yml"><img src="https://github.com/mirabase/mirabase/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/mirabase/mirabase/discussions"><img src="https://img.shields.io/github/discussions/mirabase/mirabase" alt="Discussions"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0"></a>
  <a href="https://discord.gg/6ABG3vbdn5"><img src="https://img.shields.io/badge/chat-Discord-5865F2.svg" alt="Discord"></a>
</p>

<p align="center"><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.es.md">Español</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a></p>

**Mirabase 是开源的 Agentic Dropbox：一款引擎，为 AI Agent 提供文件系统、知识库和长期记忆**，不必再把记忆服务、文件存储和 RAG 流水线拼接在一起。Agent 通过 REST 或 MCP 写入文件和对话。Mirabase 为每次写入生成版本、建立检索索引，并提取记忆；每条记忆都会标明所依据的文件版本和原句，并随文件改动而更新（[与同类产品对比](https://mirabase.io/compare)）。

<img alt="短片：launch.md 写入第 1 版后立即可被检索；从中提取的事实和记忆都引用第 1 版。把周五改成周一后，未变化的记忆迁移到第 2 版，关于周五的那条记忆被替换，因此“什么时候发布”的答案是周一，并引用 launch.md 第 2 版。" src="docs/assets/films/05-files-to-memory.gif" width="820">

在短片中，`launch.md` 写入第 1 版后立即可被检索，从中提取的事实和记忆都引用第 1 版。把“Friday”改成“Monday”后，未变化的记忆迁移到第 2 版，关于“Friday”的那条记忆被替换，因此“When do we ship?”的答案是“Monday”，并引用 `launch.md` 第 2 版。

单次调用上下文编译器，即可在 token 预算内返回任务所需的内容：在一项 LoCoMo 测试中，输入 token 比传入整个对话减少 82%，准确率为后者的 96%（[基准评测](#基准评测)）。Mirabase 既可以运行在你自己的基础设施上，也可以使用托管版 [Mirabase Cloud](https://mirabase.io/?utm_source=github&utm_medium=readme&utm_campaign=oss)；它面向需要保存工作文件、并在多次会话之间记住决定的 Agent。

| 你想要 | 从这里开始 |
| --- | --- |
| 让 Claude Code 或 Codex 跨会话记住内容 | [mirabase/skills](https://github.com/mirabase/skills)：Claude Code 插件，并提供适用于 Codex 的 `AGENTS.md` 小节 |
| 基于 API 构建 Agent | 先看[快速开始](#快速开始)，再看[在代码中使用](#在代码中使用) |
| 不想自己运行服务器 | 托管版 [Mirabase Cloud](https://mirabase.io/?utm_source=github&utm_medium=readme&utm_campaign=oss)：在 [console.mirabase.io](https://console.mirabase.io) 用 GitHub 登录并创建 API 密钥 |
| 部署到自己的基础设施 | [自托管](docs/self-hosting.md) |
| 从 Mem0、Zep 或 Letta 迁移 | [@mirabase/migrate](integrations/migrate/)（早期版本）：导入你从这些服务导出或保存的 JSON |
| 在 Mirabase Cloud 与自己的服务器之间迁移 | 文件可通过 Space 导出和导入迁移（两者之间尚未做端到端测试）；记忆和版本历史不会随之迁移（[迁移范围](docs/editions.md#moving-data-between-deployments)） |

> [!NOTE]
> 尚未正式发布：0.11.0 尚未发布，因此快速开始会从本地签出的源码构建引擎（只需一次，视机器而定，约 6 到 15 分钟），API 仍可能变更。托管版 [Mirabase Cloud](#mirabase-cloud) 无需构建。详见[尚未提供](#尚未提供)。

[快速开始](#快速开始) · [接入 Agent](#接入-agent) · [工作原理](#工作原理) · [基准评测](#基准评测) · [文档](docs/README.md) · [自托管](docs/self-hosting.md) · [Mirabase Cloud](#mirabase-cloud) · [路线图](ROADMAP.md)

## 工作原理

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/layers-dark.svg">
  <img alt="Space 的四层结构：Agent 写入文件和对话；它们先存为带版本的文件，再经解析和索引形成知识，并提炼为引用文件版本和原句的记忆；上下文编译器从这三层中取材，在 token 预算内为每个任务返回一份带引用的上下文包。" src="docs/assets/layers-light.svg" width="680">
</picture>

一个 Space 在同一份数据上构建了四层结构，每一层都建立在上一层之上。下面每一层各配有一段 18 秒的短片（英文）；页面顶部的短片展示文件被编辑后会发生什么。

### 1. 带版本的文件

Agent 按路径写入文件。每次变更都会生成一个不可变版本，Space 还带有分支和回收站。在短片中，三个 Agent 共用一个 Space，各自持有自己的密钥和角色。编码 Agent 直接写代码，研究 Agent 对计划的修改需要等待审批，每次变更都进入变更流，还有一个文件回退到了较早的版本。

<img alt="短片：三个 Agent 共用一个 Space，各自持有自己的密钥和角色。编码 Agent 直接写代码，研究 Agent 对计划的修改需要等待审批，每次变更都进入变更流，并有一个文件被回退到较早的版本。" src="docs/assets/films/01-file-system.gif" width="820">

### 2. 提取的知识

对每个版本进行解析、分块，并建立全文和向量检索索引（包含表格）。在短片中，可选的知识地图（默认关闭）按主题归类 Space 中的事实，把提到相同人物和公司的文件关联起来，标出一份重复文件和一份已被取代的合同，并且不用模型就对表格的一列求和。

<img alt="短片：可选的知识地图按主题归类 Space 中的事实，把提到相同人物和公司的文件关联起来，标出一份重复文件和一份已被取代的合同，不用模型就对表格的一列求和，并返回一条引用 launch.md 第 2 版的事实。" src="docs/assets/films/02-knowledge-base.gif" width="820">

### 3. 可溯源的记忆

从文件和对话中提取的事实会成为记忆，每条均引用对应的文件版本和原句。在短片中，聊天内容变成引用出处的记忆。从柏林搬到里斯本之后，关于柏林的记忆保留在历史记录中，读取时返回里斯本；遗忘一个电话号码会将其隐藏，并且可以撤销；新会话会使用已保存的偏好。

<img alt="短片：聊天内容变成引用出处的记忆。从柏林搬到里斯本之后，关于柏林的记忆保留在历史记录中，读取时返回里斯本；要求忘记一个电话号码会将其隐藏，并且可以撤销；新会话会使用已保存的偏好。" src="docs/assets/films/03-memory.gif" width="820">

### 4. 上下文编译器

单次调用即可返回一个带引用的上下文包：按任务从上述三层中汇总，对照调用方权限复核后裁剪至 token 预算内。在短片中，一个任务的上下文超出 4,000 token 的预算，`POST /v2/retrieval/context` 在预算内编译出一个上下文包。在 LoCoMo 上由 Claude Haiku 作答时，包含指令、问题和上下文包在内的完整回答提示词每个问题为 5,510 个 token，而放入整个对话需要 31,299 个；准确率为 82.92%，整个对话为 86.10%（[基准评测](#基准评测)）。

<img alt="短片：一个任务的上下文超出 4,000 token 的预算，POST /v2/retrieval/context 在预算内编译出一份带引用的上下文包。在 LoCoMo 上由 Claude Haiku 作答时，每个问题输入 5,510 个 token，放入整个对话则需要 31,299 个；准确率为 82.92%（整个对话为 86.10%）。" src="docs/assets/films/04-context-compiler.gif" width="820">

### 为什么以文件为核心

Mirabase 以源文件为唯一可信来源，版本、检索段落和记忆都由它派生。当你把一份规则文件里的 14 天改成 30 天时，引用原句未变的记忆会立即迁移到新版本；关联到改动文本的记忆则会重新提炼，并在单个事务中完成替换（若一直没有更新，默认在 6 小时宽限期后下线）。删除文件会隐藏其派生记忆，恢复文件会一并还原，彻底清除则会删除这些记忆，除非仍有其他来源支持它们。

## 为什么选择 Mirabase

- **记忆、文件系统和知识库，一个引擎全包。** Agent 的工作文件、可检索的知识和长期记忆存在同一处，通过同一套 API（REST 和 MCP）访问，不必再把记忆服务、文件存储和 RAG 管线拼在一起。
- **带版本历史的文件。** Agent 按路径写入文件，每次变更都会生成不可变版本，支持列出、对比差异和恢复，同时支持分支、快照和回收站。可解析文本、Markdown、PDF、Office 文档和网页；配置 OCR 和转录后，还可解析图片和音频。
- **可溯源的记忆。** 从文件和对话提取的记忆会标明所依据的文件版本和原句，也支持直接写入记忆。提取记忆和回答问题需要接入由你选定的模型端点；不会替你预先选定任何模型。
- **随编辑更新的记忆。** 文件变更后，关联到未改动句子的记忆会立即迁移到新版本，后台任务则会替换来自已编辑文本的记忆。当事实发生变化时（在“住在巴黎”之后出现“搬到了柏林”），旧记忆会保留在历史记录中并附带 `replaced_by`，读取时会优先返回当前值。
- **上下文编译器，省下 token 成本。** 单次调用上下文编译器（`POST /v2/retrieval/context`）即可为任务组装段落、记忆和文件，以贴合你的 token 预算。在一项 LoCoMo 测试中，其输入 token 比传入整个对话减少 82%，同时保留 96% 的准确率（[基准评测](#基准评测)）。
- **无据不答，遗忘可撤销。** `POST /v2/retrieval/answer` 会引用文件版本，当已存内容无法支撑回答时返回 `status: "abstained"`。遗忘一条记忆会立即将其隐藏，默认 30 天内仍可恢复；清除则是永久性的。
- **开放、模块化、便于二次开发。** Apache-2.0 许可。模型、嵌入、重排、OCR 和转录都在类型化接口之后：可以用任何 OpenAI 兼容端点或 Ollama，也可以加插件。稠密检索在 Qdrant 中运行，小规模部署也可以在 PostgreSQL 内完成；文件可存 S3 兼容存储或本地磁盘；SDK、CLI 和框架集成都在本仓库中。见[扩展 Mirabase](docs/architecture.md#extending-mirabase)。

## 快速开始

不想自己部署？[Mirabase Cloud](https://mirabase.io/?utm_source=github&utm_medium=readme&utm_campaign=oss) 以托管服务的形式提供相同的引擎和 API。

前置条件：

- Git
- Docker Engine 20.10 及以上、Compose 2.24 及以上（macOS 可用 Docker Desktop、OrbStack 或 Colima；Linux 安装 `docker-ce` 和 `docker-compose-plugin`），为 Docker 分配 6 GiB 内存，并留出 12 GB 可用磁盘
- 兼容 Bash 的 shell（Windows 请使用集成 Docker Desktop 的 WSL 2，并在 WSL 内用 WSL 自带的 `git` 克隆，见[需要准备什么](docs/self-hosting.md#what-you-need)；尚未实测）。不用 WSL 时，入门环境可在 PowerShell 中运行，但下面的 `git clone`、`eval` 和 `curl` 命令是 Bash 写法：改用的命令见[不用 WSL 的 Windows](docs/configuration.md#windows-without-wsl)
- `curl`，以及执行 [docs/mcp.md](docs/mcp.md) 中密钥命令所需的 `jq`
- 运行时无需模型 API Key，也无需在本地安装 Node.js：入门环境在 Docker 中运行，自带一个本地小型向量模型，因此文件、版本和检索立即可用。回答问题和提取记忆需要一个由你选定的语言模型（见下方的提示；[在代码中使用](#在代码中使用)一节的示例需要 Node.js 24 和 pnpm，或 Python、Go）。完整清单见[需要准备什么](docs/self-hosting.md#what-you-need)，`./scripts/self-host.sh doctor --starter` 会逐项检查

由于尚未发布引擎镜像，首次启动会从本地签出的源码构建 `mirabase-engine:local`，视机器和网络而定，约需 6 到 15 分钟（后续启动会直接复用该镜像；更新代码后请加上 `--build`）。首次启动还会下载一次小型向量模型（610 MiB），所以不配置密钥也能按语义检索。三条命令即可启动引擎和数据库，并将 API URL 和密钥加载到当前 shell：

```bash
git clone https://github.com/mirabase/mirabase.git && cd mirabase
docker compose -f compose.quickstart.yml up -d --wait
eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"
```

从首个正式版本起，[`scripts/install.sh`](scripts/install.sh) 可用一条命令 `curl -fsSL https://raw.githubusercontent.com/mirabase/mirabase/main/scripts/install.sh | sh` 代替克隆和启动：它把最新版本下载到 `./mirabase`，使用已发布的引擎镜像启动入门环境，在找到模型服务商的密钥或 Ollama 时询问使用哪个模型（否则不选定任何模型），并打印接下来要运行的 `eval` 和演示命令。它需要 Docker、`curl` 和 `tar`，不使用 `sudo`。

> [!IMPORTANT]
> **不会替你预先选定语言模型。** 入门环境保存文件并记录版本，用自带的本地小型向量模型按语义检索；在你选定模型之前，回答请求返回 `503 answer_not_configured`，也不会提取记忆。在 shell 中导出一个模型服务商的密钥（`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`GEMINI_API_KEY` 等）或启动 Ollama，再运行 `./scripts/setup-models.sh`：它会列出找到的模型、询问使用哪一个、写入 `.env`、重启引擎，并对每个模型做一次真实调用来检查（见[配置说明](docs/configuration.md#models)）。如需在没有模型的情况下查看完整流程，可运行 `./scripts/setup-models.sh --provider stand-in` 接入一个把原句照引回来的替身。它不是语言模型：请只用于演示程序和示例，不要用于自己的文件。

运行演示程序，查看写入、编辑、版本差异和检索；接入模型后，还会继续展示提取的记忆以及带引用的回答：

```bash
docker compose -f compose.quickstart.yml exec engine node dist/starter/main.js demo
```

```text
1. Write /demo/launch.md
   version ver_9b70…
2. Edit "on Friday" to "on Monday" with If-Match: "ver_9b70…"
   version ver_b1d0…
3. History of /demo/launch.md: 2 versions in total, newest first: ver_b1d0…, ver_9b70…
   -We ship the Quokka release on Friday.
   +We ship the Quokka release on Monday.
4. Search: When do we ship the Quokka release?
   /demo/launch.md @ ver_b1d0… (the edited version)
   "We ship the Quokka release on Monday."
5. Memories extracted from the file
   skipped: no language model is connected, so nothing extracts memories. Connect one (a provider key in your
   shell, or Ollama on this machine): ./scripts/setup-models.sh
6. Answer: When do we ship the Quokka release?
   skipped: no language model is connected (the API answers 503 answer_not_configured). The same command
   connects one.
```

第 4 步检索到编辑后的句子，并引用了新版本（`ver_b1d0…`）。运行 `./scripts/setup-models.sh` 之后，第 5 步会列出从该版本提取的记忆，每条都附有所依据的原句；第 6 步的回答也引用了同一个版本。

<img alt="终端录屏：演示程序写入文件、使用 If-Match 编辑文件、展示两个版本、列出从编辑后版本提取的记忆，并引用该版本回答问题。" src="docs/assets/demo.gif" width="820">

<sub>演示程序将文件中的“Friday”修改为“Monday”；提取出的各条记忆和回答均引用了编辑后的版本。使用 <code>docs/assets/record-demo.sh</code> 在选定替身作为模型的入门环境（<code>./scripts/setup-models.sh --provider stand-in</code>）中录制，2 倍速播放。</sub>

如需直接试用 REST API，可写入一个文件并检索它：

```bash
curl -fsS -X PUT "$MIRABASE_API_URL/v2/spaces/default/files?path=/notes/plan.md" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: text/markdown" \
  --data-binary 'We ship on Friday. Tina owns the launch.'

curl -fsS -X POST "$MIRABASE_API_URL/v2/retrieval/search" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"query": "who owns the launch"}'

curl -fsS -X POST "$MIRABASE_API_URL/v2/retrieval/context" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"task": "when do we ship, and who owns the launch?", "budget_tokens": 2000}'
```

检索响应会返回 `/notes/plan.md` 以及写入时生成的 `version_id`。最后一条调用的是上下文编译器：它接收 `task`（检索接收 `query`），在 `budget_tokens` 之内为这个任务返回一个上下文包，其中 `rendered.text` 可以直接放进提示词，`items` 注明引用的文件和版本。如果命令失败，可以运行 `docker compose -f compose.quickstart.yml logs engine` 查看原因。如果 `up` 报 `port is already allocated`，说明 4010 端口已被其他程序占用：在 `compose.quickstart.yml` 同目录的 `.env` 文件中加入 `MIRABASE_PORT=4020`，再运行一次 `up`。修改 `MIRABASE_PORT` 后，请重新运行 `eval` 那一行：它会输出带新端口的地址。

接入模型之前存入的文件还没有记忆（由替身处理过的文件则保留它照抄的句子）。`./scripts/setup-models.sh` 接入真实模型时，会报告这类文件有多少，并询问是否提取它们的记忆（`docker compose -f compose.quickstart.yml exec engine node dist/starter/main.js redistill`：每个文件调用一次模型，在后台进行）。DashScope 预设只调用新加坡（国际）地域，中国大陆（北京）地域的密钥会返回 401：请用 `./scripts/setup-models.sh --provider dashscope --llm-base-url https://dashscope.aliyuncs.com/compatible-mode/v1 --ocr off --transcription off`，向量模型的设置见[配置说明](docs/configuration.md#dashscope-keys-from-mainland-china)。停止入门环境可运行 `docker compose -f compose.quickstart.yml down`（加上 `-v` 会同时删除数据和密钥）。

入门环境只用于试用，不要存放真实数据：数据库密码是固定的，接口走明文 HTTP，请只在 `127.0.0.1` 上使用；真实数据请用[单机部署](docs/self-hosting.md#docker-compose-one-machine)。`env` 命令给出的 `MIRABASE_API_KEY` 是根密钥：不要在这个 shell 里启动编码 Agent，请为每个 Agent 单独签发密钥（[docs/mcp.md](docs/mcp.md#give-the-agent-its-own-key)）。

## 在代码中使用

在 0.11.0 发布前，`npm install @mirabase/sdk` 和 `pip install mirabase` 安装的是比本代码更旧的 0.4.0，请直接从本地签出的源码安装 SDK（见 [docs/sdks.md](docs/sdks.md)）。客户端会自动读取上面 `env` 命令加载的入门环境 URL 和密钥。

**TypeScript**

```ts
import { Mirabase } from "@mirabase/sdk";

const mb = new Mirabase(); // reads MIRABASE_API_URL and MIRABASE_API_KEY

await mb.files.write(
  "/notes/plan.md",
  "# Plan\n\nWe ship on Friday. Tina owns the launch.\n",
  { waitSeconds: 10 },
);
const pack = await mb.context("when do we ship, and who owns it?", {
  budget_tokens: 2000,
  render: "compact",
});
console.log(pack.rendered?.text); // passages and memories, within 2,000 tokens
```

**Python**

```python
from mirabase import Mirabase

mb = Mirabase()  # reads MIRABASE_API_URL and MIRABASE_API_KEY

mb.files.write(
    "/notes/plan.md",
    "# Plan\n\nWe ship on Friday. Tina owns the launch.\n",
    wait_seconds=10,
)
pack = mb.context(
    "when do we ship, and who owns it?",
    budget_tokens=2000,
    render="compact",
)
print(pack["rendered"]["text"])  # passages and memories, within 2,000 tokens
```

## 接入 Agent

引擎在 `$MIRABASE_API_URL/mcp` 提供 MCP 端点。请为每个 Agent 分配独立密钥，并将其权限限定在所需的 Space 和目录范围内（见 [docs/mcp.md](docs/mcp.md#give-the-agent-its-own-key)）。切勿在长期运行的客户端中配置根密钥；根密钥拥有租户的全部权限，包括签发新密钥。将 Agent 的密钥存入 `AGENT_KEY` 后，即可将该服务添加到你的客户端：

**Claude Code**

```bash
claude mcp add --transport http mirabase "$MIRABASE_API_URL/mcp" \
  --header "Authorization: Bearer $AGENT_KEY"
```

**Codex** 保存的是环境变量名而非密钥本身，因此请在启动 Codex 的 shell 中导出 `AGENT_KEY`：

```bash
codex mcp add mirabase --url "$MIRABASE_API_URL/mcp" --bearer-token-env-var AGENT_KEY
```

`/mcp?toolsets=core,memory` 仅列出核心和记忆工具，可将 Agent 每次连接加载的工具定义缩减约 40%（[基准测试](docs/benchmarks.md#mcp-tool-definition-tokens)）。[docs/mcp.md](docs/mcp.md#connect-a-client) 给出了 Cursor、Claude Desktop 等其他客户端的接入步骤、每种客户端需要预先安装的软件，以及用于保存对话的 Claude Code 插件（插件用来替代上面那条 `claude mcp add` 命令，两者不要同时使用）。自托管的引擎和 Mirabase Cloud 目前都还不提供面向 MCP 客户端的 OAuth 登录，因此客户端要在 `Authorization` 请求头中携带 API 密钥连接：claude.ai 可以这样连接，而只提供 OAuth 登录的客户端（例如 ChatGPT）暂时无法连接（[托管聊天应用](docs/mcp.md#hosted-chat-apps)）。

<details><summary>让 Claude Code 或 Codex 帮你完成配置</summary>

在空目录中打开 Claude Code 或 Codex，粘贴以下提示词：

```text
克隆 https://github.com/mirabase/mirabase，进入新建的 mirabase 目录并阅读 AGENTS.md。
按照其中 "If you were asked to set Mirabase up for someone" 一节的说明在本机配置 Mirabase：检查前置条件，使用 Docker Compose 启动入门环境，加载 API URL 和密钥，并运行演示程序。
然后询问我使用哪个 MCP 客户端，以及该 Agent 是仅允许读取还是同时允许写入。
按照 docs/mcp.md 的说明，创建具有对应权限的专用 API Key，用该密钥将客户端连接到本地 MCP 服务，然后检查客户端中是否已列出该服务。切勿将根密钥写入客户端配置，也不要完整打印任何密钥。
请说明每一步的操作；如果某条命令失败，请停止并解释原因。
```

</details>

## 底层实现

- **单一引擎进程，按角色分工。** 单个 Node.js 引擎（`apps/mirabase-engine`）同时承担 `/v2`、`/mcp` 和后台任务；通过 `MIRABASE_ROLE` 可选择 `ingest`、`retriever`、`worker`，不设置时三者同时启用。
- **PostgreSQL 统一管状态和队列。** PostgreSQL 存储文件、版本、分块、记忆以及任务队列，租户间通过行级安全隔离，无需单独部署消息中间件。
- **原件与向量分开存放。** 原始文件保存在对象存储或本地目录中；稠密向量保存在向量索引中，入门环境下则直接存入 PostgreSQL。
- **模型以 HTTP 端点接入。** 嵌入、重排和对话模型均为可选的 HTTP 端点。
- **返回前复核。** 检索候选集在返回前都会对照 PostgreSQL 复核调用方权限和当前有效版本。

记忆从写入到遗忘的生命周期、请求链路、仓库目录结构及扩展方法见 [docs/architecture.md](docs/architecture.md)（编码 Agent 可直接阅读 [AGENTS.md](AGENTS.md)）。

## 基准评测

LoCoMo，1,540 道题：

| 系统 | 准确率 |
| --- | --- |
| Mirabase（旧版 v1 API，自测） | 82.21% |
| MemOS | 80.76% |
| Mem0 | 64.20% |

三个系统均在相同的评测框架（EverOS）中运行，使用相同的回答模型 gpt-4.1-mini，并由 gpt-4o-mini 进行评判（对于 MemOS 和 Mem0，与另外两个评判模型取平均值）。设置与注意事项：[docs/benchmarks.md](docs/benchmarks.md)。

### 输入 token

与将整个对话提供给模型相比，Mirabase 使用的输入 token 减少 82%，同时保留 96% 的准确率（LoCoMo，Claude Haiku 作答）。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/token-chart-dark.svg">
  <img alt="LoCoMo 每个问题输入 token 数的柱状图，Claude Haiku 作答：将整个对话放入提示词，31,299 个 token，准确率 86.10%；Mirabase 上下文（深度层级，4,000 token 预算），5,510 个 token，准确率 82.92%。" src="docs/assets/token-chart-light.svg" width="820">
</picture>

| 配置（LoCoMo，Claude Haiku 作答） | 准确率 | 每个问题的输入 token 数 |
| --- | --- | --- |
| 将整个对话放入提示词 | 86.10% | 31,299 |
| Mirabase 上下文（深度层级，4,000 token 预算） | 82.92% | 5,510 |

输入 token 统计的是完整的回答提示词：指令、问题和上下文。token 对比在本仓库的 `/v2` API 上运行（2026-12-02）；第一张表（1,540 题）在更早的 v1 API 上运行。LoCoMo 没有留出集划分，且评测框架和逐题输出尚未放入本仓库（[设置与注意事项](docs/benchmarks.md)）。

## 部署

以下四种方案使用相同的镜像和数据库迁移脚本，区别仅在于驱动和副本数量。在单机上，执行 `./scripts/self-host.sh up` 一条命令即可完成配置并启动完整的 Docker Compose 服务栈。在 0.11.0 发布前暂无公开镜像，因此 Kubernetes 和 AWS 部署需要先[从本地源码构建镜像](docs/self-hosting.md#build-the-image)并推送到可访问的镜像仓库。

| | 入门环境 | 单机部署 | Kubernetes | AWS |
|---|---|---|---|---|
| 适用场景 | 试用和开发；不适合存放真实数据 | 小团队、内部工具 | 有平台团队的企业 | 希望部署在自有云账号的团队 |
| 运行组件 | 引擎、数据库和一个小型向量模型；原件存本地卷；检索在库内完成 | 引擎、数据库、向量索引、对象存储、可选 TLS 代理 | API 和 worker 副本；接入自有的托管数据库和存储 | Fargate 服务、托管数据库、对象存储、负载均衡器 |
| 启动方式 | [三条命令](#快速开始) | [`./scripts/self-host.sh up`](docs/self-hosting.md#docker-compose-one-machine)（或依次执行 `init`、`docker compose up -d --wait`、`docker compose run --rm -T bootstrap`） | [创建两个 Secret，再执行 `helm install`](docs/self-hosting.md#kubernetes) | [部署模板栈，再运行三项一次性任务](docs/self-hosting.md#aws) |
| 模型 | 本地小型嵌入模型；回答模型用 `./scripts/setup-models.sh` 选定 | 本地小型嵌入模型；对话模型用 `./scripts/self-host.sh models` 添加 | 在 `config` 中填写的端点；填写前按共同词语检索 | 以堆栈参数填写的端点；填写前按共同词语检索 |
| 规模上限 | 单进程；稠密检索上限为单个检索范围约 50,000 个分块，超出后仅支持文本检索 | 单机；可增加 worker 进程 | API 与 worker 独立扩缩容 | 配置 `VectorIndexUrl` 时与 Kubernetes 相同；未配置时同入门环境的稠密检索上限（单个范围约 50,000 个分块） |
| 指南 | [入门环境](docs/self-hosting.md#starter) | [Docker Compose](docs/self-hosting.md#docker-compose-one-machine) | [Kubernetes](docs/self-hosting.md#kubernetes) | [AWS](docs/self-hosting.md#aws) |

<details><summary>平台支持</summary>

| 平台 | 入门环境与 Compose | 状态 |
|---|---|---|
| macOS（Apple Silicon，Docker Desktop） | 支持 | 由维护者运行（入门环境与 Compose） |
| Linux x86-64 | 支持 | 每次变更均由 CI 快速开始任务运行验证 |
| Linux arm64 | 支持 | 已构建 arm64 镜像；尚未做端到端测试 |
| Windows 11（WSL 2 + Docker Desktop） | 预计可用 | 尚未测试。CLI 在 WSL 2 中运行，暂无原生 Windows 版本（[docs/sdks.md](docs/sdks.md#cli)） |
| Windows 11（PowerShell + Docker Desktop，仅入门环境） | 预计可用 | 有一份外部用户的入门环境运行报告；维护者和 CI 均未运行 |
| Kubernetes 1.28 及以上 | Helm chart | 已在 CI 中渲染并校验；CI 仅用 `values-minimal.yaml` 在 kind 集群上安装 |

</details>

## Mirabase Cloud

Mirabase Cloud 在 [mirabase.io](https://mirabase.io) 以托管服务的形式提供相同的引擎和 API。开始使用：在 [console.mirabase.io](https://console.mirabase.io) 用 GitHub 登录并创建 API 密钥。除非你指定其他地址，SDK、CLI 和 MCP 安装器都会连接 `https://api.mirabase.io`，MCP 客户端则连接 `https://api.mirabase.io/mcp`。引擎不会发送任何使用遥测数据；自托管版与托管版的差异见 [docs/editions.md](docs/editions.md)。自托管部署不是试用版：除非你自己设置，否则没有存储量和每月写入次数的配额。代码可以原样在两者之间迁移；数据只能以文件形式迁移，方式是 Space 导出和导入；Mirabase Cloud 与自托管引擎之间的迁移尚未做端到端测试（[迁移范围](docs/editions.md#moving-data-between-deployments)）。

## 集成

| 类别 | 包含内容 |
|---|---|
| Agent 客户端 | `/mcp` 处的 MCP 服务；面向 Claude Code、Codex、Cursor、Windsurf、VS Code 和 Claude Desktop 的配置与安装器（[integrations/mcp](integrations/mcp/)）；包含 skills 和 hooks 的 Agent 插件（[mirabase/skills](https://github.com/mirabase/skills)） |
| SDK | TypeScript（`@mirabase/sdk`）、Python（`mirabase`）、Go，以及用于挂载和同步 Space 的 Go CLI（[docs/sdks.md](docs/sdks.md#cli)） |
| TypeScript 框架 | Vercel AI SDK、LangChain.js、LangGraph.js、OpenAI Agents SDK、Mastra |
| Python 框架 | LangChain、LangGraph、LlamaIndex、OpenAI Agents SDK、CrewAI |
| 示例 | 与文件对话、分支审阅、按用户隔离的记忆、研究助手、编码 Agent 记忆（[examples](examples/README.md)） |

从本地源码构建 SDK 和 CLI 的步骤见 [docs/sdks.md](docs/sdks.md)，框架适配器见 [integrations/README.md](integrations/README.md)。

## 扩展 Mirabase

Mirabase 可以通过以下方式扩展：HTTP API（`/v2`，接口描述见 `GET /v2/openapi.yaml`，面向 Agent 的说明见 `GET /llms.txt`）、MCP 服务（`/mcp`，支持工具集过滤，`/mcp/lean` 提供更精简的接口面）、存放在 Space 中的 skills、Claude Code 插件（[mirabase/skills](https://github.com/mirabase/skills)，配置见 [docs/mcp.md](docs/mcp.md#claude-code)）、变更流与 Webhook，以及模型提供商插件（[docs/providers.md](docs/providers.md)）。具体做法和目前还不能扩展的部分见 [docs/architecture.md](docs/architecture.md#extending-mirabase)。

## 尚未提供

目前还是早期版本：本仓库尚未发布正式版本，自托管部署的控制台刚刚加入，API 可能变更。完整清单：

<details><summary>目前缺少的内容</summary>

- **尚未发布正式版本。** 首个发布版本将是 0.11.0。在此之前：
  - npm 上的 `@mirabase/sdk` 0.4.0 和 PyPI 上的 `mirabase` 0.4.0 发布早于本仓库开放，比此处源码旧。请从本地签出的源码构建 SDK（[docs/sdks.md](docs/sdks.md)）。
  - CLI 和 MCP 安装器已有候选版本发布在 npm 上：`npm install -g @mirabase/cli`、`npx @mirabase/mcp install`。
  - 框架集成和 `@mirabase/migrate` 已在 npm 和 PyPI 上发布 0.11.0 候选版本，但它们需要 SDK 0.11（候选版本也可以），而 npm 和 PyPI 上只有 SDK 0.4.0，因此暂时无法从包仓库安装。`mirabase-openai-agents` 尚未发布到 PyPI。目前请从本地签出的源码构建它们（[integrations/README.md](integrations/README.md)）。
  - 正式版引擎镜像尚未发布：Compose 文件会直接从本地源码构建。
- **自托管部署的控制台刚刚加入。** `mirabase web` 在本机提供 Mirabase Cloud 的控制台，不含账户、团队和计费（[控制台](docs/sdks.md#the-console)）。已发布的 CLI 尚未包含它：下一个版本发布前，请从本仓库构建 CLI。未带控制台构建产物的二进制文件会改为提供一个较小的仪表盘。
- **Kubernetes 和 AWS 没有备份命令。** `./scripts/self-host.sh backup`、`restore` 和 `doctor` 覆盖入门环境与单机部署；Kubernetes 和 AWS 请用云服务商的快照备份（见[自托管文档](docs/self-hosting.md#backups)）。
- **未经测试的部署目标。** CI 仅用 `values-minimal.yaml` 在 kind 集群上安装 Helm chart；其他取值（例如带对象存储和向量索引的默认配置）尚未在集群上运行。Windows 上只有一份外部的入门环境运行报告，维护者和 CI 都没有运行过。
- **已公布的基准评测为早期测量结果。** [docs/benchmarks.md](docs/benchmarks.md) 中的数据尚未满足 [docs/measuring.md](docs/measuring.md) 中的所有规则：LoCoMo 运行结果没有留出集划分，且评测框架和逐题输出尚未放入本仓库。按该方法重新运行的结果将替换这些数据。
- **部署之间只能迁移文件。** Space 导出包含每个文件在其路径上的最新版本；通过 `ingest` 写入的文本和对话、记忆以及版本历史都不会迁移，无论是在 Mirabase Cloud 与自托管引擎之间，还是在两个自托管部署之间。Mirabase Cloud 与自托管引擎之间的迁移尚未做端到端测试（[docs/editions.md](docs/editions.md#moving-data-between-deployments)）。
- **API 仍处于 1.0 之前**，次版本之间可能存在变更（[docs/versioning.md](docs/versioning.md)）。

</details>

## 路线图与功能请求

接下来做什么，欢迎告诉我们。公开路线图 [mirabase.io/roadmap](https://mirabase.io/roadmap) 列出正在进行和已经计划的工作；那里的投票功能即将开放，在此之前，请在 [Discussions > Ideas](https://github.com/mirabase/mirabase/discussions/categories/ideas) 中为想法点赞或发起新想法。已经确定的方向见 [docs/roadmap.md](docs/roadmap.md)。

- **提交功能请求：** 新建一个[功能请求](https://github.com/mirabase/mirabase/issues/new?template=feature_request.yml)，先写你想解决的问题，再写希望 Mirabase 怎么做。
- **还没想清楚？** 在 [Ideas](https://github.com/mirabase/mirabase/discussions/categories/ideas) 发起讨论。
- 公开 API 或数据模型的变更走 [GOVERNANCE.md](GOVERNANCE.md) 中的 `rfc` 流程。

## 参与贡献

欢迎提交 Pull Request。目前，通过审核的 Pull Request 由维护者代为合入，并以 `landed` 标签关闭，你会被记为共同作者（[原因](CONTRIBUTING.md#how-approved-pull-requests-reach-main-for-now)）。[CONTRIBUTING.md](CONTRIBUTING.md) 说明了[最需要帮助的方向](CONTRIBUTING.md#where-help-is-most-wanted)、不接受哪些改动、开发环境配置、测试运行方式及变更审阅流程；issue 和 Pull Request 多久能得到回复，见 [triage.md](docs/community/triage.md)。如果你使用 Claude Code 或 Codex，它会自动读取 [AGENTS.md](AGENTS.md)：直接说明你要实现的功能，它就会按照本仓库的目录结构、命令和规范开始工作。

## 社区

- 提问、想法与作品展示：[Discussions](https://github.com/mirabase/mirabase/discussions)
- 缺陷反馈与功能需求：[Issues](https://github.com/mirabase/mirabase/issues)
- 安全漏洞报告：请见 [SECURITY.md](SECURITY.md)，切勿提交公开 Issue；存储内容可能对智能体造成哪些影响：[docs/security-model.md](docs/security-model.md)
- 与用户及维护者交流：[Discord](https://discord.gg/6ABG3vbdn5)
- mirabase.io 与控制台的设计变量、组件和设计指南：[mirabase/design-system](https://github.com/mirabase/design-system)
- 参与协作：[CONTRIBUTING.md](CONTRIBUTING.md) · [行为准则](CODE_OF_CONDUCT.md) · [治理说明](GOVERNANCE.md)
- 如果 Mirabase 对你有用，欢迎给仓库点个 star，这能帮助更多人发现它

## 许可证

本项目采用 [Apache License 2.0](LICENSE) 许可协议，另请查阅 [NOTICE](NOTICE)。该许可证不涵盖 Mirabase 名称与标识，详情见 [TRADEMARKS.md](TRADEMARKS.md)。
