// What the Agents page works out before it draws (pages/agents/agents-view.ts) and its texts.
import assert from "node:assert/strict"
import { test } from "node:test"

import type { AccessKey } from "./access-api.ts"
import type { Session, TeamMember } from "./api.ts"
import { stringsOf } from "./i18n.ts"
import { stringsProblems } from "./x/strings-check.ts"
import type { RequestLog } from "./observe/types.ts"
import { readAgentFilters } from "./pages/agents/address.ts"
import { accessText, beyondText, daysLeft, expiresSoon, filterRows, isWrite, mergeLogs, operationText, withRights } from "./pages/agents/agents-view.ts"
import type { AccessPhrase, AgentSource } from "./pages/agents/contract.ts"
import { AGENTS_STRINGS } from "./pages/agents/strings.ts"

const text = stringsOf(AGENTS_STRINGS)
const NOW = Date.parse("2026-12-23T12:00:00Z")
const key = (id: string, change: Partial<AccessKey> = {}): AccessKey => ({
  id, name: id, prefix: `mb_${id}`, capabilities: ["knowledge:read"], created_at: "2026-12-05T00:00:00Z", principal_id: "prn_me", created_by: "prn_me", ...change,
})
const row = (id: string, change: Partial<AgentSource> = {}): AgentSource => ({
  id, open: "key", kind: "key", group: "key", name: id, access: { level: "read", spaces: "all" }, status: "active", keys: [], ...change,
})

test("every text is there in three languages, with the same values", () => {
  assert.deepEqual(stringsProblems(AGENTS_STRINGS), [])
})

test("an access is one phrase: the Space by name, several by number, a narrower write folder said", () => {
  const say = (access: AccessPhrase, language: "en" | "zh" | "es" = "en") => accessText(access, text(language))
  const docs = { id: "s1", name: "Docs" }
  assert.equal(say({ level: "read", spaces: [docs] }), "Reads Docs")
  assert.equal(say({ level: "write", spaces: [docs, { id: "s2", name: "Wiki" }] }), "Reads and writes 2 Spaces")
  assert.match(say({ level: "write", spaces: [{ ...docs, writeRoot: "/eng" }] }), /Docs.*\/eng/u)
  assert.match(say({ level: "write", spaces: [{ ...docs, readRoot: "/eng", writeRoot: "/eng" }] }), /Docs \/eng$/u)
  assert.equal(say({ level: "write", spaces: [] }), "No Spaces")
  assert.notEqual(say({ level: "read", spaces: [docs], unread: true }), "Reads Docs", "a part that was not read is said")
  for (const language of ["zh", "es"] as const) assert.doesNotMatch(say({ level: "read", spaces: [docs] }, language), /[{}|]/u)
})

test("in a list of one Space, a row that reaches more says so; one held to this Space does not", () => {
  const docs = { id: "s1", name: "Docs" }, wiki = { id: "s2", name: "Wiki" }
  const here: AccessPhrase = { level: "write", spaces: [docs] }
  const said = (access: Partial<AccessPhrase>, language: "en" | "zh" | "es" = "en") => beyondText({ status: "active", here, access: { ...here, ...access } }, text(language))
  assert.equal(said({}), undefined)
  assert.deepEqual((["en", "zh", "es"] as const).map((language) => said({ spaces: "all" }, language)), ["reaches all Spaces", "可访问所有 Space", "accede a todos los Spaces"])
  assert.deepEqual((["en", "zh"] as const).map((language) => said({ spaces: [docs, wiki] }, language)), ["reaches 2 Spaces", "可访问 2 个 Space"])
  assert.equal(said({ unread: true }), "reaches 1 Space; some Spaces not read")
  assert.equal(beyondText({ status: "active", access: { ...here, spaces: "all" } }, text("en")), undefined, "the list of every Space names them already")
})

test("the plural forms leave no marks of the table behind", () => {
  for (const language of ["en", "zh", "es"] as const) {
    for (const n of [1, 2]) for (const name of ["writes.none", "req.keys", "revoke.many", "found", "days", "where.many", "req.kept"] as const) assert.doesNotMatch(text(language)(name, { n }), /[{}|]/u, `${language} ${name}`)
  }
})

test("days left: calendar days as on Home, red within a week, none for what ended or never ends", () => {
  const zone = process.env["TZ"]
  process.env["TZ"] = "America/New_York"
  try {
    const left = (expiresAt: string, now: number = NOW) => daysLeft(row("a", { expiresAt }), now)
    assert.equal(left("2026-12-23T13:00:00Z"), 0, "today")
    assert.equal(left("2026-12-24T05:30:00Z"), 1, "after midnight, though under 24 hours away")
    assert.equal(left("2026-12-30T12:00:00Z"), 7)
    // 14 March 2027 has 23 hours in New York.
    assert.equal(left("2027-03-15T16:00:00Z", Date.parse("2027-03-12T17:00:00Z")), 3)
    assert.deepEqual(["2026-12-30T23:00:00Z", "2026-12-31T12:00:00Z"].map((expiresAt) => expiresSoon(row("a", { expiresAt }), NOW)), [true, false])
  } finally {
    if (zone === undefined) delete process.env["TZ"]
    else process.env["TZ"] = zone
  }
  assert.equal(daysLeft(row("a"), NOW), undefined)
  assert.equal(expiresSoon(row("a", { status: "expired", expiresAt: "2026-12-01T00:00:00Z" }), NOW), false)
})

test("filters: text finds people and key prefixes, a list of one Space is filtered by the access there, ended rows are apart", () => {
  const rows = [
    row("ci", { keys: [key("abc")] }),
    row("laptop", { person: "Dana", personId: "prn_dana", access: { level: "write", spaces: [{ id: "s1" }] } }),
    row("old", { status: "revoked" }),
    row("cursor", { kind: "host", group: "host", open: undefined as never }),
  ]
  const ids = (query: string, expiring = false) => filterRows(rows, readAgentFilters(new URLSearchParams(query)), { expiring, language: "en", self: "prn_me", you: "you", now: NOW }).map((item) => item.id)
  assert.deepEqual(ids(""), ["ci", "laptop", "cursor"])
  assert.deepEqual(ids("q=dana"), ["laptop"])
  assert.deepEqual(ids("q=mb_abc"), ["ci"])
  assert.deepEqual(ids("access=write"), ["laptop"])
  assert.deepEqual(ids("view=revoked"), ["old"])
  assert.deepEqual(ids("", true), [])
  const here = [{ ...row("viewer", { access: { level: "write", spaces: [{ id: "s1" }, { id: "s2" }] } }), here: { level: "read" as const, spaces: [{ id: "s1" }] } }]
  const at = (query: string) => filterRows(here, readAgentFilters(new URLSearchParams(query)), { expiring: false, language: "en", self: "prn_me", you: "you", now: NOW }).length
  assert.deepEqual([at("access=read"), at("access=write")], [1, 0])
})

test("rights: a member ends their own sign-in only; an Admin does not touch the Owner's key", () => {
  const signIn = (id: string, personId: string) => row(id, { kind: "signin", group: "agent", open: "agent", personId })
  const rows = [signIn("mine", "prn_me"), signIn("theirs", "prn_dana"), row("k", { keys: [key("k", { principal_id: "prn_boss", created_by: "prn_boss" })] })]
  const may = (role: string, members?: readonly TeamMember[]) => withRights(rows, { principal_id: "prn_me", role } as Session, members).map((item) => [item.may.reissue, item.may.revoke])
  assert.deepEqual(may("member"), [[false, true], [false, false], [false, false]])
  assert.deepEqual(may("owner"), [[false, true], [false, true], [true, true]])
  const boss = [{ principal_id: "prn_boss", role: "owner" }, { principal_id: "prn_me", role: "admin" }] as unknown as readonly TeamMember[]
  assert.equal(may("admin", boss)[2]?.[0], false)
})

const log = (id: string, at: string, change: Partial<RequestLog> = {}): RequestLog => ({ id, created_at: at, method: "GET", route: "GET /v2/spaces", status: 200, duration_ms: 5, ...change } as RequestLog)

test("a write is a request that asks for a change, not a search sent with POST and not the MCP envelope", () => {
  const write = (method: string, route: string) => isWrite({ method, route: `${method} ${route}` })
  assert.deepEqual([write("GET", "/v2/entries"), write("POST", "/mcp"), write("POST", "/v2/retrieval/search"), write("POST", "/v2/retrieval/context")], [false, false, false, false])
  assert.deepEqual([write("POST", "/v2/entries"), write("DELETE", "/v2/entries/:entry_id"), write("PATCH", "/v2/entries/:entry_id")], [true, true, true])
  assert.equal(operationText({ route: "POST /v2/retrieval/search" }, "en"), "Search")
  assert.deepEqual(["DELETE /v2/entries/:entry_id", "POST /v2/memories", "PUT /v2/spaces/:space_id/members/:principal_id", "DELETE /v2/api-keys/:key_id"].map((route) => operationText({ route }, "en")),
    ["Move a file to trash", "Save a memory", "Set Space access", "Revoke an API key"])
  assert.equal(operationText({ route: "GET /v2/not-a-route" }, "en"), "GET /not-a-route")
})

test("the logs of several keys are one list without a hole: it stops where a key's unread part begins", () => {
  const a = { key: "a", next: "more", rows: [log("a3", "2026-12-23T03:00:00Z"), log("a2", "2026-12-23T02:00:00Z")] }
  const b = { key: "b", rows: [log("b4", "2026-12-23T04:00:00Z"), log("b1", "2026-12-23T01:00:00Z")] }
  assert.deepEqual(mergeLogs([a, b]).map((item) => item.id), ["b4", "a3", "a2"])
  assert.deepEqual(mergeLogs([{ ...a, next: undefined }, b]).map((item) => item.id), ["b4", "a3", "a2", "b1"])
})
