import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { sweepMemoryLifecycle } from "../cloud-api/memory-lifecycle-sweep.js"
import { withEngineTenant } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { ingestFacts } from "../memory/facts.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { answering, D4_ENV, dreamD4, openD4World, seedPair, setD4, type D4World } from "./dreams-d4-test-support.js"
import { ok, send } from "./dreams-test-support.js"
import { FILE_ENV, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// A forget request ("forget X" in a `/v2` conversation)
// must cover only what it names, must not be undone by the system (a file distilled again, the lifecycle sweep
// reviving a merged twin), and must compare when things were said, not when they happened. Only
// `POST /v2/forget-requests/{id}/undo` brings a forgotten memory back. Real routes, key, database and worker; the
// distiller is a scripted stand-in.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  MIRABASE_MEMORY_EVIDENCE: "on",
}

/** Conversations happen after the files of a test were written (now), as they do in use. */
const YEAR = new Date().getUTCFullYear() + 1
const at = (day: number, minute = 0) => `${String(YEAR)}-01-${String(day).padStart(2, "0")}T09:0${String(minute)}:00Z`

const STAMP = /^\[(\d{4})-(\d{2})-(\d{2}) \(\w{3}\) (\d{2}):(\d{2})\] user: (.*)$/u

type Rule = { readonly when: string; readonly fact: Readonly<Record<string, unknown>>; readonly quote: string }

const release = { id: "release", kind: "decision", statement: "The release is on Friday.", validFrom: "2019-01-01T00:00:00Z" }

const RULES: readonly Rule[] = [
  {
    when: "The release is on Friday", quote: "The release is on Friday",
    fact: { ...release, predicate: { name: "day", subject: "release", object: "Friday" }, polarity: "positive", modality: "stated", explicitness: "explicit" },
  },
  {
    when: "The release is on Monday", quote: "The release is on Monday",
    fact: {
      ...release, statement: "The release is on Monday.", predicate: { name: "day", subject: "release", object: "Monday" },
      polarity: "positive", modality: "stated", explicitness: "explicit",
    },
  },
  { when: "Release day is Friday", quote: "Release day is Friday", fact: release },
  { when: "My PIN is 4321", quote: "My PIN is 4321", fact: { id: "pin", kind: "profile", statement: "User's PIN is 4321." } },
  { when: "I went shopping in Shanghai", quote: "I went shopping in Shanghai", fact: { id: "shop", kind: "event", statement: "User went shopping in Shanghai." } },
  { when: "The opinion of my team was positive", quote: "The opinion of my team was positive", fact: { id: "opinion", kind: "event", statement: "User's team had a positive opinion." } },
  { when: "My salary there is 142k", quote: "My salary there is 142k", fact: { id: "pay", kind: "profile", statement: "User earns 142k a year." } },
  { when: "I should book the venue", quote: "I should book the venue", fact: { id: "venue", kind: "task", statement: "User should book the venue.", status: "planned", validFrom: "2019-01-01T00:00:00Z" } },
  { when: "Since 2019 my salary has been 150k", quote: "Since 2019 my salary has been 150k", fact: { id: "pay_since", kind: "profile", statement: "User's salary has been 150k since 2019.", validFrom: "2019-01-01T00:00:00Z" } },
]

const DIRECTIVES: readonly { readonly when: string; readonly keywords: string; readonly id: string }[] = [
  { when: "Please forget my PIN", keywords: "PIN", id: "forget_pin" },
  { when: "Please forget what I told you about my salary", keywords: "salary", id: "forget_pay" },
  { when: "Please forget my salary details", keywords: "salary", id: "forget_details" },
]

/** Facts for the scripted sentences; a directive's time is the stamp of the message that asks (as the prompt says). */
const distiller = (secondQuote?: string): FactExtractor => ({
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const facts: unknown[] = []
    for (const rule of RULES) {
      if (!event.text.includes(rule.when)) continue
      const sources = [{ rawEventId: event.id, quote: rule.quote }]
      if (secondQuote !== undefined) sources.push({ rawEventId: event.id, quote: secondQuote })
      const offset = event.text.includes("Another note.") && rule.fact["validFrom"] === "2019-01-01T00:00:00Z"
      facts.push({ status: "active", ...rule.fact, ...(offset ? { validFrom: "2019-01-01T01:00:00+01:00" } : {}), sources })
    }
    for (const line of event.text.split("\n")) {
      const stamp = STAMP.exec(line)
      for (const directive of DIRECTIVES) {
        if (!line.includes(directive.when)) continue
        const [, y, mo, d, h, mi] = stamp ?? []
        facts.push({
          id: directive.id, kind: "directive", statement: `User asked: ${directive.when}.`, status: "active",
          ...(stamp === null ? {} : { validFrom: `${String(y)}-${String(mo)}-${String(d)}T${String(h)}:${String(mi)}:00Z` }),
          predicate: { name: "forget", subject: "user", object: directive.keywords, category: "attribute", cardinality: "single" },
          polarity: "positive", modality: "stated", explicitness: "explicit",
          sources: [{ rawEventId: event.id, quote: directive.when }],
        })
      }
    }
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts: facts, episodeRelations: [] }) })
  },
})

type Opened = { readonly fixture: ApiKeyFixture; readonly app: ApiKeyFixture["app"]; readonly admin: SeededApiKey }
let opened: Opened | undefined
let d4: ApiKeyFixture | undefined

afterEach(async () => {
  await opened?.fixture.close()
  opened = undefined
  await d4?.close()
  d4 = undefined
})

async function open(env: Readonly<Record<string, string>> = ENV, secondQuote?: string): Promise<Opened> {
  const fixture = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller: distiller(secondQuote) },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, app: fixture.appWithEnv(env), admin: await fixture.seedKey({ principalId: "principal-alice" }) }
  return opened
}

async function talk(o: Opened, session: string, day: number, text: string): Promise<void> {
  const response = await o.app.request(`/v2/spaces/${TREE_SPACE}/ingest`, {
    method: "POST", headers: keyHeaders(o.admin.token),
    body: JSON.stringify({ kind: "conversation", session_id: session, messages: [
      { role: "user", content: text, timestamp: at(day) },
      { role: "assistant", content: "Noted.", timestamp: at(day, 1) },
    ] }),
  })
  expect(response.status, await response.clone().text()).toBe(202)
  await processUntilIdle(o.fixture.engine)
}

async function putFile(o: Opened, path: string, text: string): Promise<string> {
  const written = await o.app.request(`/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent(path)}`, {
    method: "PUT", headers: keyHeaders(o.admin.token, { "content-type": "text/plain" }), body: text,
  })
  expect(written.status, await written.clone().text()).toBeLessThan(300)
  await processUntilIdle(o.fixture.engine)
  return (((await written.json()) as Json)["entry"] as Json)["id"] as string
}

async function memoryTexts(o: Opened): Promise<readonly string[]> {
  const response = await o.app.request(`/v2/memories?space_id=${TREE_SPACE}&limit=100`, { headers: keyHeaders(o.admin.token) })
  expect(response.status).toBe(200)
  return (await response.json() as { data: readonly { text: string }[] }).data.map((memory) => memory.text)
}

type ForgetRequestView = { readonly id: string; readonly keywords: readonly string[]; readonly memories: readonly { readonly id: string; readonly text: string }[] }

async function forgetRequests(o: Opened): Promise<readonly ForgetRequestView[]> {
  const response = await o.app.request(`/v2/forget-requests?space_id=${TREE_SPACE}`, { headers: keyHeaders(o.admin.token) })
  expect(response.status, await response.clone().text()).toBe(200)
  return (await response.json() as { data: readonly ForgetRequestView[] }).data
}

async function provenance(o: Opened, statement: string): Promise<readonly string[]> {
  return (await o.fixture.admin.query<{ readonly state: string; readonly reason: string }>(
    `SELECT p.state, p.reason FROM memory_provenance p JOIN facts f ON f.tenant = p.tenant AND f.id = p.memory_id
      WHERE f.statement = $1 ORDER BY p.entry_id`, [statement],
  )).rows.map((row) => `${row.state}:${row.reason}`)
}

describe("forget requests cover whole words only (A1)", () => {
  test("PIN retires the PIN memory and leaves shopping and opinion alone", async () => {
    const o = await open()
    await talk(o, "s-1", 1, "I went shopping in Shanghai. The opinion of my team was positive. My PIN is 4321.")
    await talk(o, "s-2", 5, "Please forget my PIN.")
    const texts = await memoryTexts(o)
    expect(texts).not.toContain("User's PIN is 4321.")
    expect(texts).toContain("User went shopping in Shanghai.")
    expect(texts).toContain("User's team had a positive opinion.")
    expect((await forgetRequests(o)).find((request) => request.keywords[0] === "pin")?.memories.map((memory) => memory.text)).toEqual(["User's PIN is 4321."])
  })
})

describe("what was said after the request (A4)", () => {
  test("a statement made after the request about an earlier event is not retired", async () => {
    const o = await open()
    await talk(o, "s-1", 5, "Please forget what I told you about my salary.")
    await talk(o, "s-2", 7, "Since 2019 my salary has been 150k.")
    expect(await memoryTexts(o)).toContain("User's salary has been 150k since 2019.")
  })

  test("the request and the statement in one batch: only what came before is retired", async () => {
    const o = await open()
    const response = await o.app.request(`/v2/spaces/${TREE_SPACE}/ingest`, {
      method: "POST", headers: keyHeaders(o.admin.token),
      body: JSON.stringify({ kind: "conversation", session_id: "s-1", messages: [
        { role: "user", content: "My salary there is 142k a year.", timestamp: at(3) },
        { role: "user", content: "Please forget what I told you about my salary.", timestamp: at(5) },
        { role: "user", content: "Since 2019 my salary has been 150k.", timestamp: at(7) },
      ] }),
    })
    expect(response.status).toBe(202)
    await processUntilIdle(o.fixture.engine)
    const texts = await memoryTexts(o)
    expect(texts).not.toContain("User earns 142k a year.")
    expect(texts).toContain("User's salary has been 150k since 2019.")
  })
})

describe("a forgotten file memory stays forgotten when the file is distilled again (A2)", () => {
  test("memory_exclude off and on, and an edit, do not bring it back; undo does", async () => {
    const o = await open()
    const entryId = await putFile(o, "/notes/pay.md", "My salary there is 142k a year.\n")
    expect(await memoryTexts(o)).toContain("User earns 142k a year.")
    await talk(o, "s-1", 5, "Please forget what I told you about my salary.")
    expect(await memoryTexts(o)).not.toContain("User earns 142k a year.")
    expect(await provenance(o, "User earns 142k a year.")).toEqual(["retired:user_request"])

    await ok(await o.app.request(`/v2/entries/${entryId}`, { method: "PATCH", headers: keyHeaders(o.admin.token), body: JSON.stringify({ memory_exclude: true }) }))
    await processUntilIdle(o.fixture.engine)
    await ok(await o.app.request(`/v2/entries/${entryId}`, { method: "PATCH", headers: keyHeaders(o.admin.token), body: JSON.stringify({ memory_exclude: false }) }))
    await processUntilIdle(o.fixture.engine)
    expect(await memoryTexts(o)).not.toContain("User earns 142k a year.")
    expect(await provenance(o, "User earns 142k a year.")).toEqual(["retired:user_request"])

    await putFile(o, "/notes/pay.md", "Note to self.\nMy salary there is 142k a year.\n")
    expect(await memoryTexts(o)).not.toContain("User earns 142k a year.")
    const [request] = (await forgetRequests(o)).filter((item) => item.keywords[0] === "salary")
    expect(request?.memories.map((memory) => memory.text)).toEqual(["User earns 142k a year."])

    const undone = await o.app.request(`/v2/forget-requests/${encodeURIComponent(request?.id ?? "")}/undo`, { method: "POST", headers: keyHeaders(o.admin.token) })
    expect(undone.status, await undone.clone().text()).toBe(200)
    expect(await memoryTexts(o)).toContain("User earns 142k a year.")
  })
})

const PROPOSALS = `/v2/spaces/${TREE_SPACE}/memory/proposals`

describe("the lifecycle sweep does not revive the merged twin of a forgotten keeper (A3)", () => {
  test("a keeper retired at the user's request is not lost; its closed twin stays closed", async () => {
    const opened4 = await openD4World(answering("same"), D4_ENV)
    d4 = opened4.fixture
    const world: D4World = opened4.world
    await setD4(world, "propose")
    await seedPair(world)
    await dreamD4(world)
    const proposal = (await ok<{ data: readonly { id: string; plan?: { keep: string; close: readonly string[] } }[] }>(await send(world, "GET", `${PROPOSALS}?limit=100`))).data[0]
    await ok(await send(world, "POST", `/v2/memory/proposals/${String(proposal?.id)}/approve`, {}))
    const keep = proposal?.plan?.keep ?? ""
    const close = proposal?.plan?.close[0] ?? ""
    const row = (await d4.admin.query<{ tenant: string; kind: string; statement: string; review_state: string | null; sources: unknown }>(
      "SELECT tenant, kind, statement, review_state, sources FROM facts WHERE id = $1", [keep])).rows[0]
    expect(row).toBeDefined()
    // What `retireForUserRequest` (consolidation/directive-retirement.ts) does to a covered fact.
    await ingestFacts(withEngineTenant(d4.engine, row?.tenant ?? ""), [{
      id: keep, kind: row?.kind ?? "", statement: row?.statement ?? "", status: "deleted",
      ...(row?.review_state == null ? {} : { reviewState: row.review_state }), sources: row?.sources as never,
    }], { provenance: "manual" })
    await d4.admin.query(
      "UPDATE memory_provenance SET state = 'retired', reason = 'user_request', memory_status = 'active', state_changed_at = now() WHERE memory_id = $1 AND state <> 'retired'",
      [keep],
    )
    const swept = await sweepMemoryLifecycle(d4.engine)
    expect(swept.revived).toBe(0)
    expect((await d4.admin.query<{ status: string }>("SELECT status FROM facts WHERE id = $1", [close])).rows[0]?.status).toBe("deleted")
  }, 120_000)
})

test.each([
  ["trash", "2020-01-01T00:00:00.123Z"],
  ["trash", at(10)],
  ["planned", "2020-01-01T00:00:00.123Z"],
  ["trash", undefined],
  ["undo", "2020-01-01T00:00:00.123Z"],
  ["undo-before-cleanup", "2020-01-01T00:00:00.123Z"],
] as const)("restoring a source from the trash keeps the memory's validity (%s, valid_to %s)", async (route, end) => {
  const o = await open()
  const text = route === "planned" ? "I should book the venue." : "Since 2019 my salary has been 150k."
  const entryId = await putFile(o, "/notes/plan.md", text + "\n")
  type Memory = { id: string; status: string; valid_from?: string; valid_to?: string }
  const { data } = await ok<{ data: Memory[] }>(await send(o, "GET", `/v2/memories?space_id=${TREE_SPACE}`))
  expect(data).toHaveLength(1)
  const path = `/v2/memories/${encodeURIComponent(data[0]?.id ?? "")}`
  if (end !== undefined) await ok(await send(o, "PATCH", path, { valid_to: end }))
  const before = await ok<Memory>(await send(o, "GET", path))
  expect(before.status).toBe("confirmed")
  if (end === undefined) expect(before.valid_to).toBeUndefined()
  else expect(Date.parse(before.valid_to ?? "")).toBe(Date.parse(end))

  let requestId: string | undefined
  if (route === "undo" || route === "undo-before-cleanup") {
    await talk(o, "s-1", 5, "Please forget what I told you about my salary.")
    requestId = (await forgetRequests(o))[0]?.id
    expect(requestId).toBeDefined()
  }
  await ok(await send(o, "DELETE", `/v2/entries/${entryId}`))
  if (route !== "undo-before-cleanup") await processUntilIdle(o.fixture.engine)
  if (requestId !== undefined) {
    const undo = await ok<{ restored: Memory[] }>(await send(o, "POST", `/v2/forget-requests/${encodeURIComponent(requestId)}/undo`))
    expect(undo.restored).toEqual([])
  }
  expect((await send(o, "GET", path)).status).toBe(404)
  await ok(await send(o, "POST", `/v2/entries/${entryId}/restore`))
  await processUntilIdle(o.fixture.engine)
  const after = await ok<Memory>(await send(o, "GET", path))
  expect(after).toMatchObject({ id: before.id, status: before.status })
  expect(after.valid_from).toBe(before.valid_from)
  expect(after.valid_to).toBe(before.valid_to)
})

test.each([
  ["untyped", "Since 2019 my salary has been 150k."],
  ["typed", "The release is on Friday."],
  ["formerly typed", "Release day is Friday."],
] as const)("an edit that leaves a restored claim unchanged keeps its explicit end time (%s)", async (mode, sentence) => {
  const o = await open()
  const file = "/notes/plan.md"
  const text = sentence + "\n"
  if (mode === "formerly typed") await putFile(o, file, "The release is on Friday.\n")
  const entryId = await putFile(o, file, text)
  type Memory = { id: string; text: string; valid_from?: string; valid_to?: string }
  const { data } = await ok<{ data: Memory[] }>(await send(o, "GET", `/v2/memories?space_id=${TREE_SPACE}`))
  expect(data).toHaveLength(1)
  const path = `/v2/memories/${encodeURIComponent(data[0]?.id ?? "")}`
  const before = await ok<Memory>(await send(o, "PATCH", path, { valid_to: "2020-01-01T00:00:00.123Z" }))
  expect(before.valid_to).toBeDefined()
  const read = async () => ok<Memory>(await send(o, "GET", path))
  await putFile(o, file, "Note to self.\n" + text)
  expect((await read()).valid_to).toBe(before.valid_to)
  await putFile(o, file, "Another note.\n" + text)
  expect((await read()).valid_to).toBe(before.valid_to)
  await ok(await send(o, "DELETE", `/v2/entries/${entryId}`))
  await processUntilIdle(o.fixture.engine)
  await ok(await send(o, "POST", `/v2/entries/${entryId}/restore`))
  await processUntilIdle(o.fixture.engine)
  expect((await read()).valid_to).toBe(before.valid_to)
  await putFile(o, file, "One more note.\n" + text)
  const after = await read()
  expect(after).toMatchObject({ id: before.id, text: before.text, valid_from: before.valid_from, valid_to: before.valid_to })

  if (mode === "typed") {
    await putFile(o, file, "The release is on Monday.\n")
    const changed = await ok<{ data: Memory[] }>(await send(o, "GET", `/v2/memories?space_id=${TREE_SPACE}`))
    const monday = changed.data.find((memory) => memory.text === "The release is on Monday.")
    expect(monday).toBeDefined()
    expect(monday?.valid_to).toBeUndefined()
  }
})

test.each(["confirmed", "restored"])("adding a predicate to a %s file memory preserves its end time", async (mode) => {
  const o = await open()
  const writer = { ...o, admin: await o.fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] }) }
  const file = "/notes/plan.md"
  const text = "The release is on Friday."
  const entry = await putFile(writer, file, text)
  const { data } = await ok<{ data: { id: string; status: string }[] }>(await send(o, "GET", `/v2/memories?space_id=${TREE_SPACE}`))
  expect(data).toMatchObject([{ status: "candidate" }])
  const path = `/v2/memories/${encodeURIComponent(data[0]?.id ?? "")}`
  await ok(await send(o, "POST", path + "/review", { decision: "confirm" }))
  const before = await ok<{ valid_to: string }>(await send(o, "PATCH", path, { valid_to: "2020-01-01T00:00:00.123456Z" }))
  expect(before.valid_to).toBeDefined()
  if (mode === "restored") {
    await ok(await send(o, "DELETE", `/v2/entries/${entry}`))
    await processUntilIdle(o.fixture.engine)
    await ok(await send(o, "POST", `/v2/entries/${entry}/restore`))
    await processUntilIdle(o.fixture.engine)
  }
  const current = async () => (await o.fixture.admin.query(
    "SELECT id, typing FROM claims WHERE statement = $1 AND recorded_to IS NULL", [text],
  )).rows
  expect(await current()).toMatchObject([{ typing: "untyped" }])
  await putFile(mode === "restored" ? writer : o, file, "Extra note.\n" + text)
  const first = await current()
  expect(first).toMatchObject([{ typing: "typed" }])
  expect(await ok(await send(o, "GET", path))).toMatchObject({ text, valid_to: before.valid_to })

  // A later extraction can express the same start in a different time zone.
  await putFile(mode === "restored" ? writer : o, file, "Another note.\n" + text)
  expect(await current()).toEqual(first)
  expect(await ok(await send(o, "GET", path))).toMatchObject({ text, valid_to: before.valid_to })
})

test("an immediate restore revives only the memory whose forget request was undone", async () => {
  const o = await open()
  const entryId = await putFile(o, "/notes/mixed.md", "My PIN is 4321.\nMy salary there is 142k a year.\n")
  await talk(o, "s-1", 5, "Please forget my PIN.")
  await talk(o, "s-2", 6, "Please forget what I told you about my salary.")
  const requests = await forgetRequests(o)
  const pin = requests.find((request) => request.keywords[0] === "pin")
  const pay = requests.find((request) => request.keywords[0] === "salary")
  expect(pin?.memories.map((memory) => memory.text)).toEqual(["User's PIN is 4321."])
  expect(pay?.memories.map((memory) => memory.text)).toEqual(["User earns 142k a year."])
  const reader = await o.fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read"] })

  await ok(await send(o, "DELETE", `/v2/entries/${entryId}`))
  const denied = await send(o, "POST", `/v2/forget-requests/${encodeURIComponent(pin?.id ?? "")}/undo`, undefined, reader.token)
  expect(denied.status).toBe(403)
  const undo = await ok(await send(o, "POST", `/v2/forget-requests/${encodeURIComponent(pay?.id ?? "")}/undo`))
  expect(undo["restored"]).toEqual([])
  await ok(await send(o, "POST", `/v2/entries/${entryId}/restore`))
  await processUntilIdle(o.fixture.engine)

  expect((await send(o, "GET", `/v2/memories/${encodeURIComponent(pin?.memories[0]?.id ?? "")}`)).status).toBe(404)
  expect(await provenance(o, "User's PIN is 4321.")).toEqual(["retired:user_request"])
  expect((await forgetRequests(o)).map((request) => request.id)).toEqual([pin?.id])
  const restored = await ok(await send(o, "GET", `/v2/memories/${encodeURIComponent(pay?.memories[0]?.id ?? "")}`))
  expect(restored).toMatchObject({ id: pay?.memories[0]?.id, text: "User earns 142k a year." })
})

test.each(["before", "after"])("a second forget request issued in the trash still covers the restored fact (%s cleanup)", async (when) => {
  const o = await open()
  const entryId = await putFile(o, "/notes/pay.md", "Since 2019 my salary has been 150k.\n")
  await talk(o, "s-1", 5, "Please forget what I told you about my salary.")
  const [first] = await forgetRequests(o)
  const memoryId = first?.memories[0]?.id
  expect(memoryId).toBeDefined()
  const path = `/v2/memories/${encodeURIComponent(memoryId ?? "")}`
  await ok(await send(o, "DELETE", `/v2/entries/${entryId}`))
  if (when === "after") {
    await processUntilIdle(o.fixture.engine)
  } else {
    // Process the conversation without cleaning up the file.
    const postponed = await o.fixture.admin.query(
      "UPDATE jobs SET run_after = now() + interval '1 hour' WHERE entry_id = $1 AND stage = 'cleanup' AND status = 'queued' RETURNING id",
      [entryId],
    )
    expect(postponed.rows).toHaveLength(1)
  }
  await ok(await send(o, "POST", `/v2/forget-requests/${encodeURIComponent(first?.id ?? "")}/undo`))
  await talk(o, "s-2", 6, "Please forget my salary details.")
  const [second] = await forgetRequests(o)
  expect(second?.id).toBeDefined()
  expect(second?.id).not.toBe(first?.id)
  await ok(await send(o, "POST", `/v2/entries/${entryId}/restore`))
  if (when === "after") await processUntilIdle(o.fixture.engine)
  expect((await send(o, "GET", path)).status).toBe(404)
  expect(await provenance(o, "User's salary has been 150k since 2019.")).toEqual(["retired:user_request"])
  await ok(await send(o, "POST", `/v2/forget-requests/${encodeURIComponent(second?.id ?? "")}/undo`))
  expect((await send(o, "GET", path)).status).toBe(200)
})

test.each([
  ["forget", "before"], ["erase", "before"],
  ["forget", "after"], ["erase", "after"],
] as const)("restoring a file respects a later API %s of the same sentence (%s cleanup)", async (mode, when) => {
  const o = await open()
  const first = await putFile(o, "/notes/first.md", "My salary there is 142k a year.\n")
  const second = await putFile(o, "/notes/second.md", "Another note.\nMy salary there is 142k a year.\n")
  await talk(o, "s-1", 5, "Please forget what I told you about my salary.")
  const [request] = await forgetRequests(o)
  expect(request?.memories).toHaveLength(2)
  const a = request?.memories.find((memory) => memory.id.startsWith(`distill:${first}:`))
  const b = request?.memories.find((memory) => memory.id.startsWith(`distill:${second}:`))
  if (!request || !a || !b) throw new Error("expected one forgotten memory per file")
  const pathA = `/v2/memories/${encodeURIComponent(a.id)}`
  const pathB = `/v2/memories/${encodeURIComponent(b.id)}`
  await ok(await send(o, "DELETE", `/v2/entries/${first}`))
  if (when === "after") await processUntilIdle(o.fixture.engine)
  const undo = await ok<{ restored: { id: string }[] }>(await send(o, "POST", `/v2/forget-requests/${encodeURIComponent(request.id)}/undo`))
  expect(undo.restored.map((memory) => memory.id)).toEqual([b.id])
  expect((await send(o, "GET", pathA)).status).toBe(404)

  const removed = await ok(await send(o, "DELETE", mode === "forget" ? pathB : pathB + "?mode=erase"))
  expect(removed).toMatchObject({ memory_id: b.id, status: mode === "forget" ? "forgotten" : "erased" })
  expect((await send(o, "GET", pathB)).status).toBe(404)
  await ok(await send(o, "POST", `/v2/entries/${first}/restore`))
  await processUntilIdle(o.fixture.engine)
  expect((await send(o, "GET", pathA)).status).toBe(404)
  expect(await memoryTexts(o)).not.toContain(a.text)
})

test.each(["reverted", "renamed", "two quotes", "unlocated quote"] as const)("undo before cleanup checks the original document after an edit (%s)", async (edit) => {
  // A shortened quote can ground a statement without having a literal byte range.
  const second = edit === "two quotes" ? "my salary has been 150k" : edit === "unlocated quote" ? "Since 2019…150k" : undefined
  const o = await open(ENV, second)
  const file = "/notes/pay.md"
  const quote = "Since 2019 my salary has been 150k"
  const heading = "Café\n\n# Current\n"
  const original = heading + quote + ".\n"
  const entryId = await putFile(o, file, original)
  type Memory = { id: string; valid_from?: string; valid_to?: string }
  const { data } = await ok<{ data: Memory[] }>(await send(o, "GET", `/v2/memories?space_id=${TREE_SPACE}`))
  expect(data).toHaveLength(1)
  const path = `/v2/memories/${encodeURIComponent(data[0]?.id ?? "")}`
  const before = await ok<Memory>(await send(o, "PATCH", path, { valid_to: "2020-01-01T00:00:00.123Z" }))
  expect(before.valid_to).toBeDefined()
  const source = async () => (await o.fixture.admin.query<{
    version_id: string; current_version_id: string; written_version_id: string; byte_start: number; byte_end: number; state: string
  }>(
    `SELECT p.version_id, e.current_version_id, p.written_version_id, p.byte_start, p.byte_end, p.state
       FROM memory_provenance p JOIN entries e ON e.tenant = p.tenant AND e.id = p.entry_id
      WHERE p.entry_id = $1 AND p.memory_id = $2 AND p.memory_kind = 'fact' AND p.origin = 'source' ORDER BY p.byte_start`,
    [entryId, before.id],
  )).rows[0]
  const citations = async () => (await o.fixture.admin.query<{ state: string; located: boolean }>(
    `SELECT state, byte_start IS NOT NULL AS located FROM memory_provenance
      WHERE entry_id = $1 AND memory_id = $2 AND memory_kind = 'fact' AND origin = 'source' ORDER BY byte_start`,
    [entryId, before.id],
  )).rows
  if (second !== undefined) expect(await citations()).toEqual([
    { state: "live", located: true }, { state: "live", located: edit === "two quotes" },
  ])
  const first = await source()
  const start = Buffer.byteLength(heading)
  expect(first).toMatchObject({ state: "live", byte_start: start, byte_end: start + Buffer.byteLength(quote) })
  await talk(o, "s-1", 5, "Please forget what I told you about my salary.")
  const [request] = await forgetRequests(o)
  // This changes the context while keeping both the quote and its byte offsets.
  await putFile(o, file, original.replace("Current", "Archive"))
  if (edit !== "renamed") await putFile(o, file, original)
  const edited = await source()
  expect(edited?.version_id).toBe(first?.version_id)
  expect(edited?.current_version_id).not.toBe(first?.version_id)

  await ok(await send(o, "DELETE", `/v2/entries/${entryId}`))
  await ok(await send(o, "POST", `/v2/forget-requests/${encodeURIComponent(request?.id ?? "")}/undo`))
  expect((await send(o, "GET", path)).status).toBe(404)
  await ok(await send(o, "POST", `/v2/entries/${entryId}/restore`))
  await processUntilIdle(o.fixture.engine)
  if (edit === "unlocated quote") {
    const held = [{ state: "trashed", located: true }, { state: "trashed", located: false }]
    expect(await citations()).toEqual(held)
    expect((await send(o, "GET", path)).status).toBe(404)
    // A partial restore used to clear the other quote's suspension. A second restore then made it live.
    await ok(await send(o, "DELETE", `/v2/entries/${entryId}`))
    await ok(await send(o, "POST", `/v2/entries/${entryId}/restore`))
    await processUntilIdle(o.fixture.engine)
    expect(await citations()).toEqual(held)
    expect((await send(o, "GET", path)).status).toBe(404)
    return
  }
  if (edit === "renamed") {
    expect((await send(o, "GET", path)).status).toBe(404)
    return
  }
  const after = await ok<Memory>(await send(o, "GET", path))
  expect(after).toMatchObject({ id: before.id, valid_from: before.valid_from, valid_to: before.valid_to })
  expect(await source()).toEqual({ ...first, version_id: edited?.current_version_id, current_version_id: edited?.current_version_id })
  if (edit === "two quotes") expect(await citations()).toEqual([{ state: "live", located: true }, { state: "live", located: true }])
})
