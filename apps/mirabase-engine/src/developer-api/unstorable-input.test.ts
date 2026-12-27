import { afterEach, beforeEach, expect, test, vi } from "vitest"

import { createAppShell, type AppLine } from "../app-shell.js"
import { unstorableInput } from "../db/unstorable-input.js"
import { createMemoryObjectStore } from "../object-store/index.js"
import { log } from "../observability/logger.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// A date or a character PostgreSQL cannot store is a mistake in the request: a 422 that is not retryable, over HTTP and
// over MCP. The same database error about stored data stays a 500.

const SPACE = `/v2/spaces/${TREE_SPACE}`
/** The empty date of .NET in a zone east of UTC: year 0 in UTC. */
const YEAR_0 = "0001-01-01T00:00:00+08:00"
const YEAR_10000 = "9999-12-31T23:59:59-08:00"

type Failure = { readonly code: string; readonly status: number; readonly field?: string; readonly message: string; readonly retryable: boolean; readonly remediation?: { readonly action: string } }

let fixture: ApiKeyFixture
let admin: SeededApiKey
let app: ApiKeyFixture["app"]

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(), objectStore: createMemoryObjectStore(),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await fixture.close()
})

function send(method: string, path: string, body?: unknown): Promise<Response> {
  return Promise.resolve(app.request(path, {
    method, headers: keyHeaders(admin.token, { accept: "application/json, text/event-stream" }), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

async function failure(response: Response): Promise<Failure> {
  return ((await response.json()) as { readonly error: Failure }).error
}

test("a date outside the supported years is a 422 that names the field", async () => {
  const memory = await (await send("POST", "/v2/memories", { scope: "account", kind: "preference", text: "likes tea" })).json() as { readonly id: string }
  const cases: readonly (readonly [string, string, unknown, string])[] = [
    ...[YEAR_0, YEAR_10000].flatMap((at): (readonly [string, string, unknown, string])[] => [
      ["POST", "/v2/retrieval/search", { query: "x", filter: { occurred_from: at } }, "filter.occurred_from"],
      ["POST", "/v2/retrieval/search", { query: "x", filter: { occurred_to: at } }, "filter.occurred_to"],
      ["POST", "/v2/retrieval/search", { query: "x", filter: { where: { key: "due", gte: at } } }, "filter.where.gte"],
      ["POST", `${SPACE}/ingest`, { kind: "text", text: "x", occurred_at: at }, "occurred_at"],
    ]),
    ["POST", "/v2/retrieval/search", { query: "x", filter: { where: { key: "due", gte: "0000-01-01" } } }, "filter.where.gte"],
    ["PATCH", `/v2/memories/${memory.id}`, { valid_to: YEAR_10000 }, "valid_to"],
    ["GET", "/v2/request-logs?since=0000-01-01T00:00:00Z", undefined, "since"],
    ["GET", "/v2/request-logs?until=0000-01-01T00:00:00Z", undefined, "until"],
  ]
  for (const [method, path, body, field] of cases) {
    const response = await send(method, path, body)
    expect(await failure(response), `${path} ${JSON.stringify(body)}`).toMatchObject({ code: "validation_error", status: 422, field, retryable: false })
  }
})

test("a message timestamp outside the supported years is refused alike as text and as milliseconds", async () => {
  for (const at of [-99_999_999_999_999, 8_640_000_000_000_000, Date.parse(YEAR_0), Date.parse(YEAR_10000), YEAR_0, YEAR_10000]) {
    const response = await send("POST", `${SPACE}/ingest`, { kind: "conversation", session_id: "s", messages: [{ role: "user", content: "x", timestamp: at }] })
    expect(await failure(response), String(at)).toMatchObject({
      code: "validation_error", status: 422, field: "messages.0.timestamp", retryable: false, message: expect.stringContaining("must be between the years 1 and 9999 in UTC") as unknown,
    })
  }
})

test("the first and last supported dates work", async () => {
  for (const at of ["0001-01-01T00:00:00Z", "9999-12-31T23:59:59Z"]) {
    expect((await send("POST", "/v2/retrieval/search", { query: "x", filter: { occurred_from: at, where: { key: "due", gte: at } } })).status).toBe(200)
    expect((await send("POST", `${SPACE}/ingest`, { kind: "text", text: `written at ${at}`, occurred_at: at })).status).toBe(202)
    for (const timestamp of [at, Date.parse(at)]) {
      expect((await send("POST", `${SPACE}/ingest`, { kind: "conversation", session_id: at, messages: [{ role: "user", content: "x", timestamp }] })).status).toBe(202)
    }
  }
})

test("a files/batch request with such a date is refused like one with a malformed date", async () => {
  const batch = async (occurredAt: string): Promise<Failure> => failure(await send("POST", `${SPACE}/files/batch`, {
    items: [{ op: "put", path: "/a.md", content: "x", occurred_at: occurredAt }],
  }))
  for (const at of ["yesterday", YEAR_0]) {
    expect(await batch(at), at).toMatchObject({ code: "validation_error", status: 422, field: "items.0.occurred_at", retryable: false })
  }
})

test("NUL in a path or query value is a 422 without database detail, and is logged", async () => {
  const warn = vi.spyOn(log, "warn")
  const paths = [
    ...["entries", "memories", "spaces", "jobs", "request-logs", "webhooks"].map((kind) => `/v2/${kind}/a%00`),
    "/v2/spaces/ext:a%00", "/v2/entries?q=a%00", "/v2/entries?cursor=a%00", `/v2/entries?metadata=${encodeURIComponent('{"a":"b\\u0000"}')}`,
  ]
  for (const path of paths) {
    warn.mockClear()
    const error = await failure(await send("GET", path))
    expect(error, path).toMatchObject({ code: "validation_error", status: 422, retryable: false, remediation: { action: "fix_request" } })
    expect(error.message, path).toBe("a value in the request contains a character that cannot be stored, such as NUL")
    expect(warn, path).toHaveBeenCalledWith("http.unstorable_value", expect.objectContaining({ route: expect.stringContaining("GET /v2/") as unknown }), expect.any(Error))
  }
})

test("an offset only PostgreSQL refuses is a 422 too", async () => {
  const error = await failure(await send("GET", `/v2/request-logs?since=${encodeURIComponent("2026-01-01T00:00:00+20:00")}`))
  expect(error).toMatchObject({ code: "validation_error", status: 422, retryable: false, message: "a date or time in the request is outside the supported range" })
})

test("MCP answers the same: an argument error, not a retryable internal one", async () => {
  const call = async (name: string, args: unknown, path = "/mcp"): Promise<string> =>
    (await send("POST", path, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).text()
  const search = await call("mira.search", { query: "x", filter: { occurred_from: YEAR_0 } })
  expect(search).toContain("filter.occurred_from: must be between the years 1 and 9999 in UTC")
  const lean = await call("mira_search", { query: "x", filter: { occurred_from: YEAR_0 } }, "/mcp/lean")
  expect(lean).toContain("filter.occurred_from: must be between the years 1 and 9999 in UTC")
  const conversation = await call("mira.conversation.ingest", { session_id: "s", messages: [{ role: "user", content: "x", timestamp: YEAR_0 }] })
  expect(conversation).toContain("code: validation_error; retryable: false; field: messages.0.timestamp")
  for (const answer of [search, lean, conversation]) expect(answer).not.toMatch(/internal_error|retryable\W+true/u)
})

test("the routes a build adds outside the developer API keep their 500", async () => {
  const appLine: AppLine = {
    resolveCompetitionAdapter: () => false,
    assertDeveloperApiAllowed: () => undefined,
    registerPreAuthSurfaces: () => undefined,
    registerLegacyKeyGate: () => undefined,
    registerLegacyHealth: () => undefined,
    registerCompatRoutes: (shell) => {
      shell.get("/v1/dates", async (context) => {
        await fixture.admin.query("SELECT $1::timestamptz", [context.req.query("at")])
        return context.json({})
      })
    },
  }
  const shell = createAppShell(fixture.engine, {}, undefined, undefined, () => appLine)
  const response = await shell.request("/v1/dates?at=0000-01-01T00:00:00Z")
  expect(await failure(response)).toMatchObject({ code: "internal_error", status: 500 })
})

test("the same database error about stored data is not blamed on the request", async () => {
  const refusal = async (sql: string, params: readonly unknown[]): Promise<unknown> => {
    try {
      await fixture.admin.query(sql, params)
    } catch (error) {
      return error
    }
    throw new Error("the statement was accepted")
  }
  const stored = await refusal("SELECT value::timestamptz FROM (SELECT 'not a time'::text AS value WHERE $1::int = 1) AS row", [1])
  expect(stored).toMatchObject({ code: "22007" })
  expect(unstorableInput(stored)).toBeUndefined()

  const parameter = await refusal("SELECT $1::timestamptz", ["0000-01-01T00:00:00Z"])
  expect(parameter).toMatchObject({ code: "22008" })
  expect(unstorableInput(parameter)).toMatchObject({ code: "validation_error", status: 422 })
})
