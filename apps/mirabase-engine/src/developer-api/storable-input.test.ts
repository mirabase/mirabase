import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest"

import { useHostedPortsForTest, type HostedPorts } from "../hosted-seam/ports.js"
import { log } from "../observability/logger.js"
import { badCalls, badReads, badRequests, READ_ROUTES, readTargets, validRequest, WRITE_ROUTES, type RouteRequest, type Tool } from "./storable-input-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"
import { ENV, openWorld, type World } from "./write-root-test-support.js"

// No request may answer 500 for content that can never be stored. Every write route is sent one valid request with, in
// turn, each path parameter, query parameter, header and body value replaced by NUL, an unpaired surrogate, bytes that
// are not UTF-8, a very long text, an impossible date or an extreme number.

const FEATURES = {
  MIRABASE_MEMORY_DREAMING: "on", MIRABASE_MEMORY_LINKING: "on", MIRABASE_MEMORY_PROFILE: "on", MIRABASE_KNOWLEDGE_MAP: "on", MIRABASE_EXPERIENCE: "on",
}
const LIMITS = {
  MIRABASE_DEVELOPER_READ_RPM: "1000000", MIRABASE_DEVELOPER_WRITE_RPM: "1000000", MIRABASE_DEVELOPER_TENANT_PRINCIPALS: "100000",
  MIRABASE_DEVELOPER_TENANT_API_KEYS: "100000", MIRABASE_DEVELOPER_SPACE_ACTIVE_BRANCHES: "10000", MIRABASE_DEVELOPER_SPACE_SNAPSHOTS: "10000",
}
const KEYS = {
  MIRABASE_API_KEY_SEAL_KEYS: `k1:${Buffer.alloc(32, 1).toString("base64")}`,
  MIRABASE_DEVELOPER_WEBHOOK_SECRET_KEY: Buffer.alloc(32, 2).toString("base64"),
}
/** The MCP address of a public knowledge repository, which takes calls without credentials. */
const REPO = "/mcp/@acme/handbook"
const directory = mkdtempSync(join(tmpdir(), "mirabase-storable-input-"))
let world: World

/** The repository is served with a key, so its app is made after the Space exists. */
async function knowledgeRepoEnv(fixture: World["fixture"]): Promise<Readonly<Record<string, string>>> {
  const key = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read"], allowedSpaceIds: [TREE_SPACE] })
  const manifest = join(directory, "repos.json")
  const url = "https://example.com/handbook"
  writeFileSync(manifest, JSON.stringify({ repos: [{
    owner: "acme", slug: "handbook", space_id: TREE_SPACE, key_env: "MIRABASE_KNOWLEDGE_REPO_KEY_HANDBOOK", title: "Handbook", description: "How to set things up.",
    attribution: "Acme, Handbook", license: { spdx: "CC-BY-4.0", name: "Creative Commons Attribution 4.0", url }, source: { name: "Acme", url },
  }] }))
  return {
    MIRABASE_KNOWLEDGE_REPOS: "on", MIRABASE_KNOWLEDGE_REPOS_FILE: manifest, MIRABASE_KNOWLEDGE_REPO_KEY_HANDBOOK: key.token,
    MIRABASE_KNOWLEDGE_REPOS_SECRET: "knowledge-repos-test-secret-0123456789",
    MIRABASE_KNOWLEDGE_REPOS_IP_RPM: "1000000", MIRABASE_KNOWLEDGE_REPOS_IP_CALLS_PER_DAY: "1000000", MIRABASE_KNOWLEDGE_REPOS_REPO_RPM: "1000000",
  }
}

beforeAll(async () => {
  const env = { ...FEATURES, ...LIMITS, ...KEYS }
  const opened = await openWorld(env)
  world = { ...opened, app: opened.fixture.appWithEnv({ ...ENV, ...env, ...await knowledgeRepoEnv(opened.fixture) }) }
}, 120_000)
afterEach(() => { vi.restoreAllMocks() })
afterAll(async () => {
  await world.fixture.close()
  rmSync(directory, { recursive: true, force: true })
})

/** Text that must be refused wherever it stands: PostgreSQL cannot hold it, or would hold something else. */
const NEVER_TEXT = /: (?:NUL|surrogate)$/u

type Answer = { readonly status: number; readonly text: string }

async function answer(request: { readonly url: string; readonly init: RequestInit }): Promise<Answer> {
  const response = await world.app.request(request.url, request.init)
  return { status: response.status, text: await response.text() }
}

/** Records what a request logs while it is answered, not what the fixture logs between two requests. */
function recorder(): { readonly found: string[]; readonly send: (label: string, request: { readonly url: string; readonly init: RequestInit }) => Promise<Answer> } {
  const found: string[] = []
  let label = ""
  const logged = (event: string, _fields: unknown, error: unknown): void => {
    if (label !== "" && !event.startsWith("metrics.")) found.push(`${label}: logged ${event} (${error instanceof Error ? error.message : ""})`)
  }
  vi.spyOn(log, "error").mockImplementation(logged)
  vi.spyOn(log, "warn").mockImplementation((event, fields, error) => {
    // How long a URL may be depends on how well it compresses, so this one length is left to the database.
    if (event !== "http.unstorable_value" || (error instanceof Error && error.message.includes("entries_canonical_source_idx"))) return
    logged(event, fields, error)
  })
  return {
    found,
    send: async (name, request) => {
      label = name
      try { return await answer(request) } finally { label = "" }
    },
  }
}

/** What went wrong with one write route; empty when every bad value was refused before it reached the database. */
async function scan(route: string): Promise<readonly string[]> {
  const entry = WRITE_ROUTES[route]
  const [method, pattern] = route.split(" ")
  if (entry === undefined || method === undefined || pattern === undefined) throw new Error(route)
  const { found, send } = recorder()
  let requests: readonly RouteRequest[] = await entry.requests(world)
  for (let variant = 0; variant < requests.length; variant += 1) {
    const list = () => [...badRequests(method, pattern, world.admin.token, requests[variant] as RouteRequest)]
    let bad = list()
    for (let index = 0; index < bad.length; index += 1) {
      const request = bad[index]
      if (request === undefined) break
      const { label } = request
      const { status, text } = await send(label, request)
      if (status >= 500 && status !== entry.status) found.push(`${label}: ${text}`)
      if (status >= 300) continue
      if (NEVER_TEXT.test(label)) found.push(`${label}: accepted`)
      requests = await entry.requests(world)
      bad = list()
    }
    // Without this a request that fails for another reason would hide everything behind that check.
    const { status, text } = await send("the valid request", validRequest(method, world.admin.token, requests[variant] as RouteRequest))
    if (entry.status === undefined ? status >= 300 : status !== entry.status) found.push(`the valid request: ${String(status)} ${text}`)
  }
  return found
}

/** Console sign-in, onboarding, team and operator routes are registered by the hosted build only. */
function ownRoutes(methods: readonly string[]): Set<string> {
  const routed = world.app.routes
    .filter((route) => methods.includes(route.method) && route.path.startsWith("/v2/"))
    .map((route) => `${route.method} ${route.path}`)
  return new Set(routed.filter((route) => !/^[A-Z]+ \/v2\/(?:auth|onboarding|operator|team)(?:\/|$)/u.test(route)))
}

test("every route of the developer API is in a table", () => {
  expect(new Set(Object.keys(WRITE_ROUTES))).toEqual(ownRoutes(["POST", "PUT", "PATCH", "DELETE"]))
  expect(new Set(Object.keys(READ_ROUTES))).toEqual(ownRoutes(["GET"]))
})

test.each(Object.keys(WRITE_ROUTES))("%s", async (route) => {
  expect(await scan(route)).toEqual([])
}, 120_000)

test("the read routes", async () => {
  const targets = await readTargets(world)
  const { found, send } = recorder()
  for (const route of Object.keys(READ_ROUTES)) {
    for (const request of badReads(route, world.admin.token, targets)) {
      const label = `${route} ${request.label}`
      const { status, text } = await send(label, request)
      if (status >= 500) found.push(`${label}: ${text}`)
      if (status < 300 && NEVER_TEXT.test(label)) found.push(`${label}: accepted`)
    }
  }
  expect(found).toEqual([])
}, 120_000)

test.each(["/mcp/full", "/mcp/lean", REPO])("the tools of %s", async (path) => {
  const targets = await readTargets(world)
  const { found, send } = recorder()
  const rpc = (method: string, params: unknown) => validRequest("POST", world.admin.token, { path, body: { jsonrpc: "2.0", id: 1, method, params } })
  const listed = JSON.parse((await send("tools/list", rpc("tools/list", {}))).text.replace(/^[^{]*/u, "")) as { result: { tools: readonly Tool[] } }
  expect(listed.result.tools.length).toBeGreaterThan(3)
  for (const tool of listed.result.tools) {
    for (const { label, args } of badCalls(tool, targets)) {
      const { status, text } = await send(label, rpc("tools/call", { name: tool.name, arguments: args }))
      if (status >= 500 || text.includes("internal_error")) found.push(`${label}: ${text}`)
    }
  }
  expect(found).toEqual([])
}, 120_000)

/** A repository records the client's version, so a build with product analytics would store it. */
test("a repository refuses a handshake that cannot be stored before it is recorded", async () => {
  const record = vi.fn(() => Promise.resolve())
  const restore = useHostedPortsForTest({ productEvents: { record } } as unknown as HostedPorts)
  const shake = (version: string) => answer(validRequest("POST", "", { path: REPO, body: {
    jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version } },
  } }))
  try {
    for (const version of ["1\u0000", "1\ud800"]) {
      const { status, text } = await shake(version)
      expect({ status, text }).toMatchObject({ status: 200, text: expect.stringContaining("\"code\":-32600") as string })
    }
    expect(record).not.toHaveBeenCalled()
    expect((await shake("1")).text).toContain("\"protocolVersion\":\"2025-11-25\"")
    expect(record).toHaveBeenCalledOnce()
  } finally {
    restore()
  }
})
