# REST API

How to authenticate `/v2` requests, handle errors and retry writes safely. The developer API lives under `/v2`. The OpenAPI 3.1 document is `schema/tsp-output/developer/openapi.public.yaml` (generated from the TypeSpec in `schema/developer/`); a running server also serves it at `GET /v2/openapi.yaml`, and a short guide for models at `GET /llms.txt`.

## Resources

| Group | Paths | What it is for | OpenAPI tag |
|---|---|---|---|
| Spaces and members | `/v2/spaces`, `/v2/spaces/{id}/members` | Containers for files and memories, and who may use them; a Space's [extraction settings](concepts.md#extraction-settings) (`extraction` on `PATCH /v2/spaces/{id}`: standing instructions and custom memory types) | Spaces |
| Files and tree | `/v2/spaces/{id}/files`, `.../tree` | Files by path, versions, diff, revert, the file card (`.../files/card`: summary, outline, memories, table shape, related files); directory operations | Files, Tree |
| Branches and snapshots | `.../branches`, `/v2/snapshots` | Work apart from main, review the diff, merge; read-only views | Branches, Snapshots |
| Proposals | `.../proposals`, `/v2/proposals` | Changes that wait for a reviewer | Proposals |
| Ingest and uploads | `.../ingest`, `.../uploads`, `/v2/uploads` | Texts, URLs and conversations; files over 16 MiB | Ingest, Uploads |
| Processing | `/v2/versions`, `/v2/jobs`, `.../processing` | Where a version is in parsing, indexing and distillation | Processing, Jobs |
| Retrieval | `/v2/retrieval/search`, `.../context`, `.../answer`, `.../context/{pack_id}/feedback` | Ranked passages, context packs, cited answers; all three take `as_of` to read as of an earlier time | Retrieval |
| Memories | `/v2/memories`, `.../{id}/restore`, `.../{id}/undo`, `.../{id}/provenance`, `/v2/forget-requests`; optional: `.../{id}/related` and `/v2/spaces/{id}/memory/graph` (`MIRABASE_MEMORY_LINKING=on`), `/v2/spaces/{id}/profile` (`MIRABASE_MEMORY_PROFILE=on`) | Remember, list, review, correct, forget and restore; where a memory came from; with the switches on, links between memories and a Space's profile | Memories |
| Memory dreaming (optional) | `/v2/spaces/{id}/memory/settings`, `.../memory/dreams`, `.../memory/proposals`, `/v2/memory/dreams/{id}`, `/v2/memory/proposals/{id}` | Background consolidation that proposes merges and corrections to memories, for review. Served with `MIRABASE_MEMORY_DREAMING=on`. Not to be confused with `/v2/memories` (the memories themselves) or `/v2/proposals` (file changes awaiting review) | Memory dreaming |
| Entries | `/v2/entries`, `.../{id}/card` | Any stored item by id, including texts and conversations without a path; the file card by id | Entries |
| Knowledge (optional) | `/v2/spaces/{id}/knowledge`, `.../knowledge/items`, `/v2/knowledge/items/{id}` | A map of what a Space holds, knowledge items with their evidence, table aggregates. Served with `MIRABASE_KNOWLEDGE_MAP=on` | Knowledge |
| Principals and keys | `/v2/principals`, `/v2/api-keys`, `/v2/whoami` | People and agents, and their keys | Principals, API keys, Identity |
| Changes and webhooks | `.../changes`, `.../activity`, `.../webhooks`, `/v2/webhooks` | What changed, and signed notifications of it | Changes, Webhooks |
| Exports and imports | `.../exports`, `.../imports` | A Space's files as an archive, and back: files at their full paths, latest version only; an import puts its `path` in front of each archived path, so import at `/` to keep the paths. Memories, content without a path (texts, conversations) and version history stay behind; moving between deployments: [Self-hosting](self-hosting.md#from-the-starter-to-the-one-machine-stack) | Transfers |
| Operations | `/v2/audit/events`, `/v2/request-logs`, `/v2/usage`, `/v2/limits`, `/v2/queue` | Who did what, recent requests, usage against the deployment's limits, the processing queue | Audit, Request logs, Usage |

## Authentication

Send the key as a bearer token: `Authorization: Bearer <key>`. `GET /v2/whoami` shows the principal, capabilities and Spaces of the key. Each operation lists the capability it needs under `x-mirabase-capability`.

## Errors

Errors share one envelope:

```json
{ "error": { "code": "precondition_failed", "status": 412, "message": "...", "retryable": false, "request_id": "req_..." } }
```

`code` is stable and documented per operation; `request_id` identifies the request in the server logs. Some errors add the field at fault, the current version of a file, or a job id.

## Concurrency and retries

- Reads of a file return an `ETag` (the version id in quotes). Send it back as `If-Match` on a write to make the write conditional; a mismatch is `412 precondition_failed`. `If-Match: *` requires the file to exist; `If-None-Match: *` creates only.
- On writes that declare the `Idempotency-Key` header, sending the same `Idempotency-Key` again with the same principal, API key and input replays the original result for 24 hours; the same `Idempotency-Key` with different input gets `409 conflict`. Merging a branch requires an `Idempotency-Key`.
- `search`, `context` and `answer` read the header too, bound to the input: a retry with the same key and input is charged once where requests are metered, and an answer is replayed for 24 hours while everything it cited is still visible. For retrieval, different input is a new request, not a `409`.
- Authenticated `/v2` responses carry `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` (seconds until the bucket is full again); a `429 rate_limited` names the limit that was hit in `limit` (`request_rate` or `concurrency`); `ingest_backlog` and `quota_exceeded` are separate codes.
- A write that meets an Entry still held by background processing (a correction seconds after a conversation was stored, an edit right after a write) is retried by the server for up to 600 ms. If the Entry is still held, the response is `409 space_busy` with `Retry-After: 1` and `remediation.action: "wait_and_retry"`: nothing was written, so send the same request again.
- `POST /v2/jobs/{job_id}/cancel` stops a job and returns it. It is safe to repeat: a finished job comes back unchanged. A queued job ends at once; a running tree job stops before its next chunk, so poll `GET /v2/jobs/{job_id}`; while a chunk is committing the call can return `409 space_busy` with `Retry-After`, so retry it. For a version that already finished, its summary, classification, memory, and cue steps still queued or running stop too; the version itself stays as it is. A cancelled job ends `failed` with `error.code: "cancelled"`, and work already done stays done. Maintenance jobs (`cleanup`, `purge`, `projection`) and dreams return `409 conflict`. It needs `knowledge:write`.
- Every response carries `X-Request-Id`.

## Waiting for processing

A write returns once it is committed; processing continues in the background. To hold the response until the new version is searchable, send `Prefer: wait=N` on the write, for example `PUT` or `PATCH` of a file, or `ingest`:

- `N` is 0 to 10 seconds. With `for=memories` on a conversation `ingest` (`Prefer: wait=N; for=memories`), it is up to 30 seconds and waits until memories are distilled.
- A larger `N`, or one that is not a whole number, is `422 validation_error` on these requests. Upload completion, batch writes, reverts and reprocessing ignore such a value and do not wait.
- A wait that runs out is not an error: the write is committed either way.

A request is validated before the resource it names is looked up, so a malformed request is `422` even for a Space you cannot see; a well-formed request for a Space you cannot see is `404`, the same as for one that does not exist.

`info.version` in `/v2/openapi.yaml` is the version of the `/v2` contract (2.x). The server's release is `service_version` in `GET /.well-known/mirabase`.

## Retrieval request fields

The three retrieval calls name their input differently: `POST /v2/retrieval/search` takes `query`, `POST /v2/retrieval/context` takes `task`, and `POST /v2/retrieval/answer` takes `question`. Another name is `422 validation_error`.

## Pagination

Lists return `{data, next_cursor}`. Pass `cursor=<next_cursor>` until `next_cursor` is absent. `limit` is the page size: 20 by default, 100 at most. Search is not paginated: its `limit` is the number of results, 20 by default and 50 at most.

## Versions and compatibility

New operations, new optional request fields and new response fields can appear in any release; clients should ignore response fields they do not know. Removing a field, changing its meaning or requiring a new request field is a breaking change and follows [Versioning](versioning.md).
