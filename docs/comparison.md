# Open-source memory and context systems for AI agents, compared

This page compares open-source systems that keep an AI agent's memory, knowledge or files outside the context window: what each one stores, and under which license. Mirabase maintains the page and is one of the projects in the table. [中文版](zh-CN/comparison.md). The table was checked against each project's repository and documentation on 2026-12-22.

| Project | License | What it stores | Hosted option |
|---|---|---|---|
| [Mirabase](https://github.com/mirabase/mirabase) | Apache-2.0 | [Versioned files, the knowledge base built from them, and long-term memories](concepts.md); each extracted memory cites the version and sentence it came from | [Mirabase Cloud](https://mirabase.io), the same engine and API |
| [OpenViking](https://github.com/volcengine/OpenViking) | AGPL-3.0 for the server; Apache-2.0 for the SDKs and CLI | Resources, memories and skills in a [virtual filesystem](https://docs.openviking.ai/en/features/filesystem) under `viking://` | Yes |
| [Mem0](https://github.com/mem0ai/mem0) | Apache-2.0 | [Facts extracted from conversation messages](https://docs.mem0.ai/core-concepts/how-it-works) | Yes |
| [Graphiti](https://github.com/getzep/graphiti), from Zep | Apache-2.0 | A knowledge graph built from episodes such as messages and text | Yes, as part of Zep, a separate managed service |
| [Letta](https://github.com/letta-ai/letta-code) | Apache-2.0 | A [git-backed directory of Markdown files](https://docs.letta.com/concepts/memfs) that the agent edits | Yes |
| [Cognee](https://github.com/topoteretes/cognee) | Apache-2.0 | Documents and the knowledge graph built from them, grouped in [datasets](https://docs.cognee.ai/core-concepts/further-concepts/datasets) | Yes |
| [Hindsight](https://github.com/hindsightai/hindsight) | MIT | Facts, experiences, observations and mental models, kept in [memory banks](https://hindsight.ai/oss) | Yes |
| [MemOS](https://github.com/MemTensor/MemOS) | Apache-2.0 | [Memories from conversations and from knowledge base files](https://memos-docs.openmem.net/memos_cloud/features/knowledge_base) | Yes |
| [Basic Memory](https://github.com/basicmachines-co/basic-memory) | AGPL-3.0 | Markdown files that people and agents both read and write | Yes |

For most of these systems, [mirabase.io/compare](https://mirabase.io/compare) goes further: it checks seven file and memory capabilities against each vendor's public documentation, and every vendor verdict links to its source. Mirabase is the only one marked "Yes" on all seven.

## Mirabase and OpenViking

Both keep an agent's context as files at paths. They differ in what happens when a file changes, in how each agent's access is limited, and in the license of the server.

| | Mirabase | OpenViking |
|---|---|---|
| Files | Paths in a Space, over REST, MCP, the TypeScript, Python and Go SDKs and the `mirabase` CLI, which can also mount a branch as a folder | Paths under `viking://`, over HTTP, MCP, SDKs and the `ov` CLI |
| Versions | Every change to a file is a version, with no commit step (work on a branch becomes versions when it is merged); compare any two and revert in one call | A [snapshot](https://docs.openviking.ai/en/features/snapshots) is committed explicitly; it can be compared and restored |
| Memories | Extracted from files and conversations; each cites the source version and sentence, is updated when the file changes and hidden when the file is deleted | Extracted when a [session](https://docs.openviking.ai/en/features/memory-and-sessions) is committed; `memory_diff.json` records what that session added, changed or deleted. Deleting a resource [keeps the existing memories](https://docs.openviking.ai/en/reference/api/resources) |
| Permissions | A key, a role, and a read and a write folder for each agent | [Access lists](https://docs.openviking.ai/en/features/access-control) on shared resource directories, off by default; each user's memories are private to that user |
| Server license | Apache-2.0 | AGPL-3.0 |

## Where Mirabase fits

Four common needs, and what Mirabase does about each.

### I switch between coding agents and explain the project every time

Put the plan, the decisions and the conventions in one Space and connect each agent to it. Claude Code, Codex, Cursor and other MCP clients read the same files and memories, and each version an agent writes records the key or connection it came through. Start with the page for your client: [Claude Code](integrations/claude-code.md), [Codex](integrations/codex.md), [Cursor](integrations/cursor.md).

### Several agents edit the same files and overwrite each other

Mirabase refuses an edit that is based on an outdated version when the agent sends `If-Match`, and a Space owner can require it. An agent can also work on a branch, or hand its change in as a proposal that a person approves ([Several agents in one Space](api.md#several-agents-in-one-space)).

### I need to know where an answer came from

Each extracted memory cites the file version and the sentence behind it, an answer cites file versions, and the answer endpoint abstains when nothing stored supports a reply. When a source file changes, the memories taken from it are updated in the background ([Concepts](concepts.md)).

### My chat product should remember each user

Give every end user a Space of their own, addressed by your own user id, and send the conversations to it. Name that Space in each request, or pin an SDK client to it, and search, context and memories stay inside it ([One Space per end user](concepts.md#one-space-per-end-user)). One exception: context and searches with `include: ["memory"]` can still return account memories, which belong to the API key owner and to no Space. A key limited to that Space with `allowed_space_ids` never receives them. A forgotten memory in that Space can be restored for 30 days by default ([FAQ](faq.md#can-a-memory-be-forgotten-and-can-that-be-undone)).

## Common questions

### Which open-source projects can I self-host instead of Mem0?

Mirabase, OpenViking, Graphiti, Cognee, Hindsight, MemOS and Basic Memory can all run on your own machine or server. Mem0 itself also has a self-hosted server. Choose by what you want to store: Graphiti and Cognee build a knowledge graph; Basic Memory keeps Markdown files on your disk; OpenViking keeps resources, memories and skills in one directory tree; Hindsight and MemOS store memories; Mirabase keeps versioned files, search over them, and memories that cite the file version and sentence they came from.

### Which open-source projects let several agents share one memory?

Mirabase and OpenViking are both servers that several agents can connect to. In Mirabase, Claude Code, Codex, Cursor and other MCP clients read and write the same files and memories in one Space. Each agent can have its own key, role, read folder and write folder. When an agent sends `If-Match`, Mirabase rejects writes based on an outdated version. In OpenViking, resource directories can be shared with access lists, and each user's memories are private to that user.

Other projects in the table document this too (read on 25 December 2026). MemOS lists "Multi-agent collaboration with shared or isolated memory" ([README](https://github.com/MemTensor/MemOS#readme)). Cognee brings documentation, conversations and agent work into shared memory for a team and its agents ([README](https://github.com/topoteretes/cognee#readme)). Letta lets agents share memory blocks on its legacy v1 API and recommends shared memory repositories for new work ([Shared memory](https://docs.letta.com/v1-sdk/memory/shared-memory)). Mem0 has a guide to shared memory in multi-agent systems ([LlamaIndex Multiagent](https://docs.mem0.ai/cookbooks/frameworks/llamaindex-multiagent)). Hindsight, Graphiti and Basic Memory were not checked on this point.

## When to choose another project

Below are situations where another open-source project is a better fit than Mirabase. The descriptions were checked against each project's README on 2026-12-24.

- Choose [Mem0](https://github.com/mem0ai/mem0) when you want to run memory as an in-process library with pip or npm, since Mirabase runs as a server. Mem0 stores memories from conversation turns at the user, session and agent level, and also offers a self-hosted server and cloud platform.
- Choose [Graphiti](https://github.com/getzep/graphiti) when you need a Python framework for temporal knowledge graphs where facts have validity windows and you query what was true at a point in time. You define entity types with Pydantic models and bring Neo4j, FalkorDB, Amazon Neptune or Relate, or use Zep as the managed service.
- Choose [Letta](https://github.com/letta-ai/letta-code) when you want a complete agent with its own command line and memory stored in a git repository that the agent edits directly. Letta Code can also work from Slack, Telegram and Discord.
- Choose [Cognee](https://github.com/topoteretes/cognee) when you want a Python package that turns documents, code and conversations into a knowledge graph with custom data models and ontologies. It also fits when you want to extract that graph on a CPU with small local models and no API key.
- Choose [OpenViking](https://github.com/volcengine/OpenViking) when you want agents to browse a directory tree and read a generated summary of each processed directory before they open full files, with skills kept in the same tree as knowledge and memories.
- Choose [Basic Memory](https://github.com/basicmachines-co/basic-memory) when you want notes kept as plain Markdown files on your own disk that both you and your AI edit, with optional cloud sync.

## Moving from one of them

`@mirabase/migrate` reads the export files of Mem0, Zep and Graphiti, Letta, Hindsight, MemOS, Cognee and others from your disk, and prints what it would write before it writes anything ([formats and steps](../integrations/migrate/README.md)). `mirabase-migrate agents` reads what the coding agents on your computer remember in the same way.

## Corrections

If your project is described wrongly here, or its documentation has changed, [open an issue](https://github.com/mirabase/mirabase/issues) with the link, and we will check the row again.
