import { readFileSync } from "node:fs"

import { describe, expect, test } from "vitest"

import { DEPLOYMENT_FEATURES, SESSION_FEATURES, deploymentFeatures } from "./deployment-features.js"

const ALL_OPEN_SWITCHES = {
  MIRABASE_DEVELOPER_API: "on", MIRABASE_KNOWLEDGE_MAP: "on", MIRABASE_MEMORY_LINKING: "on", MIRABASE_MEMORY_PROFILE: "on",
}

/**
 * What each name promises a console, written out here and not read from `SESSION_FEATURES`: a route dropped from that
 * table would leave the name reported while a session is refused that part. A console that sees `console_reviews` offers
 * Approve and Reject, so a session that may only read proposals needs a name of its own, not a shorter row.
 */
const PROMISED: Readonly<Record<string, readonly string[]>> = {
  console_activity: ["GET /v2/spaces/:space_id/activity"],
  console_adds: ["PUT /v2/spaces/:space_id/files", "POST /v2/memories"],
  console_changes: ["GET /v2/spaces/:space_id/changes"],
  console_file_reads: [
    "GET /v2/entries/:entry_id/content", "GET /v2/entries/:entry_id/versions", "GET /v2/entries/:entry_id/diff",
  ],
  console_memory_decisions: [
    "POST /v2/memories/:memory_id/review", "POST /v2/memories/:memory_id/correct", "DELETE /v2/memories/:memory_id",
    "POST /v2/memories/:memory_id/restore",
  ],
  console_principals: ["GET /v2/principals", "GET /v2/principals/:principal_id"],
  console_reviews: [
    "GET /v2/spaces/:space_id/proposals", "GET /v2/proposals/:proposal_id", "GET /v2/proposals/:proposal_id/diff",
    "POST /v2/proposals/:proposal_id/approve", "POST /v2/proposals/:proposal_id/reject",
  ],
}
const NAMES = Object.keys(PROMISED)
const everyRoute = new Set(Object.values(PROMISED).flat())
const consoleNames = (features: readonly string[]): readonly string[] => features.filter((name) => name.startsWith("console_"))

/** The rows of the table in `docs/configuration.md`: each name with the `METHOD /route` entries of its last column. */
function documentedRoutes(): Readonly<Record<string, readonly string[]>> {
  const page = readFileSync(new URL("../../../../docs/configuration.md", import.meta.url), "utf8")
  const rows = [...page.matchAll(/^\| `(console_[a-z_]+)` \|.*\|(.*)\|$/gmu)]
  return Object.fromEntries(rows.map(([, name = "", routes = ""]) => [
    name, [...routes.matchAll(/`([A-Z]+ \/[^`]*)`/gu)].map(([, route = ""]) => route.replaceAll(/\{([a-z_]+)\}/gu, ":$1")),
  ]))
}

/** A session gate that opens exactly these routes. */
const gateOf = (open: ReadonlySet<string>) => (method: string, route: string): boolean => open.has(`${method} ${route}`)

describe("the console_* names of the handshake document", () => {
  test("are the seven a console looks for", () => {
    expect([...SESSION_FEATURES.keys()]).toEqual(NAMES)
    expect(DEPLOYMENT_FEATURES).toEqual([...DEPLOYMENT_FEATURES].sort())
    expect(DEPLOYMENT_FEATURES).toEqual(expect.arrayContaining(NAMES))
  })

  test.each(Object.entries(PROMISED))("%s stands for exactly the routes a console calls for it", (name, routes) => {
    expect(new Map<string, readonly string[]>(SESSION_FEATURES).get(name)).toEqual(routes)
  })

  test("docs/configuration.md lists the same routes", () => {
    expect(documentedRoutes()).toEqual(PROMISED)
  })

  test("an edition without console sessions reports none, whatever else it runs", () => {
    const features = deploymentFeatures(ALL_OPEN_SWITCHES)
    expect(features).toEqual(["knowledge_map", "memory_linking", "memory_profile"])
  })

  test("a gate that opens nothing adds none, and one that opens every route adds all, in order", () => {
    expect(deploymentFeatures(ALL_OPEN_SWITCHES, () => false)).toEqual(deploymentFeatures(ALL_OPEN_SWITCHES))
    const features = deploymentFeatures(ALL_OPEN_SWITCHES, gateOf(everyRoute))
    expect(consoleNames(features)).toEqual(NAMES)
    expect(features).toEqual([...features].sort())
  })

  test.each(Object.entries(PROMISED))("%s follows its own routes: all open reports it, any one closed does not", (name, routes) => {
    expect(consoleNames(deploymentFeatures({}, gateOf(new Set(routes))))).toEqual([name])
    for (const closed of routes) {
      const open = new Set([...everyRoute].filter((route) => route !== closed))
      expect(consoleNames(deploymentFeatures({}, gateOf(open))), closed).toEqual(NAMES.filter((other) => other !== name))
    }
  })
})
