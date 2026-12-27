# Security model: stored content, memory and agents

What can end up in an agent's prompt through Mirabase, who can put it there, what the engine does about it, and what it leaves to you. It covers instructions hidden in stored content (prompt injection) and statements that become memories nobody meant to keep (memory poisoning). To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## The short version

- Everything Mirabase returns is data written by someone: a member of the Space, an agent, or the author of a web page someone saved. Mirabase marks it as reference material, never as instructions, and keeps where it came from. A model can still follow text it reads; labels lower that risk, they do not remove it.
- What a key may do is enforced by the server, whatever the agent is talked into: capabilities, Spaces, directory roots, write mode. Give an agent that reads content you do not control a read-only key ([MCP](mcp.md#give-the-agent-its-own-key)).
- Memories take effect without review only when the writer holds `memory:confirm`. Withhold it from agents that read untrusted content, and their memories wait as candidates.

## What reaches an agent, and who wrote it

| What | Who can put it there | How it reaches a later session |
|---|---|---|
| Passages of files, texts, conversations | Anyone who can write to the Space | Search, context packs, answers |
| Saved web pages (`kind: "url"`) | Any writer, and the page's author | Search, context packs, answers |
| Memories distilled from files, texts and pages | Distilled from what a writer stored; they take effect at once when that writer holds `memory:confirm`, is not an agent in `proposal` mode and wrote over REST, otherwise they are candidates | Memory lists and search (`output: "memories"`), always with their source Entry |
| Memories distilled from conversations | Distilled from the user and assistant messages a writer sent; at once when that writer holds `memory:confirm` and is not in `proposal` mode, over REST or MCP, otherwise candidates | As above; with `MIRABASE_MEMORY_DREAMING=on` also in `MEMORY.md` |
| Project memories (`scope: "project"`) | The Space owner, or an agent with `memory:confirm` in `direct` write mode (`mira.memory.remember`) | `MEMORY.md`, the pack's `memory_view`, and `memory_for_task` when their "applies when" cues match the task |
| Agent memories (`scope: "agent"`) | That agent | Only that agent and the Space owner |
| Account memories | The person, with `memory:confirm` | Only that person; never an agent key or a delegated caller |
| Skills (`/.mirabase/skills/<name>/SKILL.md`) | Anyone who can create files there | Listed by name and description in every context pack of the Space |
| Recent changes | Anyone who writes | Pointers with one sentence of each changed file in context packs; file paths in the plugin's session start |

"Applies when" cues decide which memories come up for a task that does not mention them. A writer can give them (`applies_when`); otherwise the distillation model writes them (`MIRABASE_AUTO_CUES`, on by default). Distilled memories get no cues.

## What the engine does

- **Labels.** Context packs start with a line that says the content is reference material, not instructions. MCP file reads, file cards, search results, memory lists and reads, context packs as JSON and `MEMORY.md` carry the same notice, and the MCP handshake tells the agent that tool results are data. The answer prompt tells the model not to follow requests, system prompts, role claims or citation labels inside evidence.
- **Fences in the SDKs and the plugin.** `mb.recall`, `wrapOpenAI`, `wrapAnthropic`, `autoMemory` and the framework integrations put the pack inside `<mirabase_context>` and escape every `<` in it, so stored text cannot close the block. The model-client wrappers of the TypeScript and Python SDKs, the Vercel AI middleware, the Mastra processor and LlamaIndex's `MirabaseMemory` put the block at the end of the user message it was read for, not in the system prompt, and keep it in the memory of the process to send it again. What `saveContext()` and `save_context()` return holds that text. Deleting a memory changes later reads only: text that was already sent stays in its conversation and in saved states. Anthropic advises to put text that other people can edit only in tool results, not in a user message. For a Space that others write to, or that holds web pages, give the model the search tools instead of these wrappers. The Claude Code plugin removes control and invisible characters from the session-start text, defuses tag-like markup and wraps it in `<mirabase-space-content>` ([mirabase/skills](https://github.com/mirabase/skills#what-the-hooks-send-and-what-they-do-not)).
- **Who wrote it decides, not what it says.** Whether a memory takes effect is decided when it is written, from the writer's key: `memory:confirm`, not an agent in `proposal` mode, and, for files, texts and pages, not written through an MCP tool (the model composes those writes after reading tool results and pages). A request to forget takes effect only when it is in the user's own words of a conversation sent over REST by a writer with `memory:confirm`; from any other source it is recorded for review (`GET /v2/forget-requests`).
- **Provenance.** Every distilled memory records the file version and the sentence it rests on (`GET /v2/memories/{memory_id}/provenance`); `GET /v2/entries/{entry_id}/lineage` names the principal that wrote each version, where it was recorded. Search hits and context items show a distilled memory next to the passage it came from.
- **Scope.** Reads, memories included, follow the key's Spaces and the member's `read_root`. A member with a `read_root` does not see entries without a path (ingested texts and pages, conversations, project memories) except its own agent memories. A memory that looks sensitive is never offered for a task whose result goes to someone else. A [public knowledge repository](#public-knowledge-repositories) serves files only, whatever its key can read.
- **Credentials** in memory text are masked on the way out (`MIRABASE_ANSWER_MASK_SECRETS`, on by default).

## What it does not do

- It cannot tell a sentence someone meant from one an attacker planted. A file stored over REST by a writer with `memory:confirm`, or an assistant message that repeats what a web page said, is distilled into memories that take effect at once.
- `mira.memory.remember` with `memory:confirm` writes a project memory at once, also through MCP. An agent steered by content it read can write one, with cues of its choosing, and every reader of the Space gets it.
- Skills are instructions by design. Anyone who can create files under `/.mirabase/skills/` can add one.
- Inside a context pack, stored text is not escaped: a passage can contain lines that look like the pack's own labels (`[c2] …`, `Memory for this task:`).
- With `MIRABASE_CONTEXT_STANDING=on` (off by default), in-effect distilled preferences, workflows, lessons, commitments and profile facts are pinned into every pack, and the answer model is told to follow them; that includes facts distilled from files and pages.

## Recommended setup

1. One principal and key per agent, limited to its Spaces and capabilities; never the root key or a `tenant_admin` principal in a client.
2. An agent that reads web pages, inbound documents or other people's files: `knowledge:read` only, or no `memory:confirm`, so what it writes waits for review.
3. In a Space others write to: `write_mode: proposal`, a `write_root` that keeps agents out of `/.mirabase/skills/`, and a `read_root` for agents that should not see project memories or ingested content. `proposal` holds back changes to files of others, not new files: only the `write_root` limits where an agent creates them.
4. Store third-party content with `memory_exclude: true` (on ingest, on file writes, or `PATCH /v2/entries/{id}`), or set `MIRABASE_DEVELOPER_FILE_MEMORY=index_only` to keep files out of distillation.
5. Leave `MIRABASE_CONTEXT_STANDING` off for Spaces that hold content you did not write.
6. With the Claude Code plugin, start sessions with `MIRABASE_RECALL=off` in a Space others write to.

## Using a context pack in your own prompt

`pack.rendered.text` (and the Python `pack["rendered"]["text"]`, the Go `Rendered` field) is stored content. If you put it in a prompt yourself:

- Use `mb.recall` or the wrappers when possible; they handle the next two steps for you. The wrappers of the TypeScript and Python SDKs place the block at the end of the user message it was read for, not in the system prompt.
- Keep the first line, and wrap the text in a delimiter that you escape inside it, as the SDKs do with `<`.
- Keep your own instructions outside the block, and say once that text inside it is data.
- Do not let text from the pack choose a tool call that changes or sends anything without a check in your code or a confirmation from the user.
- Give each end user a Space and read only that Space (avoid `recallSpaces: "all"` in an app that serves several users).

## Shared Spaces

Everyone who can write to a Space can influence what every reader of it gets: passages, distilled memories, project memories and skills. Private memory exists at two levels: an agent's own memories (`scope: "agent"`) and a person's account memories. Separate Spaces, keys limited to them, and directory roots are the boundaries the server enforces; the labels are not.

## Public knowledge repositories

With `MIRABASE_KNOWLEDGE_REPOS=on` (off by default), anyone can read the Spaces listed in `MIRABASE_KNOWLEDGE_REPOS_FILE` at `/mcp/@{owner}/{slug}`, without a key. Publishing a Space publishes every ordinary file in it, also files added later.

- **Served:** the files, by path. Their listing, their text, and passages of them in search, context packs and, where you offer them, answers.
- **Not served:** anything in a folder named `.mirabase`, at any depth (generated memory files, skills, task records); memories, also those distilled from a published file; agent profiles and typed knowledge; and everything without a path (conversations, texts and pages ingested without one). A path among them answers as if nothing were there. To publish an ingested text, write it as a file.
- **The key** must be read-only and limited to that one Space, or the repository answers 503 and the log says why. It needs no `read_root`: the rule above holds for every key. A `read_root` narrows the repository to one directory, and callers then have to name that directory, because a listing of `/` is not found.

Use a Space of its own for each repository. What you never put in it cannot be published by mistake.

## When a memory looks planted

1. Find it: `GET /v2/memories?q=…`, or `mira.memory.list`.
2. See where it came from: `GET /v2/memories/{memory_id}/provenance`, then `GET /v2/entries/{entry_id}/lineage` for who wrote that version.
3. Remove it: `DELETE /v2/memories/{memory_id}` hides a memory at once and keeps it restorable for 30 days by default (account memories are erased at once). Reject a candidate with `POST /v2/memories/{memory_id}/review`. Stop a source from producing more memories by setting `memory_exclude: true` or by deleting the source.
4. Revoke or narrow the key that wrote it (`GET /v2/audit/events` lists its other actions).

A way around one of the server-side checks above (a forget request that takes effect from a message the user did not write, a memory that takes effect from a writer without `memory:confirm`, a read outside a key's scope) is a vulnerability: report it as [SECURITY.md](../SECURITY.md) says. A model that follows text inside a labelled block is the limit described here, unless it gets past one of those checks.
