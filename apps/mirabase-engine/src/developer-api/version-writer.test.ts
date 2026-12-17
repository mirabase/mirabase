import { afterAll, beforeAll, describe, expect, test } from "vitest"

import { cloudHeaders } from "../cloud-api/test-fixture.js"
import { keyHeaders } from "./api-key-test-support.js"
import { fileUrl, type FileWriteBody } from "./file-test-support.js"
import { failure, ok, openProposalWorld, send, SPACE, type ProposalWorld } from "./proposal-test-support.js"

// Who wrote each version, on what base, and what changed: the writer columns of `versions` (migration
// `version-writer`), filled from the request on every write path, and read back on the versions list, the write receipt
// and the lean MCP tools. Alice owns the Space and is a tenant admin; reader is a viewer.

type WrittenBy = { readonly writer_name: string | null; readonly connection_id?: string; readonly key_id?: string; readonly client?: string; readonly client_name?: string; readonly client_version?: string }
type Edit = { readonly kind: string; readonly lines_added?: number; readonly lines_removed?: number; readonly size_bytes?: number; readonly previous_size_bytes?: number; readonly bytes_changed?: number; readonly edits?: number }
type Version = { readonly id: string; readonly message?: string; readonly written_by: WrittenBy | null; readonly base_version_id?: string; readonly stale_base?: true; readonly edit?: Edit }
type Receipt = FileWriteBody & { readonly written_by?: WrittenBy | null; readonly base_version_id?: string; readonly stale_base?: true; readonly edit?: Edit }
type Row = { readonly principal_id: string | null; readonly connection_id: string | null; readonly writer_name: string | null; readonly key_id: string | null; readonly client_name: string | null; readonly base_version_id: string | null; readonly message: string | null; readonly message_by: string | null }

let world: ProposalWorld

beforeAll(async () => {
  world = await openProposalWorld()
  // The display name of a connection is the name of its key, frozen into each version it writes.
  await world.fixture.admin.query("UPDATE api_keys SET name = 'Claude' WHERE id = $1", [world.owner.id])
}, 120_000)

afterAll(async () => { await world.fixture.close() })

async function row(versionId: string): Promise<Row> {
  const found = (await world.fixture.admin.query<Row>(
    "SELECT principal_id, connection_id, writer_name, key_id, client_name, base_version_id, message, message_by FROM versions WHERE id = $1", [versionId],
  )).rows[0]
  if (found === undefined) throw new Error(`no version ${versionId}`)
  return found
}

function put(path: string, body: string, query = "", headers: Readonly<Record<string, string>> = {}, token = world.owner.token): Promise<Response> {
  return Promise.resolve(world.app.request(fileUrl(path, query), { method: "PUT", headers: keyHeaders(token, { "content-type": "text/markdown", ...headers }), body }))
}

function patch(path: string, edits: readonly Record<string, unknown>[], query = ""): Promise<Response> {
  return Promise.resolve(world.app.request(fileUrl(path, query), { method: "PATCH", headers: keyHeaders(world.owner.token), body: JSON.stringify({ edits }) }))
}

async function versions(path: string, token = world.owner.token): Promise<readonly Version[]> {
  return (await ok<{ data: readonly Version[] }>(await send(world, "GET", `${SPACE}/files/versions?path=${encodeURIComponent(path)}&limit=50`, undefined, token))).data
}

async function lean(name: string, args: Record<string, unknown>, headers: Readonly<Record<string, string>> = {}): Promise<{ readonly text: string; readonly structured: Record<string, unknown> }> {
  const response = await world.app.request("/mcp/lean", {
    method: "POST", headers: keyHeaders(world.owner.token, { "mcp-protocol-version": "2025-11-25", ...headers }),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { space: "col-default-alice", ...args } } }),
  })
  const result = (await response.json() as { result: { isError?: boolean; content: { text: string }[]; structuredContent: Record<string, unknown> } }).result
  expect(result.isError, result.content[0]?.text).toBeFalsy()
  return { text: result.content[0]?.text ?? "", structured: result.structuredContent }
}

describe("every write path records the writer", () => {
  test("PUT, PATCH, ingest, a tree copy and an MCP save store principal, connection and name; a session stores its MCP client name", async () => {
    const created = await ok<Receipt>(await put("/w/plan.md", "one\n"), 201)
    const patched = await ok<Receipt>(await patch("/w/plan.md", [{ old_text: "one", new_text: "two" }]))
    const ingested = await ok<{ version_id: string }>(await send(world, "POST", `${SPACE}/ingest`, { kind: "text", text: "a note to keep" }))
    await ok(await send(world, "POST", `${SPACE}/tree/operations`, { operations: [{ op: "copy", from: "/w/plan.md", to: "/w/copy.md" }] }))
    const copied = (await versions("/w/copy.md"))[0]?.id ?? ""
    const saved = await lean("mira_save", { kind: "file", path: "/w/mcp.md", content: "from mcp\n" }, { "mcp-session-id": `ms1_${"a".repeat(24)}_claude-ai_1.2.0` })
    const keyed = { principal_id: "principal-alice", connection_id: world.owner.id, writer_name: "Claude", key_id: world.owner.id }
    for (const id of [created.version_id, patched.version_id, ingested.version_id, copied]) expect(await row(id), id).toMatchObject(keyed)
    expect(await row(String(saved.structured["version_id"]))).toMatchObject({ ...keyed, client_name: "claude-ai" })

    // No key: a person in a session through MCP. The principal is recorded and the name is the MCP client's.
    const session = await world.app.request(fileUrl("/w/session.md"), {
      method: "PUT", body: "by session\n",
      headers: { ...cloudHeaders("alice"), "content-type": "text/markdown", "x-mirabase-via": "mcp", "mcp-session-id": `ms1_${"b".repeat(24)}_cursor_0.9` },
    })
    const bySession = await ok<Receipt>(session, 201)
    expect(await row(bySession.version_id)).toMatchObject({ principal_id: "principal-alice", connection_id: null, key_id: null, writer_name: "cursor" })
  })
})

describe("the versions list says who wrote each version", () => {
  test("a reader of the Space sees the writer's name; the key and client version only an admin; old versions read as not recorded", async () => {
    const first = await ok<Receipt>(await put("/r/doc.md", "v1\n"), 201)
    await ok<Receipt>(await put("/r/doc.md", "v2\n", "", { "user-agent": "curl/8.7.1" }))
    // A version written before writers were recorded: the columns are NULL and stay so.
    await world.fixture.admin.query("UPDATE versions SET principal_id = NULL, connection_id = NULL, writer_name = NULL WHERE id = $1", [first.version_id])

    const asReader = await versions("/r/doc.md", world.viewer.token)
    expect(asReader.map((version) => version.written_by)).toEqual([{ writer_name: "Claude" }, null])
    const asAdmin = await versions("/r/doc.md")
    expect(asAdmin[0]?.written_by).toEqual({ writer_name: "Claude", connection_id: world.owner.id, key_id: world.owner.id, client: "curl", client_version: "8.7.1" })
    expect(asAdmin[1]?.written_by).toBeNull()
    // The name was frozen when the version was written: renaming the key later does not rewrite history.
    await world.fixture.admin.query("UPDATE api_keys SET name = 'Renamed' WHERE id = $1", [world.owner.id])
    try {
      expect((await versions("/r/doc.md", world.viewer.token))[0]?.written_by).toEqual({ writer_name: "Claude" })
    } finally {
      await world.fixture.admin.query("UPDATE api_keys SET name = 'Claude' WHERE id = $1", [world.owner.id])
    }
  })
})

describe("a change message", () => {
  test("PUT and PATCH take a trimmed message of at most 120 characters, stored as the agent's; a longer one is refused", async () => {
    const written = await ok<Receipt>(await put("/m/a.md", "x\n", "&message=%20Move%20the%20launch%20%20"), 201)
    expect(await row(written.version_id)).toMatchObject({ message: "Move the launch", message_by: "agent" })
    const patched = await ok<Receipt>(await patch("/m/a.md", [{ old_text: "x", new_text: "y" }], "&message=Rename%20x"))
    expect((await versions("/m/a.md")).map((version) => version.message)).toEqual(["Rename x", "Move the launch"])
    expect(await row(patched.version_id)).toMatchObject({ message: "Rename x", message_by: "agent" })

    const tooLong = await failure(await put("/m/a.md", "z\n", `&message=${"m".repeat(121)}`))
    expect(tooLong).toMatchObject({ status: 422, code: "validation_error", field: "message" })
    // An unchanged file writes no version, so its message is not stored anywhere.
    const same = await ok<Receipt>(await put("/m/a.md", "y\n", "&message=noop"))
    expect(same.version_created).toBe(false)
  })
})

describe("the base version", () => {
  test("If-Match is recorded as the base; a stale base_version_id is written anyway and flagged on the receipt and the list", async () => {
    const v1 = await ok<Receipt>(await put("/b/a.md", "one\n"), 201)
    const v2 = await ok<Receipt>(await put("/b/a.md", "two\n", "", { "if-match": `"${v1.version_id}"` }))
    expect(v2).toMatchObject({ previous_version_id: v1.version_id, base_version_id: v1.version_id })
    expect(v2).not.toHaveProperty("stale_base")
    expect(await row(v2.version_id)).toMatchObject({ base_version_id: v1.version_id })

    // The writer read v1, someone wrote v2 since: not refused (If-Match would be), but recorded as an older base.
    const v3 = await ok<Receipt>(await put("/b/a.md", "three\n", `&base_version_id=${v1.version_id}`))
    expect(v3).toMatchObject({ previous_version_id: v2.version_id, base_version_id: v1.version_id, stale_base: true })
    const listed = await versions("/b/a.md", world.viewer.token)
    expect(listed[0]).toMatchObject({ id: v3.version_id, base_version_id: v1.version_id, stale_base: true })
    expect(listed[1]).toMatchObject({ id: v2.version_id, base_version_id: v1.version_id })
    expect(listed[1]).not.toHaveProperty("stale_base")
    expect(listed[2]).not.toHaveProperty("base_version_id")

    const both = await failure(await put("/b/a.md", "four\n", `&base_version_id=${v1.version_id}`, { "if-match": `"${v3.version_id}"` }))
    expect(both).toMatchObject({ status: 422, code: "validation_error", field: "base_version_id" })
  })
})

describe("diff stats on every new version", () => {
  test("text: lines added and removed on create, rewrite and patch; the receipt and the list agree; binary keeps sizes", async () => {
    const created = await ok<Receipt>(await put("/d/plan.md", "# Plan\n\nShip on Friday.\nRollback is ready.\n"), 201)
    expect(created.edit).toMatchObject({ kind: "create", lines_added: 4, lines_removed: 0 })
    const rewritten = await ok<Receipt>(await put("/d/plan.md", "# Plan\n\nShip on Monday.\nRollback is ready.\nOn call: Ana.\n"))
    expect(rewritten.edit).toMatchObject({ kind: "rewrite", lines_added: 2, lines_removed: 1 })
    const patched = await ok<Receipt>(await patch("/d/plan.md", [{ old_text: "On call: Ana.\n", new_text: "" }]))
    expect(patched.edit).toMatchObject({ kind: "patch", edits: 1, lines_added: 0, lines_removed: 1 })
    const listed = new Map((await versions("/d/plan.md")).map((version) => [version.id, version.edit]))
    for (const receipt of [created, rewritten, patched]) expect(listed.get(receipt.version_id)).toEqual(receipt.edit)

    await ok(await put("/d/blob.bin", "\u0000\u0001\u0002", "", { "content-type": "application/octet-stream" }), 201)
    const binary = await ok<Receipt>(await put("/d/blob.bin", "\u0000\u0001\u0002\u0003", "", { "content-type": "application/octet-stream" }))
    expect(binary.edit).toEqual({ kind: "rewrite", size_bytes: 4, previous_size_bytes: 3 })
  })
})

describe("the lean MCP tools", () => {
  test("mira_save says the version, what it replaced, the base, +a/-b and the writer; mira_history lists the writer per version", async () => {
    const first = await lean("mira_save", { kind: "file", path: "/l/notes.md", content: "alpha\nbeta\n" })
    const v1 = String(first.structured["version_id"])
    const second = await lean("mira_save", { kind: "file", path: "/l/notes.md", content: "alpha\ngamma\n", if_match: v1, message: "Replace beta" })
    const v2 = String(second.structured["version_id"])
    expect(second.text).toContain(`version ${v2}, replacing ${v1}, based on ${v1}, +1/-1 lines, written by Claude`)
    expect(second.structured).toMatchObject({ previous_version_id: v1, base_version_id: v1, written_by: { writer_name: "Claude" }, edit: { lines_added: 1, lines_removed: 1 } })

    const stale = await lean("mira_save", { kind: "file", path: "/l/notes.md", content: "delta\n", base_version_id: v1 })
    expect(stale.structured).toMatchObject({ base_version_id: v1, stale_base: true, previous_version_id: v2 })
    expect(stale.text).toContain(`${v1} was not the latest version: this save replaced ${v2}, which you had not read.`)

    const history = await lean("mira_history", { path: "/l/notes.md" })
    const lines = history.text.split("\n")
    expect(lines.find((line) => line.startsWith(`- ${v2} `))).toMatch(/ by Claude, \+1\/-1 lines, based on ver_\w+: Replace beta$/u)
    expect(lines.find((line) => line.startsWith(`- ${String(stale.structured["version_id"])} `))).toContain(`based on ${v1}, an older version`)
  })
})
