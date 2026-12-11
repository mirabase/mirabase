# Google ADK

`mirabase-google-adk` is a memory service (`BaseMemoryService`) and the five Mirabase tools for Google's Agent Development Kit. ADK keeps sessions; Mirabase keeps what lasts across them. The service stores the text of a session as a conversation, Mirabase distills the memories, and `search_memory` returns them to `load_memory` and `PreloadMemoryTool`.

## Install

Not on PyPI yet: it is held back from releases until it is approved. Build it from this repository, see [integrations/README.md](../../integrations/README.md#develop).

Set `MIRABASE_API_KEY`; for your own engine also set `MIRABASE_API_URL` (the starter is `http://127.0.0.1:4010`).

## Example

```python
from google.adk.agents import LlmAgent
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.adk.tools import load_memory
from google.genai import types
from mirabase import Mirabase
from mirabase_google_adk import MirabaseMemoryService, mirabase_tools

mb = Mirabase()
memory = MirabaseMemoryService(mb)  # one Space per app and user
sessions = InMemorySessionService()
tools = [load_memory, *mirabase_tools(memory, read_only=True)]  # each call uses the caller's Space
agent = LlmAgent(name="assistant", model="gemini-flash-latest", tools=tools)
runner = Runner(agent=agent, app_name="support", session_service=sessions, memory_service=memory)

session = await sessions.create_session(app_name="support", user_id="u1")
async for event in runner.run_async(user_id="u1", session_id=session.id, new_message=types.UserContent("Hi")):
    print(event.content)
session = await sessions.get_session(app_name="support", user_id="u1", session_id=session.id)
await memory.add_session_to_memory(session)  # Mirabase distills the memories
```

## What you get

| Name | What it does |
|---|---|
| `add_session_to_memory`, `add_events_to_memory` | Store the text of the events, one conversation batch per turn. Tool calls, tool results, thoughts and partial events are left out. |
| `search_memory` | The user's memories by meaning, as `MemoryEntry` items: `id` is the Mirabase memory id, `custom_metadata` cites `entry_id` and `path`. |
| `add_memory` | Writes confirmed memories (`kind`, default `preference`). |
| `delete_memory` | Forgets one of that user's memories by id; another user's id raises `ValueError`. `mb.memories.restore` brings it back. |
| `mirabase_tools(memory, ...)` | The five tools as ADK tools with strict schemas. Each call reads and writes the Space of the user who made it. |

## Notes

- **One Space per app and user**, external id `adk:<app_name>:<user_id>` (a digest when the names hold other characters or are too long). Writes create it, which needs `knowledge:manage`; searches, deletes and reading tools only look it up. Pass `space_for=lambda app, user: mb.space_for(user)` to share a Space with other integrations.
- **Use the service for tools.** `mirabase_tools(client)` uses one client for every user of the `Runner`; give it a client only for material all users may share.
- **A session is stored once.** Each turn's batch has an idempotency key made from the turn, so adding a session again, from this process or another within 24 hours, stores nothing twice.
- **Memory never breaks the agent**: a search that fails or takes over 3 seconds returns no memories, three failures in a row pause searching for 30 seconds, and a failed write is logged.
- **Stored text cannot close ADK's memory block**: a `<` in a returned memory is written as `&lt;`.

Tool results that hand over stored text start with a notice that it is reference material, not instructions. Give the agent a key limited to what it needs; see the [Security model](../security-model.md).

The package README has every option: [integrations/python/google-adk](../../integrations/python/google-adk/README.md).
