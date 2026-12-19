# @mirabase/migrate

Move your memories, conversations and documents into Mirabase with one command: from Mem0, Zep, Graphiti, Letta,
Hindsight, MemOS, LangGraph and LangMem stores, Supermemory, Cognee, and ChatGPT or Claude exports.

Released with the SDKs under the same version (`0.11.7`). Apache-2.0. Node.js 22 or later.

## Start in 30 seconds

```sh
npx @mirabase/migrate <your export>            # detects the format and prints the plan; nothing is sent
npx @mirabase/migrate <your export> --apply    # imports it into the account of MIRABASE_API_KEY
```

The export can be a JSON or JSON Lines file, a folder or a ZIP archive, as the source writes it. The plan says
what was detected, how many memories, conversations, texts and files will be written, into which Space, what is
left out and why, and about how long the import takes. Run in a terminal without `--apply`, the command asks
`Import these N items now? [y/N]` after the plan.

Set `MIRABASE_API_KEY` before `--apply` ([create a key](https://console.mirabase.io) for Mirabase Cloud). For a
self-hosted engine, also set `MIRABASE_API_URL` (or pass `--api-url`). Name the source first
(`npx @mirabase/migrate mem0 memories.json`) when you want to skip detection.

## Getting your data out

Import reads files you already have. It never contacts the other service and needs none of its credentials.
`pull mem0` is a separate, read-only command that uses your own Mem0 key from `MEM0_API_KEY` to save the full list
to a file first.

| Source | How to get your data out | What Mirabase keeps |
| --- | --- | --- |
| Mem0 Platform | `MEM0_API_KEY=… npx @mirabase/migrate pull mem0 --out mem0.jsonl` (every user, agent, app and run, every page) | Every memory under its user, agent, app or run, with categories, metadata and dates |
| Mem0 open source | `m.get_all(filters={"user_id": "…"}, top_k=100000)` saved as JSON, or a dump of the vector store ([below](#mem0-vector-stores)) | The same, read from the memory list or from raw Qdrant, pgvector or SQLite rows |
| Zep | Save the responses of its list endpoints ([loop below](#zep)) | Conversations with their message times, facts that still hold as memories, text episodes as texts |
| Graphiti | Three Cypher queries saved as JSON Lines ([below](#graphiti)) | Chat episodes as one conversation per group, current facts as memories, text episodes as texts |
| Letta | `letta memory export --agent <id> --out <dir>` (memory folder), the agent's Cloud backup folder, or the agent file (`.af`) | Memory files as files with their folders and frontmatter, the conversation, archival passages as memories, attached files as files |
| Hindsight | `POST /v1/default/banks/<bank>/transfer/export` (bank archive) and `GET /v1/default/banks/<bank>/pages/export` (pages) | The original text of every document, sessions as conversations, pages as files |
| MemOS | The MemCube dump folder (`textual_memory.json`), or saved MemOS Cloud responses | Long-term and user memories, preferences, skills and tool notes as texts |
| LangGraph, LangMem | Store rows as JSON Lines ([SQL or Python below](#langgraph-and-langmem)) | Memories by content; structured values such as profiles as JSON files |
| Supermemory | Saved list responses ([loop below](#supermemory)) | Current memories (static ones as preferences), documents as texts |
| Cognee | The folder its migration export writes (Open Memory Protocol or COGX) | Memories, episodes as conversations, current facts, documents |
| ChatGPT | Settings, Data controls, Export data: the `.zip`, its folder, or `conversations.json`; a pasted list of saved memories as a `.txt` file | Every conversation on the branch you last saw, with its dates; custom instructions as preferences |
| Claude | Settings, Privacy, Export data: the `.zip`, its folder, or its JSON files | Every conversation on its newest branch, attachments' text, project documents and instructions, memory |
| Anything else | JSON Lines in the [generic format](#any-other-system) | Memories, conversations and documents |

The ChatGPT and Claude export formats are not documented by their makers; the readers follow the shape that
community parsers of real exports describe. Account files (`user.json`, `users.json`, `login_history.json` and the
like) are never opened.

## Where things go

- **One Space per end user.** Mem0 and Zep file data under a user id, Hindsight under a bank, Graphiti under a
  group, Letta under its agent (`agent:<name>`). When the export holds several, the command asks you to choose:
  `--space-per-user` finds or makes a Space for each (`--space-prefix mem0:` prefixes its external id; the Space is
  named `<Source> <user>`), and `--space <id>` puts everything in one Space on purpose. Every Space is resolved
  before the first write: a Space that cannot be used stops the command before anything is sent.
- **Items without a user** go to the default Space; the plan counts them. `--owner <id>` files them under one user.
- **Letta agents** are named after the agent, not after the renumbered `agent-0` in the file. Two agents with the
  same name in one command stop it; pass each file separately with `--name <id>`.
- `--include-history` (Zep, Graphiti, Cognee) imports facts the source marked as no longer true, each as a dated
  text titled `Earlier fact (ended <date>)`, so they never become current memories. `--facts` (Hindsight) imports
  Hindsight's extracted facts instead of the original documents. `--owner-from-tag user:` (Hindsight) files each
  document or fact under the value of its one tag with that prefix.

## What is carried

Every memory, text, conversation and file carries metadata that says where it came from. Mirabase stores it on the
item's Entry (memories get it in one extra request; `--no-provenance` skips it), and the original time becomes the
Entry's `occurred_at`.

| Key | Value |
| --- | --- |
| `imported_from` | The source: `mem0`, `zep`, `graphiti`, `letta`, `hindsight`, `chatgpt`, `claude`, `langgraph`, `memos`, `supermemory`, `cognee`, `generic` |
| `source_id` | The item's id in the source |
| `source_owner` | The user, agent, bank or group it was filed under |
| `source_agent`, `source_app`, `source_session` | The agent, app and session or run it belonged to |
| `source_categories` | Its categories or tags (up to 16) |
| `source_kind` | What it was in the source: a fact's relation, `synthesized`, `inferred`, a memory type |
| `source_created_at`, `source_updated_at` | Its times in the source |
| `mem0_<key>`, `source_subject`, `source_object`, `source_url`, … | Further fields a reader knows |

A value over 256 bytes is left out, and an item carries at most 32 values. Identity fields such as `user_id` are
never sent. To list what one import brought in:

```sh
curl -sS -G "${MIRABASE_API_URL:-https://api.mirabase.io}/v2/entries" -H "Authorization: Bearer $MIRABASE_API_KEY" \
  --data-urlencode 'metadata={"imported_from":"mem0"}' --data-urlencode 'space_id=ext:mem0:nora' | jq '[.data[] | {id, title}]'
```

Leave out `space_id` for the default Space. After the import Mirabase extracts its own knowledge and memories from
the conversations and documents that arrived, and each memory it extracts cites the file version and sentence it
came from.

## Running it again

The command keeps a log of what it wrote in `<first input>.mirabase-import.json` (`--state <file>` names another).
Run the same command again whenever the source has grown:

- **New items** are written; items already written are skipped.
- **A memory edited in the source** is corrected in place (`POST /v2/memories/<id>/correct`), once.
- **A conversation with new messages** gets only the new messages. If its earlier messages changed, it is left out
  and counted, never sent twice.
- **A text that changed** is left out and counted; **a file that changed** is written as a new version of the same
  path.
- **Rows without an id** are recognised by their content, so a reordered export writes nothing new.

The log is tied to the API and the placement it was written for. Importing the same export into another account,
engine or Space with the same log is refused: use `--state <another file>`. A log written by version 0.11.7 is
upgraded in place (a copy is kept as `<file>.v1.bak`) and its items still count as written. Each write also sends
an `Idempotency-Key`, which the service honours for 24 hours. The log is appended after every write and readable by
you alone (mode 0600).

## Limits and time

Each item is one write request; each memory is one more for its provenance. Mirabase Cloud's free plan allows 60
write requests a minute and 10,000 writes a month, and the plan prints an estimate. While importing, the command:

- waits out a rate limit or a busy Space (`Rate limited. Waiting N s.`) and retries the same item, up to five times;
- retries a lost connection after 2, 8 and 30 seconds, then stops (`Cannot reach <api>.`);
- stops at once on a refused key, an unpaid plan or a used-up monthly quota, and after five items in a row fail the
  same way, instead of failing every item that is left;
- on Ctrl-C, finishes the item in flight, prints the summary and exits.

A stopped run loses nothing: run the same command again to continue.

## Credentials

Conversations and texts are sent with `redact_secrets` on, so Mirabase replaces what looks like a credential.
Memories and files are stored as written, so a memory or file that looks like one (a private key, an API key or
token, a password stated in the text) is not sent: the plan counts it and lists its source id (`--json` lists all).
`--no-redact-secrets` sends everything as it is.

## Verification and undo

The summary reconciles every record read with what happened to it:

```
Imported into Mirabase (https://api.mirabase.io)
  Read 4,731 · written 4,498 · updated 3 · already imported 0 · left out 219 · failed 11
  Spaces: ext:mem0:nora (2,240), ext:mem0:omar (2,258)
  Verified: 5 of 5 sampled memories and 5 of 5 sampled Entries read back from Mirabase.
  State: memories.json.mirabase-import.json. Run the same command again to continue, or after the source has grown.
  Undo: mirabase-migrate undo --state memories.json.mirabase-import.json
```

`Verified` reads up to five memories and five Entries written in the run back from Mirabase (`--no-verify` skips
it). `mirabase-migrate undo --state <file>` lists what the import wrote; with `--apply` it forgets the memories it
created (restorable) and moves the Entries it created to the trash. Memories that already existed before the
import, and the Spaces, are left in place.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Done |
| 1 | Some items failed, or the run stopped early |
| 2 | A usage or input error; nothing was sent |
| 130 | Interrupted |

With `--json` the plan or the report is printed as JSON, and an error as `{"error":{"message":"…"}}`.

## Options

```
mirabase-migrate [<source>] <path>... [--apply | --dry-run] [--yes]
    [--space <id> | --space-per-user] [--space-prefix <p>] [--owner <id>] [--name <id>]
    [--state <file>] [--api-url <url>] [--no-redact-secrets] [--no-provenance] [--no-verify]
    [--include-history] [--facts] [--bank <id>] [--owner-from-tag <prefix>] [--show <n>] [--json] [--version]
mirabase-migrate pull mem0 --out <file.jsonl> [--source-url <url>]
mirabase-migrate undo --state <file> [--apply]
```

`--flag=value` works as well as `--flag value`. `--show <n>` prints the first n items of the plan. `--dry-run`
never asks; `--yes` imports without asking.

### PowerShell

Set the key with `$env:MIRABASE_API_KEY = "<key>"`. PowerShell does not expand `*`, so the command matches
`part-*.json` against the folder itself; quote paths with spaces (`".\My Export.zip"`).

## Export recipes

### Mem0 vector stores

For the open-source library, a dump of the vector store works as well as the memory list:

```sh
# Qdrant: repeat with "offset": <next_page_offset> while the response has one
curl -sS -X POST http://localhost:6333/collections/mem0/points/scroll -H 'Content-Type: application/json' \
  -d '{"limit": 10000, "with_payload": true, "with_vector": false}' > mem0-qdrant.json

# pgvector: one row per line
psql "$DATABASE_URL" -At -c "SELECT json_build_object('id', id, 'payload', payload) FROM mem0" > mem0-rows.jsonl
```

### Zep

```sh
BASE=https://api.getzep.com/api/v2; AUTH="Authorization: Api-Key $ZEP_API_KEY"
curl -sS "$BASE/users-ordered?pageNumber=1&pageSize=100" -H "$AUTH" > users.json
curl -sS "$BASE/threads?page_number=1&page_size=100" -H "$AUTH" > threads.json
# For each thread: raise cursor by limit until total_count is reached
curl -sS "$BASE/threads/<thread id>/messages?limit=1000&cursor=0" -H "$AUTH" > thread-<thread id>-0.json
# For each user: pass the last uuid as uuid_cursor until fewer than limit come back
curl -sS -X POST "$BASE/graph/edge/user/<user id>" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"limit": 100}' > edges-<user id>-0.json
npx @mirabase/migrate zep users.json threads.json thread-*.json edges-*.json
```

Pass every file in one command: users and threads name the owner of messages and facts that carry only a uuid. A
thread page with fewer messages than its `total_count` is reported. Edge arrays carry no page marker, so check that
the last page came back shorter than `limit`.

### Graphiti

Run each query against the graph (with `cypher-shell`, a driver, or `apoc.export.json.query`) and save the rows as
JSON Lines, one object per row:

```cypher
// Episodes
MATCH (e:Episodic) RETURN e.uuid AS uuid, e.name AS name, e.group_id AS group_id, e.source AS source,
  e.source_description AS source_description, e.content AS content,
  toString(e.valid_at) AS valid_at, toString(e.created_at) AS created_at;

// Facts
MATCH (s:Entity)-[e:RELATES_TO]->(t:Entity) RETURN e.uuid AS uuid, e.name AS name, e.group_id AS group_id,
  e.fact AS fact, s.uuid AS source_node_uuid, t.uuid AS target_node_uuid, e.episodes AS episodes,
  toString(e.created_at) AS created_at, toString(e.valid_at) AS valid_at,
  toString(e.invalid_at) AS invalid_at, toString(e.expired_at) AS expired_at;

// Entities (optional: names the two sides of each fact)
MATCH (n:Entity) RETURN n.uuid AS uuid, n.name AS name, n.group_id AS group_id, n.summary AS summary, labels(n) AS labels;
```

```sh
npx @mirabase/migrate graphiti episodes.jsonl facts.jsonl entities.jsonl --space-per-user
```

The queries name each property; they leave embeddings out.

### Letta

```sh
letta memory export --agent <agent id> --out ./memory
npx @mirabase/migrate letta ./memory --name <agent name>
```

An agent file (`.af`) from the agent's Export menu carries its blocks, conversation and attached files; a Cloud
backup folder (with `manifest.json` and `agent.json`) carries its memory folder and messages.

### Hindsight

```sh
curl -sS -X POST "$HINDSIGHT_URL/v1/default/banks/<bank>/transfer/export?include_data=true"   # returns an operation_id
curl -sS "$HINDSIGHT_URL/v1/default/banks/<bank>/operations/<operation id>"                 # download_url when done
curl -sS "$HINDSIGHT_URL/v1/default/banks/<bank>/pages/export" > pages.json
npx @mirabase/migrate hindsight bank.zip pages.json
```

The archive is checked against its manifest before anything is written, and read in place, never unpacked. Only
`manifest.json`, `documents/*.json` and the session tables are opened; configuration, directives, webhooks and
history are counted and never run.

### LangGraph and LangMem

```sh
# PostgresStore: one row per line
psql "$DATABASE_URL" -At -c "SELECT json_build_object('prefix', prefix, 'key', key, 'value', value,
  'created_at', created_at, 'updated_at', updated_at, 'expires_at', expires_at) FROM store" > store.jsonl
```

```python
import json
from langgraph.store.postgres import PostgresStore  # or the store your app uses

with PostgresStore.from_conn_string(DB_URI) as store, open("store.jsonl", "w") as out:
    offset = 0
    while items := store.search((), limit=100, offset=offset):
        for item in items:
            out.write(json.dumps({"namespace": list(item.namespace), "key": item.key, "value": item.value,
                                  "created_at": item.created_at.isoformat(), "updated_at": item.updated_at.isoformat()}) + "\n")
        offset += len(items)
```

A memory's owner is the namespace label after `memories` (else the last label). Expired rows are left out.

### Supermemory

```sh
curl -sS -X POST "https://api.supermemory.ai/ns/<namespace>/list/memories?limit=100" \
  -H "Authorization: Bearer $SUPERMEMORY_API_KEY" -H 'Content-Type: application/json' -d '{}' > memories-1.json
# Repeat with &cursor=<pagination.nextCursor> until it is absent; list documents with -d '{"include":{"content":true}}'
npx @mirabase/migrate supermemory memories-*.json documents-*.json --owner <namespace>
```

## Any other system

Write one JSON object per line, in any mix:

```json
{"role": "user", "content": "Move my lesson to Thursday.", "session_id": "lessons", "user_id": "amara", "timestamp": "2026-08-01T09:00:00Z"}
{"text": "Amara plays the cello", "user_id": "amara", "kind": "preference", "tags": ["music"], "created_at": "2026-07-01T00:00:00Z"}
{"type": "document", "title": "Practice plan", "text": "Scales for ten minutes, then the Bach prelude.", "user_id": "amara"}
```

```sh
npx @mirabase/migrate generic export.jsonl
```

Message rows become one conversation per `session_id`; memory rows (`text`, `memory` or `content`, with optional
`id`, `kind` of `preference`, `decision` or `progress`, `tags`, `created_at`, `metadata`) become memories, or texts
when longer than 2,000 characters; `document` rows become texts. A folder becomes files: every `.md` and `.txt`
under `/imports/<folder>/`.

## Check the import

A plain search returns passages of files, texts and conversations; memories come back when asked for. With
`--space-per-user`, pass `space_id=ext:<prefix><user>`:

```sh
API="${MIRABASE_API_URL:-https://api.mirabase.io}"
curl -sS "$API/v2/memories?space_id=ext:mem0:nora&limit=5" -H "Authorization: Bearer $MIRABASE_API_KEY" | jq '[.data[].text]'
curl -sS "$API/v2/retrieval/search" -H "Authorization: Bearer $MIRABASE_API_KEY" -H 'Content-Type: application/json' \
  -d '{"query": "what does the user prefer?", "include": ["memory"], "space_ids": ["ext:mem0:nora"]}' | jq '.data[].text'
```

`POST /v2/retrieval/context`, which builds what an agent receives for a task, includes memories without being asked.

## In code

```ts
import { applyPlan, expandInputs, planInputs, StateLog, summarize } from "@mirabase/migrate";
import { Mirabase } from "@mirabase/sdk";

const plan = planInputs("zep", expandInputs(["thread.json"]));
console.log(summarize(plan));                                   // nothing is sent
const state = StateLog.open("thread.json.mirabase-import.json", {
  source: "zep",
  destination: { api: "https://api.mirabase.io", placement: "default" },
});
await applyPlan(new Mirabase({ maxRetries: 5 }), plan, { state, verify: true });
```

`detectSource`, `planInputs`, a planner per source (`planMem0`, `planZep`, …), `applyPlan`, `undoImport` and
`pullMem0` are exported.

## From this checkout

```sh
pnpm --dir integrations --filter @mirabase/migrate build
node integrations/migrate/dist/cli.js <export>
pnpm --dir integrations --filter @mirabase/migrate test
```

The fixtures in `test/fixtures/` are invented for the tests. `--apply` is tested against a stand-in API on loopback,
and `pull mem0` against an injected `fetch`.
