import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"

import { edition } from "#edition"
import { isAwaitingApproval, managesTeam } from "./api.ts"
import type { ShellProps } from "./edition/types.ts"
import { htmlLang, initialLanguage, languageReady, languageSwitcher, LanguageContext, loadLanguage, rememberLanguage, stringsOf, translator, useI18n, type Language } from "./i18n.ts"
import { navigateTo, watchHistory } from "./nav.ts"
import { knownRoute, pageKey, pageTurn, redirectOf, routeEntry, routeShown, ROUTES, type PageTurn, type RoutePath } from "./routes.ts"
import { bindDrafts } from "./drafts.ts"
import { prefetchFeatures, prefetchMcpSignIn, useFeatures } from "./features.ts"
import { keptRead, keptWrite } from "./kept.ts"
import { useLive, useLiveConnection } from "./live.ts"
import { useOpenReviewsLoader } from "./review-count.ts"
import { loseSession } from "./session-lost.ts"
import { bindSpaceStore, loadSpaces, seedSpaces, spaceState, spaceStoreOwner, useSpaces } from "./space-store.ts"
import { PageHeader, PagePending, Rich, StateBlock, usePageTitle } from "./ui.tsx"
import { useVisitKeeper } from "./visit.ts"
import { NextLink } from "./modules/kit/AppLink.tsx"
import { PageBoundary } from "./page-boundary.tsx"
import { Frame } from "./shell/Frame.tsx"
import { refreshNeeds } from "./shell/needs-store.ts"
import { forgetWork, signOutWith } from "./shell/sign-out.ts"
import { bindStore, dropOldQueries } from "./shell/store.ts"
import { FRAME_STRINGS } from "./shell/strings.ts"
import { adoptSpaceParam, followLink, useCurrentSpace, watchRedirects } from "./x/open.ts"
import type { PageProps } from "./x/types.ts"

// Every page is its own chunk, read when it is first opened: the first screen (sign-in, or the page the address names)
// does not wait for the graph, the Markdown renderer or the pages it does not show. `scripts/bundle-budget.mjs` keeps
// the script the first screen needs under its budget. A chunk that cannot be read (a tab opened before an update, a
// dropped connection) shows `PageBoundary` instead of a blank console.
const PAGES = {
  "/": () => import("./pages/Home.tsx"),
  "/files": () => import("./pages/Files.tsx"),
  "/memory": () => import("./pages/Memory.tsx"),
  "/knowledge": () => import("./pages/Knowledge.tsx"),
  "/reviews": () => import("./pages/Reviews.tsx"),
  "/context": () => import("./pages/Context.tsx"),
  "/agents": () => import("./pages/Agents.tsx"),
  "/activity": () => import("./pages/Activity.tsx"),
  "/spaces": () => import("./pages/Spaces.tsx"),
  "/usage": () => import("./pages/Usage.tsx"),
}
const Home = lazy(() => PAGES["/"]().then((module) => ({ default: module.Home })))
const Files = lazy(() => PAGES["/files"]().then((module) => ({ default: module.Files })))
const Memory = lazy(() => PAGES["/memory"]().then((module) => ({ default: module.Memory })))
const Knowledge = lazy(() => PAGES["/knowledge"]().then((module) => ({ default: module.Knowledge })))
const Reviews = lazy(() => PAGES["/reviews"]().then((module) => ({ default: module.Reviews })))
const Context = lazy(() => PAGES["/context"]().then((module) => ({ default: module.Context })))
const Agents = lazy(() => PAGES["/agents"]().then((module) => ({ default: module.Agents })))
const Activity = lazy(() => PAGES["/activity"]().then((module) => ({ default: module.Activity })))
const Spaces = lazy(() => PAGES["/spaces"]().then((module) => ({ default: module.Spaces })))
const Usage = lazy(() => PAGES["/usage"]().then((module) => ({ default: module.Usage })))
// The Source chain drawer holds the pages, so it is read with the first page, beside it.
const readChain = () => import("./pages/SourceChain.tsx")
const ChainHost = lazy(() => readChain().then((module) => ({ default: module.ChainHost })))

/**
 * The application every edition shares: the API client, the router, the shell (sidebar and pages) and the language.
 * What comes before the shell (sign-in, or reading which key the local server holds) and the pages only one edition
 * has (Team and Billing on Mirabase Cloud, Members locally) are the edition's (`#edition`, see `edition/types.ts`).
 */
export const API_URL = edition.apiUrl

/** The language on screen, for a notice made outside a component. */
let shownLanguage: Language = "en"
let sessionLost = (): void => {}
/** The edition's start-over, called when the API says the session is gone. Returns the function that unregisters it. */
function watchSession(handler: () => void): () => void {
  sessionLost = handler
  return () => { sessionLost = () => {} }
}
const api = edition.createApi(() => {
  const t = translator(shownLanguage)
  loseSession(() => { sessionLost() }, () => ({ text: t("draft.sessionLost"), again: t("draft.reconnect") }))
})
// The feature list decides which pages the sidebar lists, and the MCP sign-in which prompt the connect panel copies;
// read both now, beside the session check (`features.ts`).
void prefetchFeatures(api)
void prefetchMcpSignIn(api)

// An old address is rewritten before the first render, so no page ever reads it (`redirectOf` in `routes.ts`).
if (typeof location !== "undefined") {
  const moved = redirectOf(new URL(location.href))
  if (moved !== undefined) history.replaceState(history.state, "", moved)
  dropOldQueries()
  // The page the address names is read now, beside the session check, not after it. A read that fails here is made
  // again when the page is drawn, and answered there.
  const first = PAGES[knownRoute(location.pathname) as keyof typeof PAGES] as (() => Promise<unknown>) | undefined
  if (first !== undefined) void Promise.all([first(), readChain()]).catch(() => undefined)
}

/** The page the address opens; `undefined` for an address the console has no page for. */
function currentRoute(): RoutePath | undefined {
  return knownRoute(location.pathname)
}

function useRoute(): readonly [RoutePath | undefined, (path: RoutePath) => void] {
  const [route, setRoute] = useState<RoutePath | undefined>(currentRoute)
  useEffect(() => {
    // Registered first: an old address is rewritten (`redirectOf`), then the browser's Back and Forward are asked
    // (`watchHistory`), before the route or any page hears of the move.
    const stopRedirects = watchRedirects()
    const stop = watchHistory()
    const sync = () => { setRoute(currentRoute()) }
    sync()
    addEventListener("popstate", sync)
    return () => { stop(); stopRedirects(); removeEventListener("popstate", sync) }
  }, [])
  // The link to the page you are already on goes through too: its address loses the parameters and the page follows.
  // Through `followLink`: unsaved text in an open record is asked about first, like every other way out.
  const go = useCallback((path: RoutePath) => { followLink(path) }, [])
  return [route, go]
}

/** Why an address shows no page: no such page, a page this role cannot open, or one this deployment does not have. */
export type Blocked = {
  readonly kind: "notFound" | "limited" | "unavailable"
  readonly title: "route.notFound.title" | "route.limited.bodyTeam" | "route.billing.title" | "route.reviews.title" | "route.unavailable.title"
}

/** What to show for an address the session cannot open; `undefined` when it opens a page. */
export function blockedState(current: RoutePath | undefined, allowed: boolean, features: ReadonlySet<string> | undefined, hasRoute: (path: string) => boolean = edition.hasRoute): Blocked | undefined {
  if (current === undefined) return { kind: "notFound", title: "route.notFound.title" }
  if (allowed) return undefined
  if (current === "/reviews" && !hasRoute(current)) return { kind: "unavailable", title: "route.reviews.title" }
  if (!hasRoute(current) || !routeShown(current, features)) {
    return { kind: "unavailable", title: current === "/billing" ? "route.billing.title" : "route.unavailable.title" }
  }
  return { kind: "limited", title: "route.limited.bodyTeam" }
}

/** The page for an address the session cannot open (`blockedState`). */
export function BlockedPage({ state, label, route, team }: {
  readonly state: Blocked
  readonly label?: string | undefined
  /** The known page the session may not open. */
  readonly route?: RoutePath | undefined
  readonly team?: string | undefined
}) {
  const { t } = useI18n()
  const notFound = state.kind === "notFound"
  const own = state.kind === "limited" ? edition.limited : undefined
  const title = own !== undefined ? t(own.title) : state.kind === "limited" && team !== undefined && team !== "" ? t("route.limited.body", { team }) : t(state.title)
  return (
    <>
      {/* Inside the frame the title stands in the page bar (`PageHeader`), like every page's. */}
      {!notFound && route !== undefined
        ? <PageHeader route={route} title={label} />
        : <PageHeader title={notFound || label === undefined ? t("route.notFound.title") : label} />}
      {notFound
        ? <p><NextLink href="/">{t("route.goHome")}</NextLink></p>
        : <StateBlock tone="limited" title={title} action={<NextLink href="/">{t("route.goHome")}</NextLink>}>{own === undefined ? undefined : <Rich text={t(own.body)} />}</StateBlock>}
    </>
  )
}

function Shell({ session, onSignOut, onSession, onClosed }: ShellProps) {
  const { t, language } = useI18n()
  const [current, go] = useRoute()
  // One list of Spaces for every page, read as soon as the shell is drawn.
  // The first sign-in binds before any page reads the store; a later account change binds after the render.
  const account = `${session.tenant_id}:${session.principal_id}`
  // Before a page is drawn: a form must never find the text of the person who used this tab before.
  bindDrafts(account)
  if (spaceStoreOwner() === "") {
    bindSpaceStore(account)
    bindStore(account)
    // The Space the address names is the one the first read is of.
    adoptSpaceParam(current)
    // After a reload of the tab the list it had is drawn until the first read lands.
    const last = keptRead<NonNullable<ReturnType<typeof spaceState>["spaces"]>>("spaces")
    if (last !== undefined) seedSpaces(last)
    // The map of the Space last chosen is asked for beside the list of Spaces, not after it.
    const chosen = spaceState().currentId
    if (current === "/knowledge" && chosen !== undefined) void import("./knowledge-map.ts").then((module) => { module.prefetchMap(api, chosen) }, () => undefined)
  }
  useLayoutEffect(() => {
    // Another account in the same tab: decisions, uploads and counts of the last one are not this one's.
    if (spaceStoreOwner() !== account) forgetWork()
    bindSpaceStore(account)
    bindStore(account)
  }, [account])
  useEffect(() => { loadSpaces(api).catch(() => undefined) }, [account])
  // When this person was last here, for Home's "last visit" (`visit.ts`).
  useVisitKeeper(session.principal_id)
  // Which pages this session sees is the edition's call (role, billing: `edition/hosted.tsx`; what the
  // key may manage: `edition/local.tsx`).
  const pageFilter = edition.usePageFilter(api, session)
  // The optional features of the deployment (`features.ts`); `undefined` until the handshake document is read.
  const features = useFeatures(api)
  const visible = (path: string) => edition.hasRoute(path) && pageFilter(path, "listed") && routeShown(path, features)
  const routes = ROUTES.filter((item) => visible(item.path))
  // A known page this session may not open, and an address with no page, are shown as such on their own address: the
  // address stays, the sidebar marks nothing, and the page says why (never Home in its place).
  const allowed = current !== undefined
    && (visible(current) || (edition.hasRoute(current) && pageFilter(current, "open") && routeShown(current, features)))
  const route: RoutePath | undefined = allowed ? current : undefined
  const blocked = blockedState(current, allowed, features)
  const label = route === undefined ? undefined : t(edition.navLabels?.[route] ?? routeEntry(route).label)
  usePageTitle(blocked === undefined ? label : blocked.kind === "notFound" ? t("route.notFound.title") : t(current === undefined ? "route.notFound.title" : edition.navLabels?.[current] ?? routeEntry(current).label))
  // 版本页面（`edition.Page`）里带查询串的链接走这一条：地址栏换掉，再让路由按 popstate 同步。
  const navigate = useCallback((path: string) => {
    if (navigateTo(path)) scrollTo(0, 0)
  }, [])
  // The Space in view: `?space=` on the pages of a Space, kept the same as the Space store (`x/open.ts`).
  const space = useCurrentSpace(api, route)
  // The sidebar's count of open proposals: read for the Space in view, only where Reviews is listed.
  useOpenReviewsLoader(api, visible("/reviews"), space?.id)
  // What changes in it while the console is open (`live.ts`): the counts of the sidebar follow, and each page its own lists.
  useLiveConnection(api, account, space?.id, !edition.demo)
  useLive(space?.id, refreshNeeds)
  // The page is drawn again for another page and, on a Space page, for another Space; a change of parameters keeps it.
  const turn = useRef<PageTurn | undefined>(undefined)
  turn.current = pageTurn(turn.current, route ?? `blocked:${location.pathname}`, space?.id)
  const key = pageKey(turn.current)
  // Sign-out takes what this browser kept for the account with it (`shell/store.ts`).
  const signOut = useCallback(() => {
    void signOutWith(onSignOut, (files) => confirm(stringsOf(FRAME_STRINGS)(language)("account.signOut.uploads", { n: files })))
  }, [onSignOut, language])
  const known = useSpaces(api).spaces
  useEffect(() => { if (known !== undefined) keptWrite("spaces", known, { reload: true }) }, [known])
  const page: PageProps = { api, session, space, spaces: known === undefined ? "reading" : known.length === 0 ? "none" : "ready", features }
  return (
    // Another account is another console: no page, count or filter of the last one is kept in a component.
    <Frame key={account} api={api} features={features} routes={routes} route={route} pageKey={key} go={go} session={session} space={space} onSignOut={signOut}>
      {/* 换页时整块淡入一次；key 让它跟着路由重新进场。来源链抽屉在页里打开，换页时关上。 */}
      <PageBoundary>
      <Suspense fallback={<div className="page"><PagePending /></div>}>
      <ChainHost api={api} resetKey={key}>
      <div className="page" key={key}>
        {isAwaitingApproval(session) && <p className="note note-warning" role="status">{t("approval.pending")}</p>}
        <PageBoundary>
        <Suspense fallback={<PagePending />}>
          {route === "/" && <Home {...page} demo={edition.demo} />}
          {route === "/files" && <Files {...page} />}
          {route === "/knowledge" && <Knowledge {...page} />}
          {route === "/memory" && <Memory {...page} />}
          {route === "/context" && <Context {...page} />}
          {route === "/agents" && <Agents {...page} />}
          {route === "/activity" && <Activity {...page} />}
          {route === "/spaces" && <Spaces api={api} session={session} />}
          {route === "/reviews" && <Reviews {...page} />}
          {route === "/usage" && <Usage api={api} manages={managesTeam(session)} />}
          {route !== undefined && <edition.Page api={api} route={route} session={session} features={features} navigate={navigate} onSignOut={signOut} onSession={onSession} onClosed={onClosed} />}
        </Suspense>
        </PageBoundary>
        {blocked !== undefined && <BlockedPage state={blocked} label={current === undefined ? undefined : t(edition.navLabels?.[current] ?? routeEntry(current).label)} route={current} team={session.team_name} />}
      </div>
      </ChainHost>
      </Suspense>
      </PageBoundary>
    </Frame>
  )
}

/**
 * `language` is the language to open in, whose messages the entry has already read (`main.tsx`); without it the
 * console works the language out itself (`initialLanguage`) and, if that one's messages are still to be read, shows
 * English until they are. Choosing another language reads its messages first and then switches
 * (`languageSwitcher`).
 */
export function App({ language: start }: { readonly language?: Language }) {
  const [language, setLanguage] = useState<Language>(() => start ?? initialLanguage())
  // Counts the messages read after the console was drawn in their language, so that it is drawn again with them.
  const [arrived, setArrived] = useState(0)
  useEffect(() => {
    if (languageReady(language)) return
    let current = true
    void loadLanguage(language).then((ready) => { if (ready && current) setArrived((count) => count + 1) })
    return () => { current = false }
  }, [language])
  // The tab's title is set per screen (`usePageTitle`): the page, sign-in, terms, consent.
  useEffect(() => {
    document.documentElement.lang = htmlLang(language)
  }, [language])
  const choose = useMemo(() => languageSwitcher((next) => {
    rememberLanguage(next)
    setLanguage(next)
  }), [])
  // `arrived` is listed so that `t` is a new function, and every text is read again, once the messages are here.
  shownLanguage = language
  const value = useMemo(() => ({ language, t: translator(language), setLanguage: choose }), [language, choose, arrived])
  return <LanguageContext.Provider value={value}><edition.Console api={api} Shell={Shell} onSessionLost={watchSession} /></LanguageContext.Provider>
}
