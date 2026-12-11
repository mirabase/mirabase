/**
 * The console's pages and the sidebar, in one place the tests can read without mounting the app.
 *
 * The data pages follow the chain the service builds: files are stored, knowledge is
 * extracted from them, memories are distilled from both, and context is what an agent receives. Task records come
 * after context: they are what an agent did with it, and they exist only where the deployment has `experience`.
 *
 * Both editions share every page here except four: Team, Billing and Connected apps are Mirabase Cloud's
 * (`edition/hosted.tsx`), and the processing queue is the local edition's (`edition/local.tsx`). `edition.hasRoute`
 * says which of them an edition has.
 */
import type { MessageKey } from "./i18n.ts"
import { EXPERIENCE_FEATURE } from "./knowledge-api.ts"

export const ROUTES = [
  { path: "/", label: "nav.overview", group: "nav.start" },
  { path: "/quickstart", label: "nav.quickstart", group: "nav.start" },
  { path: "/files", label: "nav.files", group: "nav.data" },
  { path: "/knowledge", label: "nav.knowledge", group: "nav.data" },
  { path: "/memory", label: "nav.memory", group: "nav.data" },
  { path: "/context", label: "nav.context", group: "nav.data" },
  // Only where the deployment has task records (`experience`), see `routeShown`.
  { path: "/tasks", label: "nav.tasks", group: "nav.data" },
  { path: "/keys", label: "nav.keys", group: "nav.manage" },
  { path: "/spaces", label: "nav.spaces", group: "nav.manage" },
  // Only in the hosted edition (`edition.hasRoute`), like Billing and Connected apps below.
  { path: "/team", label: "nav.team", group: "nav.manage" },
  // File changes proposed by agents that write in proposal mode, waiting for a decision (`pages/Reviews.tsx`).
  { path: "/reviews", label: "nav.reviews", group: "nav.manage" },
  { path: "/usage", label: "nav.usage", group: "nav.manage" },
  // Only where the deployment sells tokens (`GET /v2/billing/balance` is not 404), see `Shell`.
  { path: "/billing", label: "nav.billing", group: "nav.manage" },
  // Only where the deployment has MCP OAuth (`GET /v2/oauth/settings` is not 404), see `Shell`.
  { path: "/connections", label: "nav.connections", group: "nav.manage" },
  { path: "/logs", label: "nav.logs", group: "nav.manage" },
  // Only in the local edition (`edition.hasRoute`): the processing queue of the engine `mirabase web` talks to.
  { path: "/processing", label: "nav.processing", group: "nav.manage" },
] as const satisfies readonly { path: string; label: MessageKey; group: MessageKey }[]

export type RoutePath = (typeof ROUTES)[number]["path"]

/** Sidebar groups: how to start, the chain of one Space's data, day-to-day management. */
export const GROUPS = ["nav.start", "nav.data", "nav.manage"] as const satisfies readonly MessageKey[]

/** Pages that lay a list or a graph beside a detail card, wider than the text pages. */
export const WIDE: ReadonlySet<string> = new Set(["/", "/files", "/knowledge", "/memory", "/context", "/tasks", "/logs"])

/**
 * Old addresses that still open a page. The retrieval playground became the Context page; links from request logs
 * (`/playground?trace=…`) keep working.
 */
export const ALIASES: Readonly<Record<string, RoutePath>> = { "/playground": "/context" }

/** The page an address opens, or `/` for one the console does not have. */
export function routeOf(pathname: string): RoutePath {
  return ROUTES.find((route) => route.path === pathname)?.path ?? ALIASES[pathname] ?? "/"
}

/**
 * Whether a page is in the sidebar for this deployment. `features` is `undefined` until the handshake document is
 * read: a page that depends on a feature stays out until then, so it never appears and then goes away.
 */
export function routeShown(path: string, features: ReadonlySet<string> | undefined): boolean {
  if (path === "/tasks") return features?.has(EXPERIENCE_FEATURE) === true
  return true
}
