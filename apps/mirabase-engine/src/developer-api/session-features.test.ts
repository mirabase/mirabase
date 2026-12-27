import { afterAll, beforeAll, describe, expect, test } from "vitest"

import { EngineError } from "../engine-error.js"
import type { HostedExtension, HostedExtensionFactory } from "../cloud-api/hosted-extension.js"
import { createCloudTestFixture, type CloudTestFixture } from "../cloud-api/test-fixture.js"
import { SESSION_FEATURES, type SessionAdmits } from "./deployment-features.js"

// The `console_*` names of `GET /.well-known/mirabase` against what the same app answers a console session. The open
// build has no console sessions, so the extension here brings a small gate of its own: a cookie, a list of open routes,
// and one function that both the gate and the document ask (`HostedExtension.sessionAdmits`).

const ENV = { MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: "test-operator-key" } as const
const ALL_ROUTES = [...SESSION_FEATURES.values()].flat()

function admitsOnly(open: readonly string[]): SessionAdmits {
  const patterns = open.map((route) => new RegExp(`^${route.replaceAll(/:[a-z_]+/gu, "[^/]+")}$`, "u"))
  return (method, path) => patterns.some((pattern) => pattern.test(`${method} ${path}`))
}

/** An extension with a session gate and nothing else. A session acts as the fixture's `alice`. */
function withSessions(admits: SessionAdmits): HostedExtensionFactory {
  return (): HostedExtension => ({
    cors: (closed) => closed,
    consoleOrigin: "https://console.example.test",
    billing: false,
    sessionGate: () => async (context, next) => {
      if (context.req.header("cookie") !== undefined) {
        if (!admits(context.req.method, context.req.path)) {
          throw new EngineError("api_key_required", 403, "this endpoint only accepts an API key")
        }
        const headers = new Headers(context.req.raw.headers)
        headers.set("authorization", "Bearer alice")
        context.req.raw = new Request(context.req.raw, { headers })
      }
      await next()
    },
    sessionAdmits: admits,
    productAnalytics: () => async (_context, next) => { await next() },
    billingMiddleware: () => undefined,
    prepaidRateLimits: undefined,
    registerAccountRoutes: () => undefined,
    registerBillingRoutes: () => undefined,
    publicBaseUrl: "https://api.example.test",
    consoleUrl: "https://console.example.test",
  })
}

let fixture: CloudTestFixture

beforeAll(async () => { fixture = await createCloudTestFixture() }, 120_000)
afterAll(async () => { await fixture.close() })

type App = ReturnType<CloudTestFixture["openDeveloperAppWithEnv"]>

async function reported(app: App): Promise<readonly string[]> {
  const document = await (await app.request("/.well-known/mirabase")).json() as { features: readonly string[] }
  return document.features.filter((name) => name.startsWith("console_"))
}

/** Whether the app refuses a session this route because it is a session. */
async function refusesSession(app: App, route: string): Promise<boolean> {
  const [method = "", template = ""] = route.split(" ")
  const path = template.replace(":space_id", "spc_missing").replaceAll(/:[a-z_]+/gu, "missing")
  const response = await app.request(path, {
    method,
    headers: { cookie: "session=1", "content-type": "application/json" },
    ...(method === "GET" || method === "DELETE" ? {} : { body: "{}" }),
  })
  const code = ((await response.json()) as { error?: { code?: string } }).error?.code
  return response.status === 403 && code === "api_key_required"
}

describe("the names agree with the session gate", () => {
  test("every route behind a name is a route of the developer API", () => {
    const registered = new Set(fixture.openDeveloperAppWithEnv(ENV).routes.map((route) => `${route.method} ${route.path}`))
    expect(ALL_ROUTES.filter((route) => !registered.has(route))).toEqual([])
  })

  test.each([...SESSION_FEATURES])("%s: reported means its routes are open, not reported means one is refused", async (name, routes) => {
    const open = fixture.extendedDeveloperAppWithEnv(ENV, withSessions(admitsOnly(routes)))
    expect(await reported(open)).toEqual([name])
    for (const route of ALL_ROUTES) expect(await refusesSession(open, route), route).toBe(!(routes as readonly string[]).includes(route))

    const [closed = "", ...rest] = routes
    const partly = fixture.extendedDeveloperAppWithEnv(ENV, withSessions(admitsOnly(rest)))
    expect(await reported(partly)).toEqual([])
    expect(await refusesSession(partly, closed)).toBe(true)
  })

  test("the open build has no console sessions and reports none of the names", async () => {
    expect(await reported(fixture.openDeveloperAppWithEnv(ENV))).toEqual([])
  })
})
