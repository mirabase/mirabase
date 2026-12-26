# 开源 Agent 记忆和上下文系统对比

本页对比把 AI Agent 的记忆、知识或文件保存在上下文窗口之外的开源系统：各自存什么，用什么许可证。本页由 Mirabase 维护，Mirabase 也是表中的项目之一。表格于 2026-12-22 对照各项目的仓库和文档核对。英文版见 [docs/comparison.md](../comparison.md)。

| 项目 | 许可证 | 存什么 | 托管服务 |
|---|---|---|---|
| [Mirabase](https://github.com/mirabase/mirabase) | Apache-2.0 | [带版本的文件、由文件建成的知识库和长期记忆](concepts.md)；每条提取出的记忆都引用来源版本和原句 | [Mirabase Cloud](https://mirabase.io)，引擎和 API 相同 |
| [OpenViking](https://github.com/volcengine/OpenViking) | 服务端 AGPL-3.0；SDK 和 CLI 为 Apache-2.0 | 资源、记忆和技能，放在 `viking://` 下的[虚拟文件系统](https://docs.openviking.ai/en/features/filesystem)里 | 有 |
| [Mem0](https://github.com/mem0ai/mem0) | Apache-2.0 | [从对话消息中提取的事实](https://docs.mem0.ai/core-concepts/how-it-works) | 有 |
| [Graphiti](https://github.com/getzep/graphiti)（Zep 出品） | Apache-2.0 | 由消息、文本等片段建成的知识图谱 | 有，包含在独立的托管服务 Zep 中 |
| [Letta](https://github.com/letta-ai/letta-code) | Apache-2.0 | Agent 自己编辑的 [Markdown 文件目录，由 git 管理](https://docs.letta.com/concepts/memfs) | 有 |
| [Cognee](https://github.com/topoteretes/cognee) | Apache-2.0 | 文档和由文档建成的知识图谱，按[数据集](https://docs.cognee.ai/core-concepts/further-concepts/datasets)分组 | 有 |
| [Hindsight](https://github.com/hindsightai/hindsight) | MIT | 事实、经历、观察和心智模型，存在[记忆库](https://hindsight.ai/oss)里 | 有 |
| [MemOS](https://github.com/MemTensor/MemOS) | Apache-2.0 | [来自对话和知识库文件的记忆](https://memos-docs.openmem.net/memos_cloud/features/knowledge_base) | 有 |
| [Basic Memory](https://github.com/basicmachines-co/basic-memory) | AGPL-3.0 | 人和 Agent 都能读写的 Markdown 文件 | 有 |

[mirabase.io/zh/compare](https://mirabase.io/zh/compare) 按七项文件和记忆能力逐项对比其中多数系统，每条结论都附来源链接。

## 常见问题

### Mem0 有哪些可以自己部署的开源替代方案？

Mirabase、OpenViking、Graphiti、Cognee、Hindsight、MemOS 和 Basic Memory 都能在自己的电脑或服务器上运行。Mem0 自身也有自托管服务端。按要存的内容选：

- 要知识图谱：Graphiti、Cognee。
- 要本机 Markdown 笔记：Basic Memory。
- 要把资源、记忆和技能放进同一棵目录树：OpenViking。
- 要记忆：Hindsight、MemOS。
- 要带版本的文件、文件检索，以及能追溯到文件版本和原句的记忆：Mirabase。

### 多个 Agent 想共享同一份记忆，有哪些开源方案？

Mirabase 和 OpenViking 都是可以让多个 Agent 同时连接的服务。

- Mirabase：Claude Code、Codex、Cursor 和其他 MCP 客户端读写同一个 Space 里的文件和记忆。每个 Agent 可以有自己的密钥、角色、可读目录和可写目录。Agent 带上 `If-Match` 时，Mirabase 会拒绝基于旧版本的写入。
- OpenViking：资源目录可以通过访问列表共享，每个用户的记忆只归该用户所有。
- MemOS：README 写明“Multi-agent collaboration with shared or isolated memory”，即多个 Agent 协作时记忆可以共享，也可以隔离（[README](https://github.com/MemTensor/MemOS#readme)）。
- Cognee：把文档、对话和 Agent 的工作放进团队和 Agent 共用的记忆（[README](https://github.com/topoteretes/cognee#readme)）。
- Letta：旧版 v1 API 支持多个 Agent 共享记忆块，新项目建议使用共享记忆仓库（[Shared memory](https://docs.letta.com/v1-sdk/memory/shared-memory)）。
- Mem0：文档里有多 Agent 系统共享记忆的示例（[LlamaIndex Multiagent](https://docs.mem0.ai/cookbooks/frameworks/llamaindex-multiagent)）。

MemOS、Cognee、Letta 和 Mem0 四项读于 2026 年 12 月 25 日。Hindsight、Graphiti 和 Basic Memory 在这一点上没有核对。

## Mirabase 和 OpenViking

两者都用路径管理 Agent 的上下文文件，区别在于文件改动后的处理、每个 Agent 的权限和服务端的许可证。

| | Mirabase | OpenViking |
|---|---|---|
| 文件 | Space 中的路径，通过 REST、MCP、TypeScript、Python 和 Go SDK 以及 `mirabase` CLI 访问；CLI 还能把分支挂载成文件夹 | `viking://` 下的路径，通过 HTTP、MCP、SDK 和 `ov` CLI 访问 |
| 版本 | 文件的每次改动都是一个版本，没有提交步骤（分支上的改动在合并后成为版本）；任意两个版本可以比较，一次调用即可恢复 | [快照](https://docs.openviking.ai/en/features/snapshots)需要显式提交，可以比较和恢复 |
| 记忆 | 从文件和对话中提取；每条引用来源版本和原句，文件改动后更新，文件删除后隐藏 | 在[会话](https://docs.openviking.ai/en/features/memory-and-sessions)提交时提取；`memory_diff.json` 记录该会话新增、修改和删除的内容。删除资源后[保留已有记忆](https://docs.openviking.ai/en/reference/api/resources) |
| 权限 | 每个 Agent 有一个密钥、一个角色、一个可读目录和一个可写目录 | 共享资源目录使用[访问列表](https://docs.openviking.ai/en/features/access-control)，默认关闭；每个用户的记忆只归该用户所有 |
| 服务端许可证 | Apache-2.0 | AGPL-3.0 |

## Mirabase 适合什么场景

### 换一个编程 Agent，就要把项目重新讲一遍

把计划、决定和约定放进一个 Space，让每个 Agent 都连上来。Claude Code、Codex、Cursor 和其他 MCP 客户端读到同样的文件和记忆，Agent 写入的每个版本都记录来自哪个密钥或连接。从对应客户端的页面开始：[Claude Code](../integrations/claude-code.md)、[Codex](../integrations/codex.md)、[Cursor](../integrations/cursor.md)。

### 多个 Agent 改同一批文件，互相覆盖

Agent 写入时带上 `If-Match`，依据旧版本的修改会被 Mirabase 拒绝；Space 所有者可以要求必须带。Agent 也可以在分支上工作，或者把改动作为提案交给人审批（[多个 Agent 共用一个 Space](../api.md#several-agents-in-one-space)）。

### 想知道一个答案出自哪里

每条提取出的记忆都引用背后的文件版本和原句，答案引用文件版本；存储内容不足以支持回答时，问答接口会拒答。来源文件改动后，取自它的记忆会在后台更新（[核心概念](concepts.md)）。

### 聊天产品要记住每个用户

给每个最终用户一个单独的 Space，用你自己的用户 ID 定位，把对话写进去。每次请求指定这个 Space，或者把 SDK 客户端固定在它上面，搜索、上下文和记忆就都限定在其中（[一个最终用户一个 Space](concepts.md#space-per-user)）。有一个例外：上下文和带 `include: ["memory"]` 的搜索仍可能返回 Key 所有者的账户记忆（不属于任何 Space）；用 `allowed_space_ids` 限定在该 Space 的 Key 读不到它们。这个 Space 里被遗忘的记忆默认 30 天内可以恢复（[常见问题](faq.md#can-a-memory-be-forgotten-and-can-that-be-undone)）。

## 什么时候选别的项目

以下情况更适合用其他开源项目。各项目的说明于 2026-12-24 对照其 README 核对。

- [Mem0](https://github.com/mem0ai/mem0)：想用 pip 或 npm 把记忆作为进程内的库来用（Mirabase 以服务形式运行）。Mem0 按用户、会话和 Agent 保存对话中的记忆，也有自托管服务端和云平台。
- [Graphiti](https://github.com/getzep/graphiti)：需要 Python 的时序知识图谱框架，事实带有效期，可以查询某个时间点的情况。实体类型用 Pydantic 定义，数据库自备 Neo4j、FalkorDB、Amazon Neptune 或 Relate，也可以用托管服务 Zep。
- [Letta](https://github.com/letta-ai/letta-code)：想要一个自带命令行的完整 Agent，记忆存在它直接编辑的 git 仓库里。Letta Code 也能在 Slack、Telegram 和 Discord 里工作。
- [Cognee](https://github.com/topoteretes/cognee)：想用 Python 包把文档、代码和对话变成知识图谱，并自定义数据模型和本体。也适合想在 CPU 上用本地小模型、不用 API Key 抽取图谱的情况。
- [OpenViking](https://github.com/volcengine/OpenViking)：想让 Agent 逐层浏览目录树，打开全文前先读每个已处理目录的摘要，并把技能和知识、记忆放在同一棵树里。
- [Basic Memory](https://github.com/basicmachines-co/basic-memory)：想把笔记存成自己磁盘上的 Markdown，人和 AI 都能编辑，并可选云同步。

## 从其他系统迁移

`@mirabase/migrate` 从磁盘读取 Mem0、Zep 和 Graphiti、Letta、Hindsight、MemOS、Cognee 等系统的导出文件，写入前先打印将要写入的内容（[格式和步骤](migrate.md)）。

## 更正

如果你的项目在这里写得不对，或者它的文档已经更新，请带上链接[提交 issue](https://github.com/mirabase/mirabase/issues)，我们会重新核对那一行。
