---
site: concepts
description: "The data model behind the API: Spaces, Entries and versions, files, knowledge, memory, branches, and access control."
---

# Core concepts

The source layer in Mirabase has one kind of data: an **Entry with immutable versions**. A file is how you locate an Entry, knowledge is what processing produces from it, and part of memory comes from it.

<!-- code: The shape of an Entry -->

```text
Entry
├─ id, space_id, title, metadata
├─ latest_version_id      newest committed version
├─ current_version_id     version serving search
├─ file                   { path, size, media_type, etag } or null
├─ knowledge              { state, indexed_version_id }
├─ memory                 { scope, kind, pinned, exclude } or null
├─ memory_exclude         kept out of memory distillation
└─ access                 { role, capabilities }
```

## Space

A Space is the boundary for permissions and paths. Every account has a default Space, and `POST /v2/spaces` creates more. Members, roles, and the file tree are all per Space.

Wherever a Space id goes, `default` names the caller's own default Space when the caller can see it. Otherwise, when the caller can see exactly one Space, such as a key limited to one Space or an agent that is a member of one Space, `default` is that Space. Otherwise the request returns 404 `not_found`: pass a Space id. The error's `candidates` lists up to 12 Spaces the caller can write in.

An account can hold many Spaces (up to `tenant_spaces`, see [Rate limits and quotas](https://mirabase.io/developers/conventions#rate-limits)), so you can give each end user or each project its own. Deleting a Space with `DELETE /v2/spaces/{space_id}` removes all data in it and cannot be undone. Deleting the default Space returns 409 `default_space_protected`.

<!-- switch:hosted -->
**Hosted (Mirabase Cloud)**

On Mirabase Cloud, your first sign-in creates your account and its default Space. `GET /v2/limits` reports the limits of your plan, `tenant_spaces` among them.

<!-- switch:self-hosted -->
**Self-hosted**

On a self-hosted engine, an account is a **tenant**. The starter opens one called `local`, with a default Space and a root key. `tenant_spaces` is 10,000 unless you set `MIRABASE_DEVELOPER_TENANT_SPACES`, and there is no storage or monthly-write quota unless you set one. See [Limits](configuration.md#limits).

<!-- /switch -->

<a id="space-per-user"></a>
### One Space per end user

When end users require strict isolation, assign one Space per user: files, knowledge, and memory are isolated per Space, which metadata cannot provide. Set your own user id as the Space's `external_id`, then pass `ext:<external_id>`, such as `ext:user-42`, wherever a Space id is accepted: in a path, in `?space_id=`, in `space_ids` in a request body, and in `allowed_space_ids` when you issue a key. You do not need to maintain a mapping table.

`PUT /v2/spaces/{space_id}` with `ext:<external_id>` returns the existing Space (200) or creates it (201). Two concurrent requests create a single Space, and repeated calls are safe, so one call before a new user's first write is sufficient. In the SDKs this is `spaces.ensure`, and `spaceFor` (`space_for` in Python) also returns a client pinned to that Space.

<!-- code: Get or create a Space by your own id -->

```bash title="curl"
# Returns the Space whose external_id is user-42 (200), or creates it (201).
curl -X PUT "https://api.mirabase.io/v2/spaces/ext:user-42" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "User 42"}'

# ext:user-42 works wherever a Space id does. Prefer: wait=10 holds the response until the file is indexed.
curl -X PUT "https://api.mirabase.io/v2/spaces/ext:user-42/files?path=/notes/plan.md" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" \
  -H "Content-Type: text/markdown" \
  -H "Prefer: wait=10" \
  --data-binary "We ship on Friday."
```

```ts
// A client pinned to the user's Space. The Space is created on the first call.
const user = await mb.spaceFor("user-42", { name: "User 42" });

await user.files.write("/notes/plan.md", "We ship on Friday.\n", { waitSeconds: 10 }); // until it is indexed
const hits = await user.search("when do we ship?"); // reads this Space only
```

```python
# A client pinned to the user's Space. The Space is created on the first call.
user = mb.space_for("user-42", name="User 42")

user.files.write("/notes/plan.md", "We ship on Friday.\n", wait_seconds=10)  # until it is indexed
hits = user.search("when do we ship?")  # reads this Space only
```

- `search`, `context`, and `answer` without `space_ids` read every Space the key can read, not only the default Space. When a request targets one user, specify that user's Space. In the SDKs, a client pinned to a Space reads that Space only. When a request reads more than one Space, each result carries the Space's name as `space_name`, and the `text` layout of a context pack writes it in the label, such as `in "Design"`. The `compact` layout names it only for memories, so that names do not take budget from the passages; over MCP, `mira.context` lists the Space of every citation after the text.
- `GET /v2/spaces` with the `external_id` query parameter looks up a Space by `external_id`, returns at most one Space, and never creates one (`spaces.findByExternalId` and `spaces.find_by_external_id` in the SDKs).
- An `external_id` appears in paths, so it cannot contain `/`, `\`, `%`, or control characters, and cannot be `.` or `..`. Creating or updating a Space with such a value returns 422 `validation_error`.
- Deleting a Space frees its `external_id` for reuse.

<a id="create-space"></a>
### Create a Space

Send `POST /v2/spaces` with the `knowledge:manage` capability to create a Space. Exceeding the account `tenant_spaces` limit (reported by `GET /v2/limits`) returns 409 `tenant_limit_reached`. Change a Space's `name` and `description` with `PATCH /v2/spaces/{space_id}`.

<!-- table: Request body fields for POST /v2/spaces -->
| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | `string` | Yes | Space name, 1 to 512 characters |
| `description` | `string` | No | Purpose of the Space, 1 to 4096 characters |
| `external_id` | `string` | No | Your own unique id for the Space, 1 to 256 characters. A duplicate value returns 409 `space_external_id_taken`. |

<!-- code: Response to POST /v2/spaces (201) -->

```json
{
  "id": "col_91f8c425c93c2f99",
  "name": "User 42",
  "description": "Files and memory for user 42",
  "external_id": "user-42",
  "is_default": false,
  "access_role": "owner",
  "created_at": "2026-11-06T08:30:00.000Z",
  "updated_at": "2026-11-06T08:30:00.000Z"
}
```

<a id="entry-version"></a>
## Entries and versions

An Entry is the stable identity of a source: a file, a URL, or a piece of text. Each content change creates a new version. Versions are immutable, and the service retains the version chain.

- `latest_version_id` is the newest committed version. Reads use it by default, so newly written content is immediately readable.
- `current_version_id` is the version `search` and `context` read from. It equals `latest_version_id` once that version is indexed, and stays on the earlier version while a newer one is still processing. It is absent until the first version finishes processing.
- Changing the title also creates a new version, because the title is indexed. The only mutable field on a version is `message`.

You can access an Entry by path, by id, or through search. All access methods share the same identity, permissions, and version chain.

The following `GET /v2/entries/{entry_id}` response shows an indexed Markdown file at `/notes/launch.md`.

<!-- code: Response to GET /v2/entries/{entry_id} (200) -->

```json
{
  "id": "ent_9f2c41d07b3a5e68",
  "space_id": "col_91f8c425c93c2f99",
  "title": "launch.md",
  "latest_version_id": "ver_5e7d2e469ac6c42a",
  "current_version_id": "ver_5e7d2e469ac6c42a",
  "metadata": {},
  "source_type": "file",
  "created_at": "2026-11-06T08:30:00.000Z",
  "updated_at": "2026-11-06T08:30:00.000Z",
  "file": {
    "path": "/notes/launch.md",
    "size": 1284,
    "media_type": "text/markdown",
    "etag": "\"ver_5e7d2e469ac6c42a\"",
    "modified_at": "2026-11-06T08:30:00.000Z"
  },
  "knowledge": {
    "state": "indexed",
    "indexed_version_id": "ver_5e7d2e469ac6c42a",
    "parsed": {
      "passages": 4,
      "characters": 1284
    }
  },
  "memory": null,
  "memory_exclude": false,
  "access": {
    "role": "owner",
    "capabilities": [
      "knowledge:read",
      "knowledge:write"
    ]
  }
}
```

## Files

An Entry with a path is a file. The path is the identity: the same bytes at two paths are two files, and purging one leaves the other (on a [branch](#branch) it does not). Renames and moves preserve the Entry id. A file's name is searched together with its text, and after a rename search finds the file by its new name. A PDF or an e-book that carries a title of its own is searched by that title instead of its name. An Entry can also have no path, such as a URL or text added through `ingest`, in which case `file` is `null`.

When a file is stored again next to the older one, search, context and answers use only the newer file. This applies to a copy (`plan (1).md`) and to an edited version (`plan-v2.md`) in the same folder, and to a text without a path that has the same title. The engine compares both the names and the texts: if a number, a date, a name or an identifier differs, or if it is not sure, both stay searchable. To replace a value, store the new text at the same path: search then finds only the new one. So two reports made from one template are two documents, however alike they are. The older file is not deleted: it can still be read by path and by id.

**Use `files` when you have a path and `entries` when you have an id**. Both take the same read parameters. See [Files and versions](https://mirabase.io/developers/files).

## Knowledge

Knowledge is not a separate resource. It is the processing state of an Entry. After a write commits, the service parses, chunks, and indexes the Entry, and `knowledge.state` reports progress:

<!-- table: Knowledge states -->
| State | Meaning | What works |
| --- | --- | --- |
| `readable` | Committed | Read the original by path or id |
| `searchable` | Text up to 64 KiB from the request body is in the freshness buffer | Lexical search |
| `indexed` | Processing finished | Full-text, vector, and reranked search |
| `failed` | Processing failed; the bytes remain readable | Read the original, or call `reprocess`. Text that was `searchable` stays found by its words when a service failed (`embedding_unavailable`, `indexing_interrupted`, `processing_interrupted`), and processing is started again automatically |

A confirmed write is never replaced by older text because processing failed. Between a write and the end of its processing, search returns the previous version. Once a processing step of the new version has failed, search no longer returns the text it replaced, also while the step is tried again; it returns the new version when it is `indexed`.

A write is committed before processing finishes. To wait for processing, send `Prefer: wait=N` on the write request (see `PUT /v2/spaces/{space_id}/files`). `N` is at most 10 seconds, or 30 with `for=memories` on a conversation `ingest`; a larger value is `422 validation_error` ([Waiting for processing](api.md#waiting-for-processing)).

## Memory

A memory is a statement with a scope, a status, and a source: an account memory, a memory written as an Entry, or a fact distilled from an Entry. A distilled fact is not an Entry, and its id is not an Entry id. For scopes, statuses, and validity, see [The memory model](https://mirabase.io/developers/memory#model).

Writing a memory does not compare it with existing ones unless the deployment and the Space turn this on (off by default, see [Changes between memories](#changes-between-memories)). Two contradicting memories (a short English reply, then a long Chinese one) both stay in effect, and both can reach context. To replace a memory, correct it with `POST /v2/memories/{memory_id}/correct`: the old statement stops being in effect and the new one takes its place.

### Extraction settings

A Space can carry standing instructions for memory extraction and its own memory types. Nothing is set by default, and then extraction is unchanged. Only the Space owner sets them, with `PATCH /v2/spaces/{space_id}`:

```bash
curl -X PATCH "$MIRABASE_API_URL/v2/spaces/$SPACE_ID" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{
    "extraction": {
      "instructions": "Remember medicines and doses. Ignore small talk.",
      "types": [{
        "name": "medication",
        "description": "A medicine the user takes.",
        "attributes": [
          {"name": "dose_mg", "type": "number"},
          {"name": "frequency", "type": "string", "enum": ["daily", "weekly"], "required": true}
        ]
      }]
    }
  }'
```

| Field | Limits |
|---|---|
| `instructions` | 1 to 2,000 characters and at most 800 estimated tokens. Invisible and control characters are removed. |
| `types` | At most 20, about 1,600 tokens together. `name` matches `^[a-z][a-z0-9_]{0,39}$`; `description` is 1 to 300 characters. |
| `types[].attributes` | At most 10 per type. `type` is `string`, `number`, `integer`, `boolean` or `date`; a `string` may list up to 20 `enum` values; `required` is optional. Nested schemas are not accepted. |

- A key left out keeps what is stored; `null` clears it; `types` replaces the whole list; `"extraction": null` clears everything.
- The settings apply to everything written to the Space, by any member. The owner reads all of them on `GET /v2/spaces/{space_id}`. Every other member reads `types` and [`conflicts`](#changes-between-memories) only; `instructions` are never shown to them.
- A memory extracted with a type carries `custom_type` and `attributes` wherever the memory is returned: `GET /v2/memories`, `GET /v2/memories/{id}`, the `memory` of a search hit or a context item, the `memories` of a search with `output: "memories"`, and the MCP tools that return these. Knowledge items and the compact context text do not carry them; read the memory by its id.
- A type the Space does not define, an undeclared attribute or a value of the wrong type is dropped; without a valid value for a required attribute the memory is kept without the type. Credential-shaped attribute values are masked like the statement.
- The types are memory types. Entities in the knowledge layer are not classified by them.
- Settings apply to content distilled after they are set. Existing memories change when their source gets a new version with different content, or is reprocessed (`POST /v2/entries/{id}/reprocess`). Writing the same bytes again distils nothing.

What keeps the settings from changing the rules:

- Before storing: text is normalised, and control and invisible characters are removed, so nothing is hidden from a person who reviews the setting. Lengths and token budgets are enforced.
- In the request: the settings are passed to the model as quoted data after the content, never in the system prompt.
- After the reply, in code: the output format is parsed, every memory must quote its source, and custom fields are checked against the Space's definitions.
- Not done: the wording of `instructions` is not filtered. The owner decides what the Space remembers, for example to keep or skip a topic; the checks above bound the result, not the intent.

### Changes between memories

This is off by default. With `MIRABASE_MEMORY_CONFLICTS=on`, each saved memory is compared with up to five of the nearest memories in the same Space and scope. Comparison runs in the background after the save responds, using one short model call per memory. If the model is slow, missing, or gives no usable answer, the memory is saved as usual and is not compared.

The Space owner sets `extraction.conflicts` in `PATCH /v2/spaces/{space_id}` to control what happens. Without it, nothing is compared in the Space.

```bash
curl -X PATCH "$MIRABASE_API_URL/v2/spaces/$SPACE_ID" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"extraction": {"conflicts": "propose"}}'
```

- `propose`: a memory that changes or repeats an earlier one is noted on both memories. Both stay in effect.
- `replace`: a certain change also replaces the earlier memory, which becomes `superseded`. Both keep their text and source.

Only a plain change between two memories from the same writer is replaced without asking. It stays a note when the model is uncertain; when the new memory holds for a limited time or is only a plan; when the earlier memory says more than the new one, is pinned, or was written by someone else; or when an Agent may only propose changes in the Space. It also stays a note when any other memory in the same comparison was written by someone else. Account memories are never replaced; with the switch on, changes between them are noted for their owner.

`GET /v2/memories` and `GET /v2/memories/{memory_id}` include a pair in `conflicts` only if you can read both memories. Decide on a pair with `POST /v2/memories/{memory_id}/conflicts/{other_id}`: `{"action": "keep_both"}` closes the note or undoes a replacement at any time, and `{"action": "replace"}` replaces the earlier memory with the later one. A kept pair is not raised again while both texts stay the same.

Limits: comparison skips memories extracted from files or conversations and memories longer than 1,000 characters. Forgetting or erasing a memory also applies to the ones it replaced; to keep an earlier one, send `keep_both` first.

<a id="branch"></a>
## Branches

A branch is a copy-on-write layer over a Space's main line, used as an Agent's workspace. Content on a branch creates no versions and is not processed. Each path becomes a new version only when merged into main.

Deleting a file permanently on main also removes it from the Space's branches and checkpoints, even where a branch had edited it, moved it or both. Any other branch file with the same bytes as one of its versions goes too, and so does a new file on the same branch with the bytes the deleted file has there. Three things stay until the branch is deleted: any other copy of an edit made on a branch, for example on another branch, in place of another file, or made before the last edit; a file that had been moved on the branch before the engine was upgraded to 0.12 and was edited too; and what is inside bundles and archives. If a branch had moved another main file to the deleted file's path, that file stays. If the branch had edited it as well, the edit goes, because it can be an edit of either file. Main's version stays on main: a merge does not delete it, and reports a conflict if the branch has another file at its path. Other files on main stay, even with the same bytes. Moving a file to the trash does not touch branches.

See [Branches and mounts](https://mirabase.io/developers/branches).

<a id="access"></a>
## Access control

Every request acts as a principal (a person or an Agent), identified by an API key. What a request can do depends on the capabilities held by both the principal and the key, the principal's role in the Space, and the read and write roots set by the Space owner for the member. See [Permissions](https://mirabase.io/developers/permissions).

<a id="next"></a>
## Next steps

- [Files and versions](https://mirabase.io/developers/files): start by writing a file.
- [Retrieval and context](https://mirabase.io/developers/retrieval): search, context, and answers with citations.
- [Memory](https://mirabase.io/developers/memory): distill facts from conversations, then review, correct, and forget them.
