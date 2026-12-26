import type { Queryable } from "@mirabase/database"

import { unauthorized } from "../access/auth/errors.js"
import { AGENT_ROLE, isTenantRoot, managementKeyOf, requireCapability, type AuthContext, type Capability } from "../access/auth/index.js"
import { EngineError } from "../engine-error.js"
import { TENANT_ADMIN_ROLE, type DirectoryFacts } from "../governance/policy.js"

/**
 * Management keys (`mb_manage_…`): they create Spaces and change who can use them, and read and write no content.
 *
 * Three walls stand between the key and content, and each holds if the other two fail:
 * 1. No capability: `capabilities` is empty, and every content route requires one.
 * 2. This allowlist: a route that is not listed answers 403. A new route is closed until someone lists it here.
 * 3. An empty Space set: `authSpaceBound` and `spaceAccessMode` (`access/space-access.ts`) bind the key to no Space.
 *
 * The key belongs to the account's Owner and works only while that person is the Owner. `developer-api/
 * management-key.test.ts` reconciles the list with the runtime route table and proves each wall alone.
 */
export const MANAGEMENT_KEY_ROUTES: readonly string[] = [
  "GET /v2/whoami",
  "GET /v2/limits",
  "GET /v2/openapi.yaml",
  "GET /v2/management-keys",
  // The key may revoke itself; the service refuses every other one.
  "DELETE /v2/management-keys/:key_id",
  "GET /v2/spaces",
  "POST /v2/spaces",
  "GET /v2/spaces/:space_id",
  "PUT /v2/spaces/:space_id",
  "PATCH /v2/spaces/:space_id",
  "DELETE /v2/spaces/:space_id",
  "POST /v2/spaces/:space_id/transfer",
  "GET /v2/spaces/:space_id/members",
  "PUT /v2/spaces/:space_id/members/:principal_id",
  "DELETE /v2/spaces/:space_id/members/:principal_id",
  "GET /v2/principals",
  "POST /v2/principals",
  "GET /v2/principals/:principal_id",
  "PATCH /v2/principals/:principal_id",
  "DELETE /v2/principals/:principal_id",
  "GET /v2/api-keys",
  "POST /v2/api-keys",
  "GET /v2/api-keys/:key_id",
  "PATCH /v2/api-keys/:key_id",
  "DELETE /v2/api-keys/:key_id",
  "POST /v2/api-keys/:key_id/rotate",
  "GET /v2/audit/events",
]

/**
 * The MCP endpoint, open only to a key made with `agent_use`. That is a statement of the Owner, not something the server
 * can check: whoever holds the token can call the routes above over REST, an agent included.
 */
export const MANAGEMENT_KEY_AGENT_ROUTES: readonly string[] = ["GET /mcp", "POST /mcp"]

/** Refused to a key made with `agent_use`, over MCP and REST alike: deleting a Space purges its content and cannot be undone. */
export const MANAGEMENT_KEY_PERSON_ROUTES: readonly string[] = ["DELETE /v2/spaces/:space_id"]

const patterns = (routes: readonly string[]): readonly RegExp[] =>
  routes.map((route) => new RegExp(`^${route.replaceAll(/:[a-z_]+/gu, "[^/]+")}$`, "u"))

const ROUTE_PATTERNS = patterns(MANAGEMENT_KEY_ROUTES)
const AGENT_ROUTE_PATTERNS = patterns(MANAGEMENT_KEY_AGENT_ROUTES)
const PERSON_ROUTE_PATTERNS = patterns(MANAGEMENT_KEY_PERSON_ROUTES)

/**
 * Refuses a management key on a route outside the allowlist with 403. Mounted in the developer API middleware before
 * the routes, like `assertMetadataScopeRoute`. Hono dispatches `HEAD` as `GET`, so it is treated as `GET` here too.
 */
export function assertManagementKeyRoute(auth: AuthContext, method: string, path: string): void {
  const management = managementKeyOf(auth)
  if (management === undefined) return
  const request = `${method === "HEAD" ? "GET" : method} ${path}`
  const matches = (list: readonly RegExp[]): boolean => list.some((pattern) => pattern.test(request))
  if (matches(AGENT_ROUTE_PATTERNS)) {
    if (management.agent_use) return
    throw refused("This management key was made without agent_use, so it does not work over MCP. Create one with agent_use, or connect with an API key")
  }
  if (!matches(ROUTE_PATTERNS)) {
    throw refused("A management key creates Spaces and changes who can use them; it cannot read or write content. Use an API key for this operation")
  }
  if (management.agent_use && matches(PERSON_ROUTE_PATTERNS)) {
    throw refused("A management key made with agent_use cannot delete a Space, over MCP or the REST API: delete it in the console or with a management key made without agent_use")
  }
}

function refused(message: string): EngineError {
  return new EngineError("management_key_route_unavailable", 403, message)
}

/**
 * The capability of a governance route, or a management key: it holds no capability, and the allowlist above has
 * already decided that it may call the route.
 */
export function requireCapabilityOrManagement(auth: AuthContext, capability: Capability): void {
  if (managementKeyOf(auth) === undefined) requireCapability(auth, capability)
}

/** What a management key may put on an agent and its keys. Never `knowledge:manage`: that would administer Spaces. */
export const MANAGEMENT_GRANTABLE_CAPABILITIES: readonly Capability[] = [
  "knowledge:read", "knowledge:answer", "knowledge:write", "memory:candidate", "memory:confirm",
]

/**
 * Whom a management key may act on, checked in the action's transaction after the rows are locked. No effect for other
 * credentials. Three rules:
 *
 * - Its principal is still the account's Owner; otherwise 401, as for a revoked key.
 * - Only AI agents, never a person: a key for a person would read what that person reads.
 * - `extend` (issue or rotate a key, change capabilities) only for agents the Owner created or that belong to the
 *   tenant root. An agent an Admin created may hold that Admin's private notes. `reduce` (narrow or revoke a key, remove
 *   the agent) takes authority away and is allowed for every agent.
 */
export async function assertManagementReach(
  db: Queryable, issuer: AuthContext, target: DirectoryFacts | undefined, action: "extend" | "reduce",
): Promise<void> {
  if (managementKeyOf(issuer) === undefined) return
  if (!await isTenantRoot(db, issuer.tenant_id, issuer.principal_id)) throw unauthorized()
  if (target === undefined) return
  if (!target.roles.includes(AGENT_ROLE) || target.roles.includes(TENANT_ADMIN_ROLE)) {
    throw new EngineError("forbidden", 403, "A management key acts on AI agents only, never on a person")
  }
  if (action === "extend" && target.created_by !== null && target.created_by !== issuer.principal_id) {
    throw new EngineError("forbidden", 403, "A management key cannot issue keys for or extend an agent another Admin created")
  }
}
