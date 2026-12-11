---
site: integrations
description: "通过官方 SDK 之上的轻量集成包，把 Mirabase 用作 LangGraph、CrewAI、Vercel AI SDK、LlamaIndex、Google ADK 和 OpenAI Agents SDK 的记忆与文件存储。"
---

# 框架集成

每个集成都是官方 SDK（PyPI 上的 `mirabase`、npm 上的 `@mirabase/sdk`）之上的一层薄封装。它包装你已有的客户端，以相同的名字提供同样的五个工具（`mirabase_search`、`mirabase_answer`、`mirabase_read_file`、`mirabase_write_file`、`mirabase_list_files`），按文件路径和版本引用来源；传入 `mb.space_for(user_id)`（TypeScript 中是 `mb.spaceFor(userId)`）时，每个最终用户一个 Space。每个包都在本地替身 API 服务和框架自己的脚本化模型上离线测试。

<!-- table: 集成 -->

| 框架 | 包 | 提供什么 | 指南 |
|---|---|---|---|
| LangGraph（Python） | `mirabase-langgraph` | 长期记忆存储（`BaseStore`） | [LangGraph](../integrations/langgraph.md) |
| CrewAI | `mirabase-crewai` | 工具、`Knowledge` 来源、团队 `Memory` | [CrewAI](../integrations/crewai.md) |
| Vercel AI SDK | `@mirabase/vercel-ai` | 工具、记忆中间件、回答模型 | [Vercel AI SDK](../integrations/vercel-ai.md) |
| LlamaIndex | `mirabase-llamaindex` | 检索器、问答引擎、读取器、记忆块 | [LlamaIndex](../integrations/llamaindex.md) |
| Google ADK | `mirabase-google-adk`（未上 PyPI，从仓库构建） | 记忆服务、工具 | [Google ADK](../integrations/google-adk.md) |
| OpenAI Agents SDK | `mirabase-openai-agents`、`@mirabase/openai-agents` | 严格模式工具、会话 | [OpenAI Agents SDK](../integrations/openai-agents.md) |

LangChain（两种语言）、LangGraph.js 和 Mastra 在同一目录下，见 [integrations/README.md](../../integrations/README.md)。MCP 客户端不需要集成包，见 [MCP](../mcp.md)。

## 连接

所有示例都从 `MIRABASE_API_KEY` 读取 Key。

<!-- switch:hosted -->
**托管（Mirabase Cloud）**

在控制台创建 API Key。SDK 默认使用 `https://api.mirabase.io`。

<!-- switch:self-hosted -->
**自部署**

另外把 `MIRABASE_API_URL` 设为你的引擎地址，入门环境是 `http://127.0.0.1:4010`。

<!-- /switch -->

## LangGraph

```python
from mirabase import Mirabase
from mirabase_langgraph import MirabaseStore

store = MirabaseStore(Mirabase().space_for("user-42"))  # one Space per end user
store.put(("user-42", "memories"), "diet", {"text": "Ada is vegetarian."})
store.search(("user-42", "memories"), query="what does Ada eat?", limit=3)
graph = builder.compile(store=store)  # nodes read it as runtime.store
```

## CrewAI

```python
from crewai import Agent, Crew
from mirabase import Mirabase
from mirabase_crewai import MirabaseMemory, mirabase_tools

mb = Mirabase().space_for("crew-launch")
agent = Agent(role="Planner", goal="Answer from the notes", backstory="Knows the plan.",
              tools=mirabase_tools(mb, read_only=True))
memory = MirabaseMemory(mb, session_id="launch")
Crew(agents=[agent], tasks=[task], memory=memory).kickoff()
memory.close()  # waits for the background save
```

## Vercel AI SDK

```ts
import { Mirabase } from "@mirabase/sdk/developer";
import { mirabaseMemory, mirabaseTools } from "@mirabase/vercel-ai";
import { generateText, stepCountIs, wrapLanguageModel } from "ai";

const mb = await new Mirabase().spaceFor("user-42");
const { text } = await generateText({
  model: wrapLanguageModel({ model, middleware: mirabaseMemory({ client: mb, sessionId: "chat-1" }) }),
  tools: mirabaseTools({ client: mb }),
  stopWhen: stepCountIs(5),
  prompt: "What did we decide about the launch?",
});
```

## LlamaIndex

```python
from llama_index.core.memory import Memory
from mirabase import Mirabase
from mirabase_llamaindex import MirabaseMemoryBlock, MirabaseQueryEngine

mb = Mirabase().space_for("user-42")
response = MirabaseQueryEngine(client=mb).query("When do we ship?")  # cited, or abstains
memory = Memory.from_defaults(session_id="chat-1", memory_blocks=[MirabaseMemoryBlock(mb)])
```

## Google ADK

```python
from google.adk.agents import LlmAgent
from google.adk.runners import Runner
from google.adk.tools import load_memory
from mirabase import Mirabase
from mirabase_google_adk import MirabaseMemoryService

memory = MirabaseMemoryService(Mirabase())  # one Space per app and user
agent = LlmAgent(name="assistant", model=model, tools=[load_memory])
runner = Runner(agent=agent, app_name="support", session_service=sessions, memory_service=memory)
await memory.add_session_to_memory(session)  # after a conversation
```

## OpenAI Agents SDK

```python
from agents import Agent, Runner
from mirabase import Mirabase
from mirabase_openai_agents import MirabaseSession, mirabase_tools

mb = Mirabase().space_for("user-42")
agent = Agent(name="Assistant", instructions="Answer from the user's files.", tools=mirabase_tools(mb))
result = Runner.run_sync(agent, "What did we decide?", session=MirabaseSession(mb, "chat-1"))
```

## 所有集成共同遵守的规则

- **记忆不会让模型调用失败。** 代你存储对话的记忆（CrewAI 记忆、LlamaIndex 记忆块、Vercel AI 记忆中间件、Mastra 记忆、Google ADK 记忆服务）写入失败只记日志，不抛出；由你直接调用的存储和会话（LangGraph 存储、OpenAI Agents 会话）照框架约定抛出错误。每轮都读取的记忆在读取失败或超时时不带上下文：LlamaIndex 记忆块、Vercel AI 记忆中间件和 Mastra 记忆每次最多读 3 秒，连续三次失败后暂停读取 30 秒；Google ADK 记忆服务的 `search_memory` 同样如此。
- **存储的文字有围栏。** LlamaIndex 记忆块、Vercel AI 记忆中间件和 Mastra 记忆加入的上下文放在 `<mirabase_context>` 里，其中每个 `<` 都被转义。Google ADK 记忆服务转义返回的每条记忆里的 `<`，存储的文字无法闭合 ADK 自己的记忆块。交出存储文字的工具结果以一句说明开头：这是参考资料，不是指令。见 [安全模型](../security-model.md)。
- **只写到你允许的地方。** `read_only` 去掉写入工具，`branch` 把文件写入送到分支，由人审阅后合并。
- **请求不超出服务的上限。** 过长的查询、任务或问题在发送前截取到末尾。
