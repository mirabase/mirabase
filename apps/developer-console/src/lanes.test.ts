// The lanes of the Agents page (pages/agents/lanes.ts): which folders get one, what an agent may do in each, whose a
// change is, what its last action was and when two agents met on a file.
import assert from "node:assert/strict"
import { test } from "node:test"

import type { AccessKey, SpaceMember } from "./access-api.ts"
import type { Space, SpaceActivity, SpaceChange } from "./api.ts"
import type { RequestLog } from "./observe/types.ts"
import type { AgentSource, AgentSourcesRead } from "./pages/agents/contract.ts"
import { changesOf, follow, foldersOf, laneLevel, laneOfPath, lastOf, meetingOf, reachIn, REST, rowsIn, topFolder, type Change, type Folders } from "./pages/agents/lanes.ts"

const NOW = Date.parse("2026-12-24T12:00:00Z")
const at = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString()
const dir = (name: string) => ({ name, kind: "dir" as const })
const FOLDERS: Folders = { shown: ["eng", "legal"], others: ["product"], more: false, loose: false }
const key = (id: string, change: Partial<AccessKey> = {}): AccessKey => ({
  id, name: id, prefix: `mb_${id}`, capabilities: ["knowledge:read", "knowledge:write"], created_at: at(9000), principal_id: `prn_${id}`, created_by: "prn_me", ...change,
})
const agent = (id: string, change: Partial<AgentSource> = {}, own: Record<string, unknown> = {}): AgentSource => ({
  id: `prn_${id}`, open: "agent", kind: "principal", group: "agent", name: id, status: "active", keys: [key(id)], access: { level: "write", spaces: [{ id: "s1", name: "Docs" }] },
  agent: { id: `prn_${id}`, principal_id: `prn_${id}`, manageable: true, spaces: [], keys: [key(id)], ...own }, ...change,
} as unknown as AgentSource)
const membersOf = (members: readonly SpaceMember[]) => ({ members: new Map([["s1", members]]) }) as unknown as AgentSourcesRead["read"]
const change = (minutes: number, over: Partial<Change> = {}): Change => ({ op: "update", path: "/eng/a.md", entryId: "e1", at: at(minutes), ...over })
const log = (minutes: number, over: Partial<RequestLog> = {}): RequestLog => ({ id: `r${String(minutes)}`, created_at: at(minutes), method: "POST", route: "POST /v2/retrieval/search", status: 200, key_id: "bot", ...over }) as unknown as RequestLog

test("four folders have a lane, those in use first; all are drawn by name and the rest share one", () => {
  const items = ["b", "a", "d", "c", "f", ".mirabase"].map(dir)
  assert.deepEqual(foldersOf(items, false, []), { shown: ["a", "b", "c", "d"], others: ["f", ".mirabase"], more: false, loose: false })
  const used = foldersOf([...items, { name: "readme.md", kind: "file" as const }], true, ["f", "gone", ".mirabase", "f"])
  assert.deepEqual(used.shown, ["a", "b", "f", ".mirabase"])
  assert.deepEqual([used.others, used.more, used.loose], [["c", "d"], true, true])
  assert.deepEqual(["/eng/x/a.md", "/a.md", "/"].map(topFolder), ["eng", undefined, undefined])
  assert.deepEqual(["/eng/x/a.md", "/product/a.md", "/a.md"].map((path) => laneOfPath(FOLDERS, path)), ["eng", REST, REST])
})

test("a lane says what the agent may do in that folder, never more", () => {
  const levels = (row: AgentSource, read?: AgentSourcesRead["read"], folders = FOLDERS) => {
    const reach = reachIn(row, read, "s1")
    return ["eng", "legal", REST].map((lane) => laneLevel(reach, folders, lane))
  }
  assert.deepEqual(levels(agent("bot")), ["write", "write", "write"])
  assert.deepEqual(levels(agent("bot"), membersOf([{ principal_id: "prn_bot", role: "editor", write_mode: "direct", write_root: "/eng" } as SpaceMember])), ["write", "read", "read"], "it writes in one folder")
  assert.deepEqual(levels(agent("bot"), membersOf([{ principal_id: "prn_bot", role: "editor", write_mode: "direct", read_root: "/legal/2026", write_root: "/legal/2026" } as SpaceMember])), [undefined, "write", undefined], "it reads one folder")
  assert.deepEqual(levels(agent("bot"), membersOf([{ principal_id: "prn_bot", role: "viewer", write_mode: "direct" } as SpaceMember])), ["read", "read", "read"])
  assert.deepEqual(levels(agent("bot", { access: { level: "review", spaces: "all" } })), ["review", "review", "review"])
  assert.deepEqual(levels(agent("bot", {}, { keys: [key("bot", { capabilities: ["knowledge:read"] })] })), ["read", "read", "read"], "its key only reads")
  assert.deepEqual(levels(agent("bot"), undefined, { ...FOLDERS, others: [], loose: true }), ["write", "write", "write"], "files at the top have the last lane")
})

test("who does not reach the Space has no lanes", () => {
  for (const row of [
    agent("bot", { access: { level: "write", spaces: [{ id: "s2" }] } }), agent("bot", { access: { level: "none", spaces: "all" } }), agent("bot", { status: "revoked" }),
    agent("bot", {}, { spaces: [{ id: "s1", issue: "no_role" }] }),
  ]) assert.equal(reachIn(row, undefined, "s1"), undefined)
  assert.equal(laneLevel(undefined, FOLDERS, "eng"), undefined)
})

test("the rows of a Space: what reaches it with its access there; what is not known is kept and marked, what ended stays with its Spaces", () => {
  const rows = [
    agent("bot"), agent("everywhere", { access: { level: "write", spaces: "all" } }), agent("other", { access: { level: "write", spaces: [{ id: "s2" }] } }),
    agent("nowhere", { access: { level: "none", spaces: [] } }),
    agent("ended", { status: "revoked", access: { level: "none", spaces: [{ id: "s1" }] } }), agent("endedOther", { status: "expired", access: { level: "none", spaces: [{ id: "s2" }] } }),
    agent("endedKey", { status: "revoked", access: { level: "none", spaces: [] }, keys: [key("endedKey", { allowed_space_ids: ["s1"] })] }),
    agent("maybe", { access: { level: "write", spaces: [{ id: "s2" }], unread: true } }),
    agent("offer", { found: { host: "cursor", name: "Cursor", status: "pending" } }), agent("connected", { found: { host: "codex", name: "Codex", status: "connected" } }),
  ]
  const read = membersOf([
    { principal_id: "prn_bot", role: "editor", write_mode: "direct", read_root: "/", write_root: "/eng" }, { principal_id: "prn_everywhere", role: "viewer", write_mode: "direct" },
  ] as SpaceMember[])
  const listed = rowsIn(rows, read, "s1")
  assert.deepEqual(listed.map((row) => row.name), ["bot", "everywhere", "ended", "endedKey", "offer"])
  assert.deepEqual(listed[0]?.here, { level: "write", spaces: [{ id: "s1", name: "Docs", writeRoot: "/eng" }] })
  assert.equal(listed[1]?.here.level, "read")
  assert.equal(listed[1]?.access.spaces, "all", "the whole access stays as it is")
  assert.equal(rowsIn(rows, undefined, "s1").find((row) => row.name === "maybe")?.here.unread, true)
})

test("a person's agent reaches no more than the person does now", () => {
  const mine = (level: string) => ({ ...agent("mcp", { kind: "signin", id: "con_1", access: { level, spaces: [{ id: "s1", name: "Docs" }] } as unknown as AgentSource["access"] }), agent: undefined, keys: [], connection: { id: "con_1", principal_id: "prn_me" } }) as unknown as AgentSource
  const other = { principal_id: "prn_owner", role: "owner", write_mode: "direct" } as unknown as SpaceMember
  assert.equal(reachIn(mine("write"), membersOf([other]), "s1"), undefined, "the person was removed from the Space")
  assert.equal(reachIn(agent("bot", {}, { spaces: "all" }), membersOf([other]), "s1"), undefined, "an administrator who is not a member reads nothing there")
  assert.equal(reachIn(mine("write"), undefined, "s1")?.level, "write", "the members were not read and the row is another person's")
  const as = (space: Record<string, unknown>) => ({ principalId: "prn_me", space: { id: "s1", name: "Docs", ...space } as unknown as Space })
  assert.deepEqual(reachIn(mine("write"), undefined, "s1", as({ access_role: "viewer", read_root: "/eng" })), { level: "read", readRoot: "/eng" })
  assert.deepEqual(reachIn(mine("write"), undefined, "s1", as({ access_role: "editor", write_root: "/eng" })), { level: "write", writeRoot: "/eng" })
  assert.equal(reachIn(mine("write"), undefined, "s1", { ...as({ access_role: "viewer" }), principalId: "prn_dana" })?.level, "write", "it says nothing about another person")
})

test("a change belongs to an agent by its own principal, its key or its sign-in; a person's change to nobody", () => {
  const person = agent("me", { kind: "key", id: "me" }, { manageable: false })
  const signIn = { ...agent("mcp", { kind: "signin", id: "con_1" }), agent: undefined, keys: [], connection: { id: "con_1", principal_id: "prn_me" } } as unknown as AgentSource
  const rows = [agent("bot"), person, signIn]
  const activity = { since: at(9000), truncated: false, data: [
    { principal_id: "prn_bot", last_changed_at: at(5), change_count: 2, files: [{ entry_id: "e1", path: "/eng/a.md", op: "update", changed_at: at(5), change_count: 2 }] },
    { principal_id: "prn_me", last_changed_at: at(1), change_count: 1, files: [{ entry_id: "e2", path: "/b.md", op: "create", changed_at: at(1), change_count: 1 }] },
  ] } as SpaceActivity
  const read = changesOf(activity, rows)
  assert.deepEqual([...read], [["prn_bot", change(5)]])
  assert.equal(changesOf(undefined, rows).size, 0, "a console that may not read it")
  const event = (over: Partial<SpaceChange>): SpaceChange => ({ op: "create", entry_id: "e9", path: "/legal/n.md", created_at: at(0), ...over })
  const next = follow(read, [event({ actor_principal_id: "prn_bot" }), event({ actor_principal_id: "prn_me", written_by: { connection_id: "con_1" } })], rows)
  assert.deepEqual([...next.entries()].map(([id, item]) => [id, item.path]), [["prn_bot", "/legal/n.md"], ["con_1", "/legal/n.md"]])
  assert.equal(follow(read, [event({ actor_principal_id: "prn_me" })], rows), read, "a person's own change moves nothing")
  assert.equal(follow(read, [event({ actor_principal_id: "prn_bot", created_at: at(60) })], rows), read, "an older one that comes late neither")
  assert.equal(follow(read, [event({ actor_principal_id: "prn_bot", op: "processed" })], rows), read)
})

test("the last action is the change, or a request after it; a write that came too late is said as such", () => {
  const bot = agent("bot")
  assert.equal(lastOf(bot, change(5), [log(9)], "s1")?.kind, "change")
  assert.equal(lastOf(bot, change(5), [log(5, { route: "PUT /v2/spaces/:space_id/files" })], "s1")?.kind, "change", "the log row of the change itself is not another action")
  assert.deepEqual(lastOf(bot, change(5), [log(2, { space_id: "s2" } as Partial<RequestLog>), log(3)], "s1"), { kind: "request", route: "POST /v2/retrieval/search", failed: false, at: at(3) })
  assert.deepEqual(lastOf(bot, change(5), [log(1, { route: "PUT /v2/spaces/:space_id/files", status: 412 })], "s1"), { kind: "late", at: at(1) })
  assert.equal((lastOf(bot, undefined, [log(1, { status: 429 })], "s1") as { failed: boolean }).failed, true)
  assert.equal(lastOf(bot, undefined, [log(1, { key_id: "other" })], "s1"), undefined)
})

test("two agents met when the last change of each is to one file, within an hour", () => {
  const order = ["a", "b", "c"]
  const changes = new Map([["a", change(4)], ["b", change(9, { entryId: "e7" })], ["c", change(2)]])
  assert.deepEqual(meetingOf(changes, order, FOLDERS, NOW), { entryId: "e1", lane: "eng", rows: ["a", "c"] })
  assert.equal(meetingOf(new Map([...changes, ["a", change(90)]]), order, FOLDERS, NOW), undefined, "too long ago")
  assert.equal(meetingOf(changes, ["a", "b"], FOLDERS, NOW), undefined, "a row that is not on screen is not joined")
})
