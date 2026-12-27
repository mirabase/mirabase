import { createHash } from "node:crypto"

import { keyHeaders } from "./api-key-test-support.js"
import { FILES, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"
import { BIG, checksum, createUpload, ok, send, SPACE, uploadParts, type Upload, type World } from "./write-root-test-support.js"

// The write routes of the developer API with one valid request each, and the values no database can store that are put
// into every place of those requests. `storable-input.test.ts` reconciles the table with the runtime route table.

export type RouteRequest = {
  /** With real ids in place. */
  readonly path: string
  readonly query?: Readonly<Record<string, string>>
  readonly headers?: Readonly<Record<string, string>>
  /** A string is sent as it is (a file body), anything else as JSON. */
  readonly body?: unknown
}

export type RouteCase = {
  /** One request, or one per body variant, on targets of its own: called again whenever one of them was accepted. */
  readonly requests: (world: World) => Promise<readonly RouteRequest[]>
  /** The answer of the valid request when it is not a 2xx, with the reason in a comment at the case. */
  readonly status?: number
}

const AT = "2026-01-02T03:04:05Z"
/** Every kind of value metadata can hold. */
const METADATA = { project: "p", due: AT, count: "3", tags: ["a"] }
const FILTER = {
  metadata: { project: "p" }, source_types: ["file"], occurred_from: AT, occurred_to: "2026-02-02T03:04:05Z",
  where: { and: [{ key: "project", eq: "p" }, { key: "project", in: ["p"] }, { key: "due", gte: AT }, { key: "count", lt: 4 }] },
}
const RETRIEVAL = {
  space_ids: [TREE_SPACE], filter: FILTER, min_score: 0.1, max_per_entry: 3,
  reference_time: AT, timezone: "Asia/Shanghai",
}

let serial = 0
const next = (name: string): string => { serial += 1; return `${name}-${String(serial)}` }

const one = (build: (world: World) => Promise<RouteRequest> | RouteRequest): RouteCase => ({ requests: async (world) => [await build(world)] })

export type FileRef = { readonly id: string; readonly path: string; readonly version: string }

export async function newFile(world: World, text = "first\n\nsecond line"): Promise<FileRef> {
  const path = `/scan/${next("file")}.md`
  const written = await world.files.write(path, text)
  return { id: written.entry.id, path, version: written.version_id }
}

async function trashed(world: World): Promise<FileRef> {
  const file = await newFile(world)
  await ok(await world.files.remove(file.path))
  return file
}

async function newBranch(world: World): Promise<string> {
  return (await world.branches.create(next("branch"))).id
}

async function newAgent(world: World): Promise<string> {
  return (await ok<{ id: string }>(await send(world, "POST", "/v2/principals", { kind: "agent", display_name: next("agent") }), 201)).id
}

async function newKey(world: World): Promise<string> {
  const created = await ok<{ id: string }>(await send(world, "POST", "/v2/api-keys", {
    actor_id: await newAgent(world), name: next("key"), grant_capabilities: ["knowledge:read"], revealable: true,
  }), 201)
  return created.id
}

/** A Space holds ten webhooks. */
async function removeWebhooks(world: World): Promise<void> {
  await world.fixture.admin.query("DELETE FROM webhooks")
}

async function newWebhook(world: World): Promise<string> {
  await removeWebhooks(world)
  return (await ok<{ id: string }>(await send(world, "POST", `${SPACE}/webhooks`, { url: "https://hooks.example.com/in" }), 201)).id
}

async function newSpace(world: World): Promise<{ readonly id: string; readonly name: string }> {
  const name = next("space")
  return { id: (await ok<{ id: string }>(await send(world, "POST", "/v2/spaces", { name }), 201)).id, name }
}

async function newUpload(world: World): Promise<Upload> {
  return ok<Upload>(await createUpload(world, `/scan/${next("big")}.pdf`, world.admin.token), 201)
}

async function newProposal(world: World): Promise<string> {
  const file = await newFile(world)
  await world.fixture.admin.query(
    "UPDATE principals SET roles = ARRAY['agent'], capabilities = ARRAY['knowledge:read', 'knowledge:write'] WHERE id = 'principal-agent'",
  )
  await ok(await send(world, "PUT", `${SPACE}/members/principal-agent`, { role: "editor" }))
  const proposer = await world.fixture.seedKey({ principalId: "principal-agent", capabilities: ["knowledge:read", "knowledge:write"] })
  const receipt = await ok<{ proposal_id: string }>(
    await world.files.put(file.path, next("proposed"), { prefer: "handling=proposal" }, proposer.token), 202,
  )
  return receipt.proposal_id
}

/** Five live management keys per account; the scan makes more. */
async function revokeManagementKeys(world: World): Promise<void> {
  await world.fixture.admin.query("UPDATE api_keys SET revoked_at = now() WHERE management AND revoked_at IS NULL")
}

/** A queued job blocks the next one of its kind, and nothing runs jobs during the scan. */
async function endJobs(world: World): Promise<void> {
  await world.fixture.admin.query("DELETE FROM jobs WHERE status = 'queued'")
  await world.fixture.admin.query("DELETE FROM tree_jobs")
  await world.fixture.admin.query("DELETE FROM memory_dream_runs")
}

async function memory(world: World): Promise<string> {
  const body = { scope: "project", space_id: TREE_SPACE, kind: "decision", text: next("memory") }
  return `/v2/memories/${(await ok<{ id: string }>(await send(world, "POST", "/v2/memories", body), 201)).id}`
}

/** Moves a file to the trash and returns the id of that deletion. */
async function deleteBatch(world: World, file: FileRef): Promise<string> {
  await ok(await world.files.remove(file.path))
  const row = (await world.fixture.admin.query<{ delete_batch_id: string }>("SELECT delete_batch_id FROM path_tombstones WHERE entry_id = $1", [file.id])).rows[0]
  if (row === undefined) throw new Error("no deletion")
  return row.delete_batch_id
}

export const WRITE_ROUTES: Readonly<Record<string, RouteCase>> = {
  "POST /v2/api-keys": one(async (w) => ({
    path: "/v2/api-keys",
    body: {
      actor_id: await newAgent(w), name: "k", grant_capabilities: ["knowledge:read"], allowed_space_ids: [TREE_SPACE],
      metadata_scope: { project: "p" }, expires_at: "2099-01-01T00:00:00Z",
    },
  })),
  "PATCH /v2/api-keys/:key_id": one(async (w) => ({ path: `/v2/api-keys/${await newKey(w)}`, body: { name: "k2", allowed_space_ids: [TREE_SPACE], expires_at: "2099-01-01T00:00:00Z" } })),
  "DELETE /v2/api-keys/:key_id": one(async (w) => ({ path: `/v2/api-keys/${await newKey(w)}` })),
  "POST /v2/api-keys/:key_id/reveal": one(async (w) => ({ path: `/v2/api-keys/${await newKey(w)}/reveal` })),
  "POST /v2/api-keys/:key_id/rotate": one(async (w) => ({ path: `/v2/api-keys/${await newKey(w)}/rotate`, body: {} })),
  "POST /v2/management-keys": one(async (w) => (await revokeManagementKeys(w), { path: "/v2/management-keys", body: { name: next("mk"), expires_at: "2099-01-01T00:00:00Z" } })),
  "DELETE /v2/management-keys/:key_id": one(async (w) => (await revokeManagementKeys(w), {
    path: `/v2/management-keys/${(await ok<{ id: string }>(await send(w, "POST", "/v2/management-keys", { name: next("mk") }), 201)).id}`,
    query: { revoke_issued_keys: "true" },
  })),
  "POST /v2/principals": one(() => ({ path: "/v2/principals", body: { kind: "agent", display_name: "scan" } })),
  "PATCH /v2/principals/:principal_id": one(async (w) => ({ path: `/v2/principals/${await newAgent(w)}`, body: { display_name: "scan" } })),
  "DELETE /v2/principals/:principal_id": one(async (w) => ({ path: `/v2/principals/${await newAgent(w)}` })),

  "PATCH /v2/entries/:entry_id": {
    requests: async (w) => {
      const file = await newFile(w)
      return [
        { path: `/v2/entries/${file.id}`, body: { metadata: METADATA, occurred_at: AT } },
        { path: `/v2/entries/${file.id}`, body: { metadata_patch: METADATA, memory_exclude: true } },
      ]
    },
  },
  "DELETE /v2/entries/:entry_id": one(async (w) => ({ path: `/v2/entries/${(await newFile(w)).id}` })),
  "POST /v2/entries/:entry_id/purge": one(async (w) => ({ path: `/v2/entries/${(await trashed(w)).id}/purge` })),
  "POST /v2/entries/:entry_id/reprocess": one(async (w) => {
    const file = await newFile(w)
    await endJobs(w)
    return { path: `/v2/entries/${file.id}/reprocess` }
  }),
  "POST /v2/entries/:entry_id/restore": one(async (w) => ({ path: `/v2/entries/${(await trashed(w)).id}/restore` })),
  "POST /v2/entries/:entry_id/revert": one(async (w) => {
    const file = await newFile(w)
    await w.files.write(file.path, "changed")
    return { path: `/v2/entries/${file.id}/revert`, body: { version_id: file.version } }
  }),
  "PATCH /v2/entries/:entry_id/versions/:version_id/message": one(async (w) => {
    const file = await newFile(w)
    return { path: `/v2/entries/${file.id}/versions/${file.version}/message`, body: { message: "note" } }
  }),
  "POST /v2/versions/batch-status": one(async (w) => ({ path: "/v2/versions/batch-status", body: { version_ids: [(await newFile(w)).version] } })),
  "POST /v2/jobs/:job_id/cancel": one(async (w) => {
    const file = await newFile(w)
    const job = (await w.fixture.admin.query<{ id: string }>("SELECT id FROM jobs WHERE entry_id = $1 LIMIT 1", [file.id])).rows[0]
    if (job === undefined) throw new Error("no job")
    return { path: `/v2/jobs/${job.id}/cancel` }
  }),

  "POST /v2/memories": {
    requests: () => Promise.resolve([
      { path: "/v2/memories", body: { scope: "project", space_id: TREE_SPACE, kind: "decision", text: next("remember"), pinned: true, applies_when: ["when"] } },
      { path: "/v2/memories", body: { scope: "account", kind: "preference", text: next("likes") } },
    ]),
  },
  "PATCH /v2/memories/:memory_id": {
    requests: async (w) => [
      { path: await memory(w), body: { pinned: true } },
      { path: `/v2/memories/${(await ok<{ id: string }>(await send(w, "POST", "/v2/memories", { scope: "account", kind: "preference", text: next("likes") }))).id}`, body: { valid_to: "2099-01-01T00:00:00Z" } },
    ],
  },
  "DELETE /v2/memories/:memory_id": one(async (w) => ({ path: await memory(w), query: { mode: "forget" } })),
  "POST /v2/memories/:memory_id/correct": one(async (w) => ({ path: `${await memory(w)}/correct`, body: { text: next("corrected") } })),
  "POST /v2/memories/:memory_id/restore": one(async (w) => {
    const path = await memory(w)
    await ok(await send(w, "DELETE", path))
    return { path: `${path}/restore` }
  }),
  "POST /v2/memories/:memory_id/review": one(async (w) => ({ path: `${await memory(w)}/review`, body: { decision: "confirm" } })),
  "POST /v2/memories/:memory_id/undo": one(async (w) => ({ path: `${await memory(w)}/undo` })),
  // Nothing was noted about the two.
  "POST /v2/memories/:memory_id/conflicts/:other_id": {
    ...one(async (w) => ({ path: `${await memory(w)}/conflicts/${(await memory(w)).split("/").at(-1) ?? ""}`, body: { action: "keep_both" } })), status: 404,
  },
  // The id is looked up and nothing else is read from the request.
  "POST /v2/forget-requests/:request_id/undo": { ...one(() => ({ path: "/v2/forget-requests/fgr_missing/undo" })), status: 404 },
  "POST /v2/memory/dreams/:dream_id/undo": { ...one(() => ({ path: "/v2/memory/dreams/drm_missing/undo", body: {} })), status: 404 },
  "POST /v2/memory/proposals/:proposal_id/approve": { ...one(() => ({ path: "/v2/memory/proposals/mpr_missing/approve", body: {} })), status: 404 },
  "POST /v2/memory/proposals/:proposal_id/reject": { ...one(() => ({ path: "/v2/memory/proposals/mpr_missing/reject", body: {} })), status: 404 },

  "POST /v2/proposals/:proposal_id/approve": one(async (w) => ({ path: `/v2/proposals/${await newProposal(w)}/approve`, body: { message: "fine" } })),
  "POST /v2/proposals/:proposal_id/reject": one(async (w) => ({ path: `/v2/proposals/${await newProposal(w)}/reject`, body: {} })),
  // Only the author can withdraw; the caller is the owner of the Space.
  "POST /v2/proposals/:proposal_id/withdraw": { ...one(async (w) => ({ path: `/v2/proposals/${await newProposal(w)}/withdraw`, body: {} })), status: 403 },

  "POST /v2/retrieval/search": {
    requests: () => Promise.resolve([
      { path: "/v2/retrieval/search", body: { ...RETRIEVAL, query: "first", path: "/scan", limit: 5 } },
      { path: "/v2/retrieval/search", body: { query: "first", as_of: new Date().toISOString() } },
    ]),
  },
  "POST /v2/retrieval/context": one(() => ({ path: "/v2/retrieval/context", body: { ...RETRIEVAL, task: "first", budget_tokens: 1000, have_memory_etag: "etag" } })),
  // The fixture has no answer model.
  "POST /v2/retrieval/answer": { ...one(() => ({
    path: "/v2/retrieval/answer",
    body: { ...RETRIEVAL, question: "first", history: [{ role: "user", content: "before" }], output_language: "en" },
  })), status: 503 },
  "POST /v2/retrieval/context/:pack_id/feedback": one(async (w) => {
    const pack = await ok<{ pack_id: string }>(await send(w, "POST", "/v2/retrieval/context", { task: "first" }))
    return { path: `/v2/retrieval/context/${pack.pack_id}/feedback`, body: { used_citation_ids: ["c1"] } }
  }),

  "POST /v2/spaces": one(() => ({ path: "/v2/spaces", body: { name: next("space"), description: "d", external_id: next("ext") } })),
  "PUT /v2/spaces/:space_id": one(() => ({ path: `/v2/spaces/ext:${next("ext")}`, body: { name: next("space"), description: "d" } })),
  "PATCH /v2/spaces/:space_id": one(async (w) => ({
    path: `/v2/spaces/${(await newSpace(w)).id}`,
    body: {
      name: "renamed", description: "d", external_id: next("ext"),
      extraction: { instructions: "i", types: [{ name: "person", description: "d", attributes: [{ name: "role", type: "string", description: "d", enum: ["a"] }] }] },
    },
  })),
  "DELETE /v2/spaces/:space_id": one(async (w) => {
    const space = await newSpace(w)
    return { path: `/v2/spaces/${space.id}`, query: { confirm_name: space.name } }
  }),
  "POST /v2/spaces/:space_id/transfer": one(async (w) => ({ path: `/v2/spaces/${(await newSpace(w)).id}/transfer`, body: { actor_id: "principal-carol" } })),
  "PUT /v2/spaces/:space_id/members/:principal_id": one(() => ({
    path: `${SPACE}/members/principal-reader`, body: { role: "editor", write_root: "/scan", read_root: "/scan" },
  })),
  "DELETE /v2/spaces/:space_id/members/:principal_id": one(async (w) => {
    await ok(await send(w, "PUT", `${SPACE}/members/principal-reader`, { role: "viewer" }))
    return { path: `${SPACE}/members/principal-reader` }
  }),
  "PATCH /v2/spaces/:space_id/memory/settings": one(() => ({ path: `${SPACE}/memory/settings`, body: { dormancy: "report" } })),
  "POST /v2/spaces/:space_id/memory/dreams": one(async (w) => (await endJobs(w), { path: `${SPACE}/memory/dreams`, body: { scope: "project" } })),
  "POST /v2/spaces/:space_id/memory/graph": {
    requests: async (w) => [
      { path: `${SPACE}/memory/graph`, body: { start: { memory_ids: [(await memory(w)).slice("/v2/memories/".length)] }, depth: 1, max_nodes: 10 } },
      { path: `${SPACE}/memory/graph`, body: { start: { entity: "someone" } } },
    ],
  },
  // The entry is a note without a table.
  "POST /v2/spaces/:space_id/knowledge/tables/:entry_id/aggregate": { ...one(async (w) => {
    const file = await newFile(w)
    return {
      path: `${SPACE}/knowledge/tables/${file.id}/aggregate`,
      body: { version_id: file.version, sheet: "s", op: "sum", column: "c", filter: [{ column: "c", equals: ["1"] }], date: { column: "d", year: 2026, month: 1, day: 2 }, group_by: "g" },
    }
  }), status: 404 },
  "POST /v2/spaces/:space_id/tasks": one(() => ({
    path: `${SPACE}/tasks`,
    body: {
      trace: {
        prompt: "p", started_at: AT, ended_at: "2026-01-02T03:05:05Z", client: "cli",
        tool_calls: [{ tool: "Bash", kind: "run", command: "ls", ok: true, exit_code: 0 }, { tool: "Read", kind: "read", path: "a.ts", ok: true }],
        verify: { command: "ls", exit_code: 0 }, outcome: { status: "succeeded", verified_by: "human" },
      },
      task_kind: "fix", tags: ["t"], project_root: "/scan",
    },
  })),

  "PUT /v2/spaces/:space_id/files": one(() => ({
    path: FILES,
    query: { path: `/scan/${next("put")}.md`, session_id: "s", occurred_at: AT, metadata: JSON.stringify(METADATA), message: "m" },
    headers: { "content-type": "text/markdown" }, body: "text",
  })),
  "PATCH /v2/spaces/:space_id/files": one(async (w) => ({
    path: FILES, query: { path: (await newFile(w)).path, session_id: "s", message: "m" }, body: { edits: [{ old_text: "first", new_text: "1st" }] },
  })),
  "DELETE /v2/spaces/:space_id/files": one(async (w) => ({ path: FILES, query: { path: (await newFile(w)).path } })),
  "POST /v2/spaces/:space_id/files/batch": one(async (w) => ({
    path: `${FILES}/batch`,
    body: {
      items: [
        { op: "put", path: `/scan/${next("batch")}.md`, content: "text", media_type: "text/markdown", occurred_at: AT, metadata: METADATA },
        { op: "delete", path: (await newFile(w)).path },
      ],
      session_id: "s",
    },
  })),
  "POST /v2/spaces/:space_id/files/revert": one(async (w) => {
    const file = await newFile(w)
    await w.files.write(file.path, "changed")
    return { path: `${FILES}/revert`, query: { path: file.path }, body: { version_id: file.version } }
  }),
  "POST /v2/spaces/:space_id/tree/operations": {
    requests: async (w) => {
      const [moved, copied, deleted] = [await newFile(w), await newFile(w), await newFile(w)]
      const batch = await deleteBatch(w, deleted)
      const path = `${SPACE}/tree/operations`
      return [
        { path, body: { operations: [{ op: "mkdir", path: `/scan/${next("dir")}` }] } },
        { path, body: { operations: [{ op: "move", from: moved.path, to: `/scan/${next("moved")}.md` }] } },
        { path, body: { operations: [{ op: "copy", from: copied.path, to: `/scan/${next("copied")}.md` }] } },
        { path, body: { operations: [{ op: "restore", delete_batch_id: batch }] } },
        { path, body: { operations: [{ op: "delete", path: (await newFile(w)).path }] } },
      ]
    },
  },
  "POST /v2/spaces/:space_id/trash/purge": one(async (w) => {
    return { path: `${SPACE}/trash/purge`, body: { delete_batch_id: await deleteBatch(w, await newFile(w)) } }
  }),
  "POST /v2/spaces/:space_id/ingest": {
    requests: () => {
      const path = `${SPACE}/ingest`
      return Promise.resolve([
        { path, body: { kind: "text", text: next("text"), title: "t", occurred_at: AT, metadata: METADATA } },
        { path, body: { kind: "url", url: "https://example.com/a", title: "t", occurred_at: AT, metadata: METADATA } },
        { path, body: {
          kind: "conversation", session_id: next("session"), title: "t", metadata: METADATA, memory_instructions: "m", memory_output_language: "en",
          messages: [
            { role: "user", content: "hello there", name: "n", timestamp: AT },
            { role: "assistant", content: [{ type: "text", text: "hi" }], tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: "{}" } }] },
            { role: "tool", content: "done", tool_call_id: "c", timestamp: 1_767_323_045_000 },
          ],
        } },
      ])
    },
  },
  "POST /v2/spaces/:space_id/snapshots": one(() => ({ path: `${SPACE}/snapshots`, body: { name: next("snap") } })),
  "DELETE /v2/snapshots/:snapshot_id": one(async (w) => ({
    path: `/v2/snapshots/${(await ok<{ id: string }>(await send(w, "POST", `${SPACE}/snapshots`, { name: next("snap") }), 201)).id}`,
  })),
  "POST /v2/spaces/:space_id/exports": one(async (w) => (await endJobs(w), { path: `${SPACE}/exports`, body: { path: "/scan", format: "tar" } })),
  // The entry exists and is not an archive.
  "POST /v2/spaces/:space_id/imports": { ...one(async (w) => ({ path: `${SPACE}/imports`, body: { source_entry_id: (await newFile(w)).id, path: "/scan/in", on_conflict: "skip" } })), status: 422 },

  "POST /v2/spaces/:space_id/webhooks": one(async (w) => (await removeWebhooks(w), { path: `${SPACE}/webhooks`, body: { url: "https://hooks.example.com/in", ops: ["create"], description: "d" } })),
  "PATCH /v2/webhooks/:webhook_id": one(async (w) => ({ path: `/v2/webhooks/${await newWebhook(w)}`, body: { url: "https://hooks.example.com/b", description: "d" } })),
  "DELETE /v2/webhooks/:webhook_id": one(async (w) => ({ path: `/v2/webhooks/${await newWebhook(w)}` })),
  "POST /v2/webhooks/:webhook_id/rotate-secret": one(async (w) => ({ path: `/v2/webhooks/${await newWebhook(w)}/rotate-secret` })),

  "POST /v2/spaces/:space_id/branches": one(() => ({ path: `${SPACE}/branches`, body: { name: next("branch"), ttl_days: 3 } })),
  "PATCH /v2/spaces/:space_id/branches/:branch_id": one(async (w) => ({ path: `${SPACE}/branches/${await newBranch(w)}`, body: { name: next("branch"), ttl_days: 3 } })),
  "DELETE /v2/spaces/:space_id/branches/:branch_id": one(async (w) => ({ path: `${SPACE}/branches/${await newBranch(w)}` })),
  "POST /v2/spaces/:space_id/branches/:branch_id/checkpoints": one(async (w) => ({
    path: `${SPACE}/branches/${await newBranch(w)}/checkpoints`, body: { name: next("point"), git: { head: "main" } },
  })),
  "POST /v2/spaces/:space_id/branches/:branch_id/rollback": one(async (w) => {
    const branch = await newBranch(w)
    return { path: `${SPACE}/branches/${branch}/rollback`, body: { checkpoint_id: (await w.branches.checkpoint(branch, next("point"))).id } }
  }),
  "POST /v2/spaces/:space_id/branches/:branch_id/merge": one(async (w) => {
    const branch = await newBranch(w)
    const path = `/scan/${next("merged")}.md`
    await w.branches.write(branch, path, "text")
    return { path: `${SPACE}/branches/${branch}/merge`, headers: { "idempotency-key": next("merge") }, body: { message: "m", paths: [path], on_conflict: "abort" } }
  }),
  "PUT /v2/spaces/:space_id/branches/:branch_id/objects/:sha256": one(async (w) => ({
    path: `${SPACE}/branches/${await newBranch(w)}/objects/${createHash("sha256").update("text").digest("hex")}`,
    headers: { "content-type": "application/octet-stream" }, body: "text",
  })),

  "POST /v2/spaces/:space_id/uploads": one(() => ({
    path: `${SPACE}/uploads`,
    body: { path: `/scan/${next("big")}.pdf`, size: BIG.byteLength, media_type: "application/pdf", checksum_sha256: checksum(BIG) },
  })),
  "POST /v2/uploads/:upload_id/parts": one(async (w) => ({ path: `/v2/uploads/${(await newUpload(w)).id}/parts`, body: { part_numbers: [1] } })),
  "POST /v2/uploads/:upload_id/complete": one(async (w) => {
    const upload = await newUpload(w)
    return { path: `/v2/uploads/${upload.id}/complete`, body: { parts: await uploadParts(w, upload), session_id: "s", occurred_at: AT, metadata: METADATA } }
  }),
  "POST /v2/uploads/:upload_id/abort": one(async (w) => ({ path: `/v2/uploads/${(await newUpload(w)).id}/abort` })),
}

/** The query parameters of every read route. `path` is sent with each of the others where the route needs it. */
export const READ_ROUTES: Readonly<Record<string, string>> = {
  "GET /v2/api-keys": "cursor limit",
  "GET /v2/api-keys/:key_id": "",
  "GET /v2/audit/events": "cursor limit space_id key_id actor_id",
  "GET /v2/entries": "cursor limit space_id trashed metadata q state",
  "GET /v2/entries/:entry_id": "",
  "GET /v2/entries/:entry_id/card": "",
  "GET /v2/entries/:entry_id/content": "view version as_of offset max_chars",
  "GET /v2/entries/:entry_id/content-url": "version as_of expires_in",
  "GET /v2/entries/:entry_id/diff": "from to",
  "GET /v2/entries/:entry_id/dossier": "days",
  "GET /v2/entries/:entry_id/lineage": "cursor limit",
  "GET /v2/entries/:entry_id/processing": "include",
  "GET /v2/entries/:entry_id/versions": "cursor limit",
  "GET /v2/entries/:entry_id/versions/:version_id": "",
  "GET /v2/forget-requests": "cursor limit space_id",
  "GET /v2/jobs/:job_id": "",
  "GET /v2/jobs/:job_id/content-url": "expires_in",
  "GET /v2/knowledge/entities/:entity_id": "space_id cursor limit",
  "GET /v2/knowledge/items/:item_id": "view window budget_tokens",
  "GET /v2/limits": "",
  "GET /v2/management-keys": "",
  "GET /v2/memories": "cursor limit scope space_id status kind entry_id q as_of",
  "GET /v2/memories/:memory_id": "as_of",
  "GET /v2/memories/:memory_id/provenance": "",
  "GET /v2/memories/:memory_id/related": "relation direction depth limit include",
  "GET /v2/memory/dreams/:dream_id": "",
  "GET /v2/memory/dreams/:dream_id/actions": "cursor limit",
  "GET /v2/memory/dreams/:dream_id/judgments": "cursor limit",
  "GET /v2/memory/proposals/:proposal_id": "",
  "GET /v2/openapi.yaml": "",
  "GET /v2/principals": "cursor limit",
  "GET /v2/principals/:principal_id": "",
  "GET /v2/proposals/:proposal_id": "",
  "GET /v2/proposals/:proposal_id/diff": "against",
  "GET /v2/queue": "",
  "GET /v2/request-logs": "cursor limit status_class route key_id error_code client auth since until request_id trace_id",
  "GET /v2/request-logs/:log_id": "",
  "GET /v2/retrieval/traces/:trace_id": "",
  "GET /v2/snapshots/:snapshot_id": "",
  "GET /v2/spaces": "cursor limit external_id",
  "GET /v2/spaces/:space_id": "",
  "GET /v2/spaces/:space_id/activity": "days actor_id exclude_actor session_id",
  "GET /v2/spaces/:space_id/branches": "cursor limit",
  "GET /v2/spaces/:space_id/branches/:branch_id": "",
  "GET /v2/spaces/:space_id/branches/:branch_id/checkpoints": "cursor limit",
  "GET /v2/spaces/:space_id/branches/:branch_id/diff": "path cursor limit",
  "GET /v2/spaces/:space_id/branches/:branch_id/objects/:sha256": "",
  "GET /v2/spaces/:space_id/changes": "branch cursor limit ops actor_id exclude_actor session_id connection_id",
  "GET /v2/spaces/:space_id/files": "path branch snapshot as_of view version offset max_chars",
  "GET /v2/spaces/:space_id/files/card": "path",
  "GET /v2/spaces/:space_id/files/diff": "path from to",
  "GET /v2/spaces/:space_id/files/dossier": "path days",
  "GET /v2/spaces/:space_id/files/lineage": "path cursor limit",
  "GET /v2/spaces/:space_id/files/content-url": "path version snapshot as_of expires_in",
  "GET /v2/spaces/:space_id/files/versions": "path cursor limit",
  "GET /v2/spaces/:space_id/knowledge": "view budget_tokens",
  "GET /v2/spaces/:space_id/knowledge/entities": "cursor limit",
  "GET /v2/spaces/:space_id/knowledge/items": "type q query figures kind topic sort cursor limit budget_tokens",
  "GET /v2/spaces/:space_id/members": "cursor limit",
  "GET /v2/spaces/:space_id/memory/dreams": "cursor limit scope status",
  "GET /v2/spaces/:space_id/memory/proposals": "cursor limit status dream_id",
  "GET /v2/spaces/:space_id/memory/settings": "",
  "GET /v2/spaces/:space_id/processing": "",
  "GET /v2/spaces/:space_id/profile": "scope sections max_tokens include",
  "GET /v2/spaces/:space_id/proposals": "status entry_id author_id cursor limit",
  "GET /v2/spaces/:space_id/snapshots": "cursor limit",
  "GET /v2/spaces/:space_id/tree": "path recursive branch snapshot as_of cursor limit",
  "GET /v2/spaces/:space_id/webhooks": "cursor limit",
  "GET /v2/usage": "cursor limit",
  "GET /v2/usage/history": "group_by days cursor limit",
  "GET /v2/usage/history/export": "group_by days",
  "GET /v2/versions/:version_id/status": "",
  "GET /v2/webhooks/:webhook_id": "",
  "GET /v2/webhooks/:webhook_id/deliveries": "cursor limit",
  "GET /v2/whoami": "",
}

/** Real ids for the path parameters of the read routes; an id that is not here names nothing. */
export async function readTargets(world: World): Promise<Readonly<Record<string, string>>> {
  const file = await newFile(world)
  const webhook = await newWebhook(world)
  return {
    path: file.path, entry_id: file.id, version_id: file.version, space_id: TREE_SPACE, branch_id: await newBranch(world), webhook_id: webhook,
    key_id: await newKey(world), memory_id: (await memory(world)).slice("/v2/memories/".length), principal_id: "principal-carol",
    proposal_id: await newProposal(world),
  }
}

const DATE_PARAMETERS: ReadonlySet<string> = new Set(["as_of", "since", "until"])
const NUMBER_PARAMETERS: ReadonlySet<string> = new Set(["limit", "offset", "max_chars", "expires_in", "days", "window", "budget_tokens", "depth", "max_tokens"])

/** Cursors in every format a listing uses, with an id that holds NUL and with impossible dates. */
function forgedCursors(): readonly (readonly [string, string])[] {
  const forged: (readonly [string, string])[] = []
  const add = (name: string, text: string): void => {
    forged.push([name, Buffer.from(text).toString("base64url")])
  }
  for (const [name, day, id] of [
    ["NUL in the id", "2026-01-02", "x\0"], ["year 0", "0000-01-01", "x"], ["30 February", "2026-02-30", "x"], ["month 13", "2026-13-01", "x"],
  ] as const) {
    const at = `${day} 03:04:05.678901+00`
    for (const prefix of ["", "whk_", "wha_", "snp_"]) add(`${name}, ${prefix}id after the time`, `${day}T03:04:05.678901Z|${prefix}${id}`)
    add(`${name}, pair`, JSON.stringify([at, id]))
    add(`${name}, object`, JSON.stringify({ at, id }))
    add(`${name}, T in the pair`, JSON.stringify([`${day}T03:04:05.678901Z`, id]))
  }
  add("text after the date", JSON.stringify(["2026-01-02 nonsense", "x"]))
  add("NUL alone", "\0")
  for (const prefix of ["a.", "c.", "s."]) forged.push([`NUL in a name, ${prefix}`, prefix + Buffer.from("a\0").toString("base64url")])
  return forged
}

/** Each parameter alone, so that the refusal of one does not hide another. */
export function* badReads(route: string, token: string, targets: Readonly<Record<string, string>>): Generator<BadRequest> {
  const pattern = route.split(" ")[1] ?? ""
  const path = pattern.replace(/:(\w+)/gu, (_match, name: string) => encodeURIComponent(targets[name] ?? "missing"))
  const names = (READ_ROUTES[route] ?? "").split(" ").filter((name) => name !== "")
  const required = names.includes("path") ? { path: targets["path"] ?? "" } : {}
  const request = { path, query: required }
  yield* badRequests("GET", pattern, token, request)
  for (const name of names) {
    if (name === "path") continue
    const send = (label: string, raw: string): BadRequest => ({ label: `query ${name}: ${label}`, ...build("GET", token, request, { [name]: raw }) })
    for (const [label, raw] of RAW_TEXT) yield send(label, `a${raw}`)
    if (DATE_PARAMETERS.has(name)) for (const bad of IMPOSSIBLE_DATES) yield send(bad, encodeURIComponent(bad))
    if (NUMBER_PARAMETERS.has(name)) for (const bad of NUMBERS) yield send(String(bad), encodeURIComponent(String(bad)))
    if (name === "cursor") for (const [label, cursor] of forgedCursors()) yield send(label, cursor)
    if (name === "metadata") for (const [label, bad] of badJson(METADATA, name)) yield send(label, encodeURIComponent(JSON.stringify(bad)))
  }
}

/** Text that PostgreSQL can compress is far below its index limits, so the long values must not repeat. */
export function longText(length: number): string {
  let text = ""
  for (let index = 0; text.length < length; index += 1) text += createHash("sha256").update(String(index)).digest("hex")
  return text.slice(0, length)
}

/** The same in characters of three bytes each: a limit counted in characters lets three times as many bytes through. */
function longHan(length: number): string {
  const seed = longText(length * 4)
  let text = ""
  for (let index = 0; index < length; index += 1) text += String.fromCharCode(0x4e00 + (Number.parseInt(seed.slice(index * 4, index * 4 + 4), 16) % 0x5000))
  return text
}

/** A path at the length limit whose segments are each short enough. */
const DEEP_PATH = `${longText(3_800).replace(/.{100}/gu, "$&/")}end.md`

const LONG_TEXT: readonly (readonly [string, string])[] = [
  ["10,000 characters", longText(10_000)], ["200 Han characters", longHan(200)],
  ["1,000 Han characters", longHan(1_000)], ["a deep path", `/${DEEP_PATH}`],
]

/** Percent-encoded: a query string or a path can carry bytes that are not UTF-8. */
const RAW_TEXT: readonly (readonly [string, string])[] = [
  ["NUL", "%00"], ["surrogate", "%ED%A0%80"], ["not UTF-8", "%FF%FE"],
  ...LONG_TEXT.map(([name, text]) => [name, encodeURIComponent(text)] as const),
]
const JSON_TEXT: readonly (readonly [string, string])[] = [
  ["NUL", "\u0000"], ["surrogate", "\ud800"], ...LONG_TEXT,
]
export const IMPOSSIBLE_DATES = [
  "0000-01-01T00:00:00Z", "0001-01-01T00:00:00+08:00", "9999-12-31T23:59:59-08:00", "2026-02-30T00:00:00Z", "+275760-09-13T00:00:00Z",
  "2026-01-01T00:00:00+23:59", "2026-01-01T24:00:00Z", "infinity",
] as const
const NUMBERS = [-1, 0, 1.5, 2 ** 31, 2 ** 53, 2 ** 63, 1e20, 1e308] as const

const isDate = (value: string): boolean => /^\d{4}-\d\d-\d\dT/u.test(value)

/** Every copy of `value` with one string or number replaced, or one key of a free-form object changed. */
function* badJson(value: unknown, at = "body"): Generator<readonly [string, unknown]> {
  if (typeof value === "string") {
    for (const [name, bad] of JSON_TEXT) yield [`${at}: ${name}`, value + bad]
    if (isDate(value)) for (const bad of IMPOSSIBLE_DATES) yield [`${at}: ${bad}`, bad]
  } else if (typeof value === "number") {
    for (const bad of NUMBERS) yield [`${at}: ${String(bad)}`, bad]
  } else if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      for (const [label, bad] of badJson(item, `${at}.${String(index)}`)) yield [label, value.map((old: unknown, place) => (place === index ? bad : old))]
    }
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      for (const [label, bad] of badJson(item, `${at}.${key}`)) yield [label, { ...value, [key]: bad }]
    }
    if (/(?:metadata\w*|git)$/u.test(at)) for (const [name, bad] of JSON_TEXT) yield [`${at} key: ${name}`, { ...value, [`k${bad}`]: "v" }]
  }
}

export type BadRequest = { readonly label: string; readonly url: string; readonly init: RequestInit }

function build(method: string, token: string, request: RouteRequest, rawQuery: Readonly<Record<string, string>> = {}): Omit<BadRequest, "label"> {
  const query = [
    ...Object.entries(request.query ?? {}).filter(([name]) => rawQuery[name] === undefined).map(([name, value]) => `${name}=${encodeURIComponent(value)}`),
    ...Object.entries(rawQuery).map(([name, value]) => `${name}=${value}`),
  ].join("&")
  return {
    url: query === "" ? request.path : `${request.path}?${query}`,
    init: {
      method, headers: keyHeaders(token, { accept: "application/json, text/event-stream", ...request.headers }),
      ...(request.body === undefined ? {} : { body: typeof request.body === "string" ? request.body : JSON.stringify(request.body) }),
    },
  }
}

export function validRequest(method: string, token: string, request: RouteRequest): Omit<BadRequest, "label"> {
  return build(method, token, request)
}

/** `route` is the pattern (`/v2/spaces/:space_id`), which says which segments of the path are parameters. */
export function* badRequests(method: string, route: string, token: string, request: RouteRequest): Generator<BadRequest> {
  const pattern = route.split("/")
  const segments = request.path.split("/")
  for (const [index, segment] of pattern.entries()) {
    if (!segment.startsWith(":")) continue
    for (const [name, bad] of RAW_TEXT) {
      const path = segments.map((old, place) => (place === index ? old + bad : old)).join("/")
      yield { label: `path ${segment}: ${name}`, ...build(method, token, { ...request, path }) }
    }
  }
  for (const [name, value] of Object.entries(request.query ?? {})) {
    for (const [kind, bad] of RAW_TEXT) yield { label: `query ${name}: ${kind}`, ...build(method, token, request, { [name]: encodeURIComponent(value) + bad }) }
    if (isDate(value)) {
      for (const bad of IMPOSSIBLE_DATES) yield { label: `query ${name}: ${bad}`, ...build(method, token, request, { [name]: encodeURIComponent(bad) }) }
    }
    if (/^\d+$/u.test(value)) {
      for (const bad of NUMBERS) yield { label: `query ${name}: ${String(bad)}`, ...build(method, token, request, { [name]: encodeURIComponent(String(bad)) }) }
    }
    if (value.startsWith("{")) {
      for (const [label, bad] of badJson(JSON.parse(value), "metadata")) {
        yield { label: `query ${name}: ${label}`, ...build(method, token, request, { [name]: encodeURIComponent(JSON.stringify(bad)) }) }
      }
    }
  }
  // A header cannot carry NUL or anything outside Latin-1, so only the length is left.
  for (const name of ["idempotency-key", "if-match", "if-none-match", "prefer"]) {
    yield { label: `header ${name}: 3,000 characters`, ...build(method, token, { ...request, headers: { ...request.headers, [name]: `"${longText(3_000)}"` } }) }
  }
  if (request.body !== undefined && typeof request.body !== "string") {
    for (const [label, body] of badJson(request.body)) yield { label, ...build(method, token, { ...request, body }) }
  }
}

type Schema = {
  readonly type?: string | readonly string[]; readonly format?: string; readonly properties?: Readonly<Record<string, Schema>>; readonly items?: Schema
  readonly enum?: readonly unknown[]; readonly const?: unknown; readonly required?: readonly string[]
  readonly anyOf?: readonly Schema[]; readonly oneOf?: readonly Schema[]
}
export type Tool = { readonly name: string; readonly inputSchema: Schema }

/** A value the schema of a tool argument allows, with every optional part filled in. */
function sample(schema: Schema, name: string, targets: Readonly<Record<string, string>>, depth = 0): unknown {
  if (schema.const !== undefined) return schema.const
  if (schema.enum !== undefined) return schema.enum[0]
  const variant = schema.anyOf?.[0] ?? schema.oneOf?.[0]
  if (variant !== undefined && schema.properties === undefined) return sample(variant, name, targets, depth)
  const type = typeof schema.type === "string" ? schema.type : schema.type?.[0]
  if (type === "array") return [sample(schema.items ?? {}, name, targets, depth + 1)]
  if (type === "integer" || type === "number") return 1
  if (type === "boolean") return true
  if (type === "object" || schema.properties !== undefined) {
    return Object.fromEntries(Object.entries(schema.properties ?? {}).filter(() => depth < 5).map(([key, item]) => [key, sample(item, key, targets, depth + 1)]))
  }
  if (schema.format === "date-time" || /(?:_at|as_of|timestamp|occurred_\w+|valid_\w+|reference_time)$/u.test(name)) return AT
  return targets[name] ?? "text"
}

/** Calls of one tool: each argument alone beside the required ones, with one of its values replaced. */
export function* badCalls(tool: Tool, targets: Readonly<Record<string, string>>): Generator<{ readonly label: string; readonly args: Json }> {
  const properties = Object.entries(tool.inputSchema.properties ?? {})
  const required = Object.fromEntries(properties.filter(([name]) => tool.inputSchema.required?.includes(name)).map(([name, schema]) => [name, sample(schema, name, targets)]))
  for (const [name, schema] of properties) {
    for (const [label, bad] of badJson(sample(schema, name, targets), name)) yield { label: `${tool.name} ${label}`, args: { ...required, [name]: bad } }
  }
}
