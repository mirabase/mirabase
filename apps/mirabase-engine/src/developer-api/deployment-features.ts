import { developerBillingEnabled, mcpOAuthEnabled, memoryDreamingEnabled, resolveApiKeySealRing } from "./config.js"
import { experienceEnabled } from "./experience-config.js"
import { knowledgeMapEnabled } from "./knowledge-map-config.js"
import { knowledgeTopicsEnabled } from "./knowledge-topics-config.js"
import { memoryLinkingEnabled, memoryProfileEnabled } from "./memory-graph-config.js"

type Env = Readonly<Record<string, string | undefined>>

/**
 * The optional features a `cloud_developer` deployment reports in `GET /.well-known/mirabase` (`features`), so a client
 * can tell "this deployment does not have it" from "this caller may not use it" without probing a route: a console
 * session is refused (403) before routing, whether or not the route exists.
 *
 * A name says what the feature does, never which provider or model runs it. The list is sorted, and names are only
 * added: a client ignores the ones it does not know. Each entry is the same check the feature's own routes and workers
 * use, so the document cannot disagree with the route table. The names of `SESSION_FEATURE_ROUTES` below are added by
 * an edition with console sessions.
 */
const FEATURE_CHECKS = [
  // Prepaid tokens (`MIRABASE_DEVELOPER_BILLING`): the `/v2/billing` routes exist. The console reads it instead of probing
  // `/v2/billing/balance`, which is 404 on a deployment that does not sell tokens.
  ["billing", developerBillingEnabled],
  ["experience", experienceEnabled],
  // Keys shown again (`MIRABASE_API_KEY_SEAL_KEYS`): new keys keep a sealed copy. The console reads it to offer "show
  // this key only when it is issued" before any key exists to tell it so.
  ["key_reveal", (env) => resolveApiKeySealRing(env) !== undefined],
  ["knowledge_map", knowledgeMapEnabled],
  ["knowledge_topics", knowledgeTopicsEnabled],
  // MCP sign-in (`MIRABASE_MCP_OAUTH`): an agent can connect to `/mcp` by signing in instead of with a key. Clients read
  // it here rather than probing `/.well-known/oauth-protected-resource/mcp`, which is 404 without CORS headers when the
  // switch is off, so a browser logs the probe as a failed cross-origin request. An open build refuses to start with it on.
  ["mcp_oauth", mcpOAuthEnabled],
  // Memory consolidation (`MIRABASE_MEMORY_DREAMING`): the dreaming routes, `dormant` with `marked_at`, and
  // `last_served_at` on distilled memories. Dormancy is a Space setting of dreaming, not a switch of its own.
  ["memory_dreaming", memoryDreamingEnabled],
  ["memory_linking", memoryLinkingEnabled],
  ["memory_profile", memoryProfileEnabled],
] as const satisfies readonly (readonly [string, (env: Env) => boolean])[]

/**
 * What a signed-in console session may do on this deployment, and the routes each needs. A console session is a cookie,
 * not a key: the edition's session gate refuses it every route that is not opened to it (`HostedExtension.sessionGate`).
 * A name is reported only when that gate admits all of its routes, asked through `HostedExtension.sessionAdmits`, so a
 * console offers a part without a request that would be refused.
 *
 * A name is about the kind of credential, not about the person: the role, the Space and the state of the account still
 * decide each request. The open build has no console sessions and reports none of them.
 */
const SESSION_FEATURE_ROUTES = [
  // Who changed which files of a Space, summed per principal.
  ["console_activity", ["GET /v2/spaces/:space_id/activity"]],
  // A new file where none is, and a new memory of a Space. Changing what is there is not part of the name.
  ["console_adds", ["PUT /v2/spaces/:space_id/files", "POST /v2/memories"]],
  // The change feed itself.
  ["console_changes", ["GET /v2/spaces/:space_id/changes"]],
  // The content of a file, its versions and the difference between two.
  ["console_file_reads", [
    "GET /v2/entries/:entry_id/content", "GET /v2/entries/:entry_id/versions", "GET /v2/entries/:entry_id/diff",
  ]],
  // Confirm or reject a candidate, correct, forget, and take a forget back.
  ["console_memory_decisions", [
    "POST /v2/memories/:memory_id/review", "POST /v2/memories/:memory_id/correct", "DELETE /v2/memories/:memory_id",
    "POST /v2/memories/:memory_id/restore",
  ]],
  // The people and agents of the account.
  ["console_principals", ["GET /v2/principals", "GET /v2/principals/:principal_id"]],
  // List proposals, read one with its difference, and decide it.
  ["console_reviews", [
    "GET /v2/spaces/:space_id/proposals", "GET /v2/proposals/:proposal_id", "GET /v2/proposals/:proposal_id/diff",
    "POST /v2/proposals/:proposal_id/approve", "POST /v2/proposals/:proposal_id/reject",
  ]],
] as const satisfies readonly (readonly [`console_${string}`, readonly string[]])[]

export type SessionFeature = (typeof SESSION_FEATURE_ROUTES)[number][0]

/** The routes behind each `console_*` name, as `METHOD /route/:template`. */
export const SESSION_FEATURES: ReadonlyMap<SessionFeature, readonly string[]> = new Map<SessionFeature, readonly string[]>(SESSION_FEATURE_ROUTES)

/** Whether the session gate admits a console session to a route (`HostedExtension.sessionAdmits`). */
export type SessionAdmits = (method: string, route: string) => boolean

export type DeploymentFeature = (typeof FEATURE_CHECKS)[number][0] | SessionFeature

export const DEPLOYMENT_FEATURES: readonly DeploymentFeature[] = [...FEATURE_CHECKS.map(([name]) => name), ...SESSION_FEATURES.keys()].sort()

function admitsAll(admits: SessionAdmits, routes: readonly string[]): boolean {
  return routes.every((entry) => {
    const [method = "", route = ""] = entry.split(" ")
    return admits(method, route)
  })
}

export function deploymentFeatures(env: Env, sessionAdmits?: SessionAdmits): readonly DeploymentFeature[] {
  const enabled: DeploymentFeature[] = FEATURE_CHECKS.filter(([, check]) => check(env)).map(([name]) => name)
  if (sessionAdmits !== undefined) {
    for (const [name, routes] of SESSION_FEATURES) if (admitsAll(sessionAdmits, routes)) enabled.push(name)
  }
  return enabled.sort()
}
