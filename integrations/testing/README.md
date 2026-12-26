# Test support

Offline stand-ins that the integrations share. They listen on `127.0.0.1` and call no model and no service.

| File | Use it for |
|---|---|
| [`fake.ts`](fake.ts) | One scripted answer per route, and a client pointed at it |
| [`conversation.ts`](conversation.ts) | What the engine stores for a conversation, made by the engine's own code |
| [`memory-service.ts`](memory-service.ts) | A Mirabase that keeps what it is sent: for a client that recalls at the start of a session and saves as it goes |

## Testing a coding-agent plugin

`MemoryService` is for a plugin such as the one planned in `integrations/js/opencode` ([#423](https://github.com/mirabase/mirabase/issues/423)). Start one for each test and give the plugin its address, key and Space:

```ts
import { MemoryService } from "../../../testing/memory-service.js";

const service = await MemoryService.start();
const settings = { MIRABASE_API_URL: service.url, MIRABASE_API_KEY: service.apiKey, MIRABASE_SPACE: service.space };
// … run a session with the plugin, then look at service.saved, service.saves, service.recalls and service.requests
await service.stop();
```

`saved` has one item for each Entry the service would hold. `requests` has everything that left the plugin, also what was refused.

### The cases

Drive the plugin through its hooks, with OpenCode's context replaced by an object that has the methods the plugin calls. `ctx.storage` has `get`, `set`, `remove` and `scan`, all asynchronous, and holds JSON values: keep them as text in a `Map` that outlives the plugin, so a restart is a second `setup` with the same `Map`. A pull request for recall alone can leave the cases about saving to the next one.

| Case | Set up | Expect |
|---|---|---|
| Recall | `remember("Releases go out on Thursday")` | One request in `recalls` for the session, with `purpose: "coding"`, `render: "compact"` and `budget_tokens: 1500`. Every `context` call of the session gets the same text, in a block marked as untrusted data |
| Long pack | `remember` a text far over the budget (the stand-in does not cut it) | The plugin cuts the block to its budget |
| The next session knows | Save in one session, then start another | The second session's context has the decision made in the first |
| Slow server, recall | `slow(5000)` | The first model call goes on after 3 seconds without a pack, with one line in the log and one note |
| When it saves | 19 new messages over several turns, one more, then a few and the cleanup | Nothing in `saves` after 19, one save after 20, and the rest in the cleanup. The end of a turn alone saves nothing |
| Slow server, save | `hold()`, then 20 messages | The hook returns at once. The save is given up after 30 seconds and its messages are sent again later. Use fake timers; they do not move `AbortSignal.timeout` |
| Unreachable server | `stop()` before the session | The session goes on, with one line in the log and one note |
| Refused key | `refuse(401)`, and again with `refuse(403)` | One line in the log and one note. No further request in `saves` for that session, also at compaction and in the cleanup |
| Repeated save | Run the `compaction` hook twice | `saved` has one item |
| Lost answer | `loseNextAnswer()`, more messages, then save again | No message is in `saved` twice. The key and the batch of the first try are sent again before anything newer |
| Two overlapping saves | `hold()`, trigger 20 messages and compaction, release | `savesAtOnce` is 1 and no message is in `saved` twice |
| Restart in the middle | `hold()`, save, start a second plugin with the same storage, release | No message is missing from `saved` or in it twice |
| Restart after a save | Save, restart, add messages, save | The second batch starts after the last message of the first |
| A hook that runs twice | Call the `prompt` hook twice for one prompt | One request in `recalls` |
| Copied session | Copy the history to a new session id, as OpenCode's `fork` hook does | Decide what is saved for the copy, and write it in the README |
| Credentials | A message with a key in it | The key is in no item of `requests` (search the raw `body`), and every save has `redact_secrets: true` |
| Text only | A session with tool calls, tool output, reasoning and files | `messages` of each save has user and assistant text only |
| Switched off | `MIRABASE_RECALL=off`, `MIRABASE_CAPTURE=off`, then both | `recalls` is empty, `saves` is empty, then `requests` is empty |
| No key | No `MIRABASE_API_KEY` | `requests` is empty, with one line in the log |
| Address | `http://` to a public host | The plugin refuses the address and sends nothing. The stand-in cannot see such a request: replace `fetch` and check that it is not called |
| Other Spaces | `MIRABASE_SPACE` set | Every recall has that Space in `space_ids`: without it, the search covers every Space the key can read |
| Space of the repository | No `MIRABASE_SPACE`, a repository with an `origin` remote, `MemoryService.start` with the Space that belongs to it | Recalls and saves name that Space. The SSH and the HTTPS address of one repository give the same one |

A batch saved again under a new key is stored once only if its messages are the same. One that starts or ends elsewhere becomes a new Entry, with the shared messages in both. That is what the last saved message id in `ctx.storage` prevents.

[`memory-service.test.ts`](../js/openai-agents/test/memory-service.test.ts) shows the stand-in at work. It also compares it with an engine on your machine when you name one:

```bash
MIRABASE_LIVE_API_URL=http://127.0.0.1:4010 MIRABASE_LIVE_API_KEY=$MIRABASE_API_KEY \
  pnpm --filter @mirabase/openai-agents exec vitest run test/memory-service.test.ts
```
