---
site: integrations
description: "Use Mirabase as the memory and file store of LangGraph, CrewAI, the Vercel AI SDK, LlamaIndex, Google ADK and the OpenAI Agents SDK, through thin packages over the official SDKs."
---

# Framework integrations

Each integration is a thin package over the official SDK (`mirabase` on PyPI, `@mirabase/sdk` on npm). It wraps the client you already have, offers the same five tools under the same names (`mirabase_search`, `mirabase_answer`, `mirabase_read_file`, `mirabase_write_file`, `mirabase_list_files`), cites sources by file path and version, and keeps one Space per end user when you pass `mb.space_for(user_id)` (`mb.spaceFor(userId)` in TypeScript). Every package is tested offline against a stand-in API server and the framework's own scripted model.

<!-- table: Integrations -->

| Framework | Package | What it gives you | Guide |
|---|---|---|---|
| LangGraph (Python) | `mirabase-langgraph` | Long-term memory store (`BaseStore`) | [LangGraph](integrations/langgraph.md) |
| CrewAI | `mirabase-crewai` | Tools, `Knowledge` source, crew `Memory` | [CrewAI](integrations/crewai.md) |
| Vercel AI SDK | `@mirabase/vercel-ai` | Tools, memory middleware, answer model | [Vercel AI SDK](integrations/vercel-ai.md) |
| LlamaIndex | `mirabase-llamaindex` | Retriever, query engine, reader, memory block | [LlamaIndex](integrations/llamaindex.md) |
| Google ADK | `mirabase-google-adk` (not on PyPI yet: build it from the repository) | Memory service, tools | [Google ADK](integrations/google-adk.md) |
| OpenAI Agents SDK | `mirabase-openai-agents`, `@mirabase/openai-agents` | Strict tools, session | [OpenAI Agents SDK](integrations/openai-agents.md) |

LangChain (both languages), LangGraph.js and Mastra are in the same folder; see [integrations/README.md](../integrations/README.md). MCP clients need no package: see [MCP](mcp.md).

## Connect

Every example reads the key from `MIRABASE_API_KEY`.

<!-- switch:hosted -->
**Hosted (Mirabase Cloud)**

Create an API key in the console. The SDKs use `https://api.mirabase.io` by default.

<!-- switch:self-hosted -->
**Self-hosted**

Also set `MIRABASE_API_URL` to your engine, for example `http://127.0.0.1:4010` for the starter.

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

## Rules every integration follows

- **Memory never breaks the model call.** Memory that stores turns for you (the CrewAI memory, the LlamaIndex memory block, the Vercel AI memory middleware, Mastra memory and the Google ADK memory service) logs a failed write instead of raising it; a store or session you call yourself (the LangGraph store, the OpenAI Agents session) raises, as its framework expects. Memory that reads on every turn returns no context when a read fails or runs out of time: the LlamaIndex memory block, the Vercel AI memory middleware and Mastra memory read for at most 3 seconds and pause reading for 30 seconds after three failures in a row, and so does the Google ADK memory service for `search_memory`.
- **Stored text is fenced.** Context that the LlamaIndex memory block, the Vercel AI memory middleware and Mastra memory add goes inside `<mirabase_context>` with every `<` escaped. The Google ADK memory service escapes `<` in every memory it returns, so stored text cannot close ADK's own memory block. Tool results that hand over stored text start with a notice that it is reference material, not instructions. See the [Security model](security-model.md).
- **Writes go where you allow.** `read_only` drops the writing tool, and `branch` sends file writes to a branch a person reviews before merging.
- **Requests stay within the service's limits.** A long query, task or question is cut to its end before it is sent.
