/**
 * Home: the one thing that waits for the person, and under it what just changed.
 *
 * Both have their places from the first frame and keep them: a new change takes the place of an old one, nothing is
 * pushed down (`pages/home/NeedsYou.tsx`, `pages/home/Feed.tsx`). The page bar carries Pause, the Undo of the last
 * decision, and Ask, which opens the question field; an address that asks (`q`, `run`, `start=ask`) opens it too.
 * A new Space of someone who sets things up shows Get started instead (`pages/home/Setup.tsx`, or the edition's own),
 * until its three steps are done.
 *
 * Home reads what only it draws (the feed's lists, keys, today's requests, alerts, usage). Failed files and memories
 * to review come from the needs store, which the sidebar and the Space switcher read too. The lists are read again
 * when something changed under them: a decision was sent, a verb ran, an upload finished, a new visit began in a tab
 * that stayed open.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react"

import { edition } from "#edition"
import { ApiError, managesTeam, readAllKeys, type Api, type ApiKey, type BillingAlert, type Session, type Space } from "../api.ts"
import { requesterName, useAgentRequests } from "../agent-activity.ts"
import { parseConnectClient } from "../connect-clients.ts"
import type { HomeSetupProps } from "../edition/types.ts"
import { guideChoiceMade, publishGuide, readGuideHidden, rememberGuideHidden, useGuideStatus } from "../guide-store.ts"
import { formatNumber, useI18n, useStrings } from "../i18n.ts"
import { keptRead, keptWrite } from "../kept.ts"
import { splitKeys } from "../keys-here.ts"
import { browserStorage } from "../mcp-toolsets.ts"
import type { RequestLog } from "../observe/types.ts"
import { fromSpaceSummary } from "../processing.ts"
import { useOpenReviews } from "../review-count.ts"
import { placeHref } from "../routes.ts"
import { writeReason } from "../shell/drop.ts"
import { heldNow, onSettled, undoHeld, useHeldIds, useSettled } from "../shell/held.ts"
import { inList, setLivePaused, useLive, useLivePaused } from "../live.ts"
import { refreshNeeds, useNeeds, useNeedsFailed, visitHomeNeeds, wholeIn } from "../shell/needs-store.ts"
import { askNewSpace } from "../shell/new-space.ts"
import { askUpload, queueUpload, useUploadQueue } from "../shell/upload-store.ts"
import { useSpaces } from "../space-store.ts"
import { useVisit } from "../visit.ts"
import { followLink, spaceHref, useAddress } from "../x/open.ts"
import { PageBar } from "../x/PageBar.tsx"
import type { PageProps } from "../x/types.ts"
import { useCaps } from "../x/use-caps.ts"
import { Ask } from "./home/Ask.tsx"
import { Feed, useFeed } from "./home/Feed.tsx"
import { momentText, PLACES } from "./home/feed-model.ts"
import { actionable, daysLeft, dayStart, KEY_DAYS, NEEDS_CAP, usageOf, type NeedsInput, type Usage } from "./home/needs-model.ts"
import { NeedsYou } from "./home/NeedsYou.tsx"
import { Setup } from "./home/Setup.tsx"
import { HOME_STRINGS } from "./home/strings.ts"
import "./home/home.css"

export type HomeProps = PageProps & { readonly demo: boolean }

/** How long Home waits for the needs and the person's capabilities before it draws without them. */
const WAIT_MS = 2500
/** A file that arrived in the last quarter of an hour and is not ready yet is looked at again this often. */
const PROCESSING_MS = 10_000
const PROCESSING_FOR_MS = 900_000

/** From this many files being read their progress has a line of its own; fewer say it in their rows. */
const MANY = 50

/** A read of Home's own: `undefined` until it answers, `failed` when it could not be read, `off` where there is nothing to read. */
type Read<T> = { readonly state: "loading" | "failed" | "off" } | { readonly state: "ready"; readonly value: T }

/** One read, again on `tick`. `enabled` false is `off` (a Member, an edition without the feature) and asks nothing. */
function useRead<T>(enabled: boolean, load: () => Promise<T | "off">, tick: number): Read<T> {
  const [found, setFound] = useState<Read<T>>({ state: enabled ? "loading" : "off" })
  const latest = useRef(load)
  latest.current = load
  useEffect(() => {
    if (!enabled) { setFound({ state: "off" }); return undefined }
    let stopped = false
    latest.current().then(
      (value) => { if (!stopped) setFound(value === "off" ? { state: "off" } : { state: "ready", value }) },
      () => { if (!stopped) setFound((now) => (now.state === "ready" ? now : { state: "failed" })) },
    )
    return () => { stopped = true }
  }, [enabled, tick])
  return found
}

/** A deployment without the route (404) has nothing to say; any other failure is a failed read. */
async function orOff<T>(read: Promise<T>): Promise<T | "off"> {
  try { return await read } catch (caught) {
    if (caught instanceof ApiError && (caught.status === 404 || caught.status === 403)) return "off"
    throw caught
  }
}

/**
 * The paths of the files a few memories came from. Looked up in the page of files Home has read; a file that is not
 * on it is read by id, once per tab (an entry read is an access event, so only the rows drawn are asked for, and a
 * file several memories came from is asked for once).
 */
function usePaths(api: Pick<Api, "entry">, ids: readonly string[], known: ReadonlyMap<string, string>): (entryId: string) => string | undefined {
  const [read, setRead] = useState<ReadonlyMap<string, string>>(() => new Map())
  const asked = useRef(new Set<string>())
  const wanted = [...new Set(ids)].filter((id) => !known.has(id) && keptRead<string>(`home-path:${id}`) === undefined).join(",")
  useEffect(() => {
    for (const id of wanted.split(",")) {
      if (id === "" || asked.current.has(id)) continue
      asked.current.add(id)
      api.entry(id).then((entry) => {
        const path = entry.file?.path ?? entry.title
        keptWrite(`home-path:${id}`, path)
        setRead((now) => new Map(now).set(id, path))
      }, () => undefined)
    }
  }, [api, wanted])
  return useCallback((entryId: string) => known.get(entryId) ?? read.get(entryId) ?? keptRead<string>(`home-path:${entryId}`), [known, read])
}

/** The files sent to a Space in this tab, once none is waiting or on its way: a hundred files are one change. */
function useSent(spaceId: string): number {
  const queue = useUploadQueue()
  const here = queue.items.filter((item) => item.target.spaceId === spaceId)
  const last = useRef(0)
  if (!here.some((item) => item.state === "waiting" || item.state === "sending")) last.current = here.filter((item) => item.state === "done").length
  return last.current
}

/** The shape of what comes: the question's place, then the eight. */
function Skeleton() {
  const { t } = useI18n()
  return (
    <div className="x-home-skeleton" aria-busy="true" aria-label={t("common.loading")}>
      <div className="x-home-needs"><span className="skeleton" /></div>
      <div className="x-home-changed">
        <div className="x-home-head" />
        {Array.from({ length: PLACES }, (_, row) => <div key={row} className="x-home-row" data-skeleton="true"><span className="skeleton" /></div>)}
      </div>
    </div>
  )
}

/** What the page bar says on Home: the decision that can still be taken back, else Paused, else the last visit. */
function Note({ last }: { readonly last: string }) {
  const { t } = useI18n()
  const s = useStrings(HOME_STRINGS)
  const paused = useLivePaused()
  const waiting = [...useHeldIds()][0]
  const verb = useSettled().get(waiting ?? "")?.verb
  const held = waiting === undefined ? undefined : heldNow()
  if (held === undefined) return <span className="x-home-bar-note" data-testid="home-bar-note">{paused ? s("home.paused") : last}</span>
  return (
    <span className="x-home-bar-note" data-testid="home-bar-note" data-phone="true">
      {verb === "confirm" ? t("x.status.confirmed") : verb === "reject" ? t("status.rejected") : verb === "correct" ? s("home.corrected") : held.label}
      <button type="button" className="x-link" onClick={() => { undoHeld(held.id) }}>{t("x.undo")}</button>
    </span>
  )
}

/** How far the reading of many files has come: files that are done, of all. Nothing for a few. */
function Reading({ api, spaceId, tick }: { readonly api: Api; readonly spaceId: string; readonly tick: number }) {
  const { language } = useI18n()
  const s = useStrings(HOME_STRINGS)
  const read = useRead(true, () => orOff(api.spaceProcessing(spaceId)), tick)
  const progress = read.state === "ready" ? fromSpaceSummary(read.value) : undefined
  if (progress === undefined) return null
  // What search finds already is read: only its follow-up runs on.
  const { queued, processing, searchable, ready, failed } = progress.counts
  const reading = queued + processing
  const all = reading + searchable + ready + failed
  if (reading < MANY) return null
  const done = all - reading
  const number = (n: number): string => formatNumber(n, language)
  return (
    <div className="x-home-reading" data-testid="reading">
      <p><span>{s("home.reading", { n: number(reading) })}</span><span className="x-mono">{s("home.readOf", { n: number(done), m: number(all) })}</span></p>
      <progress max={all} value={done} aria-label={s("home.reading", { n: number(reading) })} />
    </div>
  )
}

export function Home({ api, session, space, spaces, demo }: HomeProps) {
  const { t } = useI18n()
  const s = useStrings(HOME_STRINGS)
  if (space !== undefined) return <SpaceHome key={space.id} api={api} session={session} space={space} demo={demo} />
  return (
    <div className="x-page x-home" data-mode={spaces === "reading" ? "pending" : undefined}>
      <PageBar title={t("nav.home")} />
      <div className="x-home-scroll">
        {spaces === "reading" ? (
          <Skeleton />
        ) : (
          <div className="x-home-nospace" data-testid="no-space">
            <p>{s("home.noSpace")}</p>
            {managesTeam(session) && <button type="button" className="x-button" data-primary="true" onClick={askNewSpace}>{s("home.createSpace")}</button>}
          </div>
        )}
      </div>
    </div>
  )
}

function SpaceHome({ api, session, space, demo }: {
  readonly api: Api
  readonly session: Session
  readonly space: Space
  readonly demo: boolean
}) {
  const { t, language } = useI18n()
  const s = useStrings(HOME_STRINGS)
  const { params, set } = useAddress()
  const manager = managesTeam(session)
  const local = edition.name === "local"
  const paused = useLivePaused()
  const caps = useCaps(api, session, space)
  const visit = useVisit(session.principal_id)

  // ---- What Home reads ----
  const needs = useNeeds(api)
  const needsFailed = useNeedsFailed()
  // `tick` reads everything again (Retry, a new visit); `relisted` only what a change to a record moves.
  const [tick, setTick] = useState(0)
  const [relisted, setRelisted] = useState(0)
  const retry = useCallback(() => { setTick((n) => n + 1); refreshNeeds() }, [])
  const relist = useCallback(() => { setRelisted((n) => n + 1) }, [])
  const lists = tick + relisted
  useEffect(visitHomeNeeds, [])
  const visited = useRef(visit.start)
  useEffect(() => {
    if (visited.current === visit.start) return
    visited.current = visit.start
    retry()
  }, [visit.start, retry])
  useEffect(() => onSettled(relist), [relist])
  useLive(space.id, relist, { hold: inList })
  const sent = useSent(space.id)
  const sentBefore = useRef(sent)
  useEffect(() => {
    if (sent > sentBefore.current) relist()
    sentBefore.current = sent
  }, [sent, relist])
  const [waited, setWaited] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => { setWaited(true) }, WAIT_MS)
    return () => { clearTimeout(timer) }
  }, [])
  const feed = useFeed(api, space.id, local, lists)
  // `Parsing` becomes `12 passages` while the person looks; a file that hangs is not asked about for ever.
  const processing = feed.state === "ready" && !feed.pending && feed.entries.some((item) => (item.knowledge.state === "readable" || item.knowledge.state === "searchable")
    && Date.now() - Date.parse(item.file?.modified_at ?? item.created_at) < PROCESSING_FOR_MS)
  useEffect(() => {
    if (!processing || paused) return undefined
    const timer = setInterval(() => { if (!document.hidden) relist() }, PROCESSING_MS)
    return () => { clearInterval(timer) }
  }, [processing, paused, relist])
  // Today's requests: an agent whose requests fail is a question.
  const since = useMemo(() => dayStart(new Date()).toISOString(), [visit.start])
  const requests = useAgentRequests(api, { enabled: manager, since, cli: local, tick })
  // Only a key that expires soon is a question, here or in another Space.
  const keys = useRead<Awaited<ReturnType<typeof splitKeys<ApiKey>>>>(manager, () => readAllKeys(api).then((list) => {
    const at = new Date()
    return splitKeys(api, space.id, list.filter((key) => key.revoked_at === undefined && (daysLeft(key.expires_at, at) ?? KEY_DAYS + 1) <= KEY_DAYS))
  }), tick)
  const alerts = useRead<{ readonly rows: readonly BillingAlert[]; readonly more: boolean }>(
    manager && edition.UsageBilling !== undefined,
    () => orOff(api.billingAlerts().then((page) => ({ rows: page.data, more: page.next_cursor !== undefined }))), tick,
  )
  const usage = useRead<Usage | undefined>(manager, () => orOff(api.usage().then((page) => usageOf(page.tenant_totals, local))), tick)
  const reviews = useOpenReviews()
  const all = useSpaces(api)
  const names = useMemo(() => (all.spaces === undefined ? undefined : new Map(all.spaces.map((item) => [item.id, item.name]))), [all.spaces])
  // What this person can do something about: nobody is asked for what they may not do.
  const mine = useMemo(() => actionable(needs, caps.granted, new Set([...(all.spaces ?? []), space].filter((item) => item.access_role === "viewer").map((item) => item.id))), [needs, caps.granted, all.spaces, space])

  const paths = useMemo(() => {
    const known = new Map<string, string>()
    if (feed.state === "ready") for (const entry of feed.entries) if (entry.file !== null) known.set(entry.id, entry.file.path)
    return known
  }, [feed])
  // The memories that may be drawn: those shown, and the one that moves up when one of them is decided.
  const sources = feed.state === "loading" ? [] : (mine.review ?? []).filter((memory) => memory.space_id === space.id).slice(0, NEEDS_CAP + 1).flatMap((memory) => (memory.entry_id === undefined ? [] : [memory.entry_id]))
  const pathOf = usePaths(api, sources, paths)

  const agentName = useCallback((row: RequestLog) => requesterName(row, language), [language])
  const input = useMemo<Omit<NeedsInput, "spaceId" | "ignored" | "decided" | "drawn" | "now" | "cap">>(() => ({
    failed: mine.failed, review: mine.review, complete: (needs?.complete ?? true) && !needsFailed,
    completeHere: (needs === undefined || wholeIn(needs, space.id)) && !needsFailed,
    keys: keys.state === "ready" ? keys.value.here : undefined,
    otherKeys: keys.state === "ready" ? keys.value.elsewhere.length : undefined,
    requests: requests.state === "ready" ? requests.rows : undefined,
    requestsFrom: requests.state === "ready" ? requests.from : undefined,
    agentName,
    alerts: alerts.state === "ready" ? alerts.value.rows : undefined,
    alertsMore: alerts.state === "ready" && alerts.value.more,
    usage: usage.state === "ready" ? usage.value : undefined,
    spaceNames: names,
    reviews: local ? reviews : undefined,
  }), [mine, needs, space.id, needsFailed, keys, requests, agentName, alerts, usage, names, local, reviews])
  const checking = (needs === undefined && !needsFailed) || needs?.failedPending === true || needs?.reviewPending === true
    || keys.state === "loading" || alerts.state === "loading" || usage.state === "loading"
  const otherFailure = keys.state === "failed" || alerts.state === "failed" || usage.state === "failed"
    || (all.spaces === undefined && all.error !== undefined)
  const partial = otherFailure || (needs?.failedUnavailable && needs.reviewUnavailable) ? s("home.needs.partial")
    : needs?.reviewUnavailable ? s("home.needs.memories") : needs?.failedUnavailable ? s("home.needs.files")
    : needsFailed ? s("home.needs.partial") : undefined
  // The memories this person is asked about: their rows below carry the question's square.
  const review = useMemo(() => new Set((mine.review ?? []).map((memory) => memory.id)), [mine.review])

  // ---- Get started: shown to whoever sets things up, for a new Space or when they ask for it ----
  const me = session.principal_id
  const storage = browserStorage()
  const guide = useGuideStatus()
  // The steps add content: they are not for someone who only reads this Space.
  const eligible = manager && !demo && space.access_role !== "viewer"
  const hidden = guide?.principalId === me ? guide.hidden : readGuideHidden(storage, me)
  const chosen = !hidden && guideChoiceMade(storage, me)
  const empty = feed.state === "ready" && !feed.pending && !feed.unavailable && !feed.stale && feed.entries.length === 0 && feed.memories.length === 0
  const [progress, setProgress] = useState<0 | 1 | 2 | 3 | undefined>(undefined)
  // The steps were all done before this visit and nobody asked for them: the returning layout, nothing written.
  const [skipped, setSkipped] = useState(false)
  const setupMode: "setup" | "home" | "pending" = !eligible || hidden || (skipped && !chosen) ? "home"
    : chosen || empty ? "setup"
    : feed.state === "loading" ? "pending" : "home"
  // What the steps said first on this showing: done already, or still to do.
  const first = useRef<number | undefined>(undefined)
  if (setupMode !== "setup") first.current = undefined
  useEffect(() => {
    if (eligible) publishGuide({ principalId: me, done: progress ?? 0, total: 3, hidden })
    else publishGuide(undefined)
  }, [eligible, me, progress, hidden])
  const hide = useCallback(() => {
    rememberGuideHidden(browserStorage(), me, true)
    publishGuide({ principalId: me, done: progress ?? 0, total: 3, hidden: true })
  }, [me, progress])
  const onProgress = useCallback((done: 0 | 1 | 2 | 3) => {
    if (first.current === undefined) {
      first.current = done
      if (!guideChoiceMade(browserStorage(), me)) {
        if (done === 3) setSkipped(true)
        // A Space that is being set up stays so across reloads, also once it holds its first file.
        else rememberGuideHidden(browserStorage(), me, false)
      }
    }
    setProgress(done)
  }, [me])
  // Finished on this visit: Home changes to its returning layout. Finished before (the person asked to see the steps
  // again): they stay, ticked, until closed.
  const onDone = useCallback(() => { if (first.current !== 3) hide() }, [hide])
  const Shown: ComponentType<HomeSetupProps> = edition.HomeSetup ?? Setup

  // ---- `?start=`: a setup step, or where that step lives once the steps are gone ----
  const start = params.get("start")
  // A bare `?start` is the first step. A value that names an AI tool is a connect intent: the connect flow opens on it.
  const step = start === "add" || start === "" ? "add" : start === "ask" || start === "connect" ? start : undefined
  const tool = parseConnectClient(start)
  // The step stays known to the setup block after the address has been cleaned, so its control still takes the focus.
  const asked = useRef<typeof step>(undefined)
  if (step !== undefined) asked.current = step
  const askField = useRef<HTMLInputElement>(null)
  // Ask opens on demand and stays open for this visit to the page.
  const named = step === "ask" || params.has("run") || (params.get("q") ?? "") !== ""
  const [asking, setAsking] = useState(named)
  const openAsk = useCallback(() => {
    setAsking(true)
    setTimeout(() => { askField.current?.focus() }, 0)
  }, [])
  useEffect(() => { if (named) setAsking(true) }, [named])
  useEffect(() => {
    if (tool === undefined) return
    set({ start: undefined }, { replace: true })
    followLink(placeHref("agents.connect", { connect: tool }))
  }, [tool, set])
  const capsRead = caps.known || waited
  // Where a file added here lands: the top of the Space, or the folder this person's writes are limited to.
  const folder = space.write_root ?? "/"
  const canAdd = writeReason(caps.fileAdds, caps.known ? [...caps.granted] : undefined, space, folder) === undefined
  // Whose empty Space this is to fill: its owner's and the team's managers', and, where the console adds nothing, every writer's.
  const fills = manager || space.access_role === "owner" || (!caps.fileAdds && space.access_role !== "viewer")
  useEffect(() => {
    if (step === undefined || setupMode === "pending" || (setupMode === "home" && step === "add" && !capsRead)) return
    set({ start: undefined }, { replace: true })
    if (setupMode !== "home") return
    if (step === "ask") openAsk()
    // Where the console adds nothing, content comes through an agent.
    else if (step === "connect" || !caps.fileAdds) followLink(placeHref("agents.connect"))
    else {
      followLink(spaceHref("/files", space.id))
      if (canAdd) askUpload({ spaceId: space.id, folder })
    }
  }, [step, setupMode, set, space.id, capsRead, caps.fileAdds, canAdd, folder, openAsk])

  const picker = useRef<HTMLInputElement>(null)
  const revealed = feed.state !== "loading" && (((needs !== undefined || needsFailed) && caps.known) || waited)
  const now = new Date()
  const setup = setupMode === "setup"

  return (
    <div className="x-page x-home" data-mode={setupMode}>
      <PageBar title={t("nav.home")}>
        {setup ? <span className="x-home-bar-note" data-testid="home-bar-note">{progress === undefined ? "" : s("home.done", { n: progress })}</span> : (
          <>
            <Note last={visit.previous === undefined ? "" : s("home.lastVisit", { date: momentText(visit.previous, now, language) })} />
            <button type="button" className="x-button x-home-bare" data-phone="true" aria-pressed={paused} onClick={() => { setLivePaused(!paused) }}>{s(paused ? "home.resume" : "home.pause")}</button>
            {!asking && <button type="button" className="x-button" data-phone="true" onClick={openAsk}>{s("home.ask.submit")}</button>}
          </>
        )}
      </PageBar>
      <div className="x-home-scroll">
        {!setup && asking && <Ask api={api} spaceId={space.id} spaceName={space.name} pending={setupMode === "pending"} inputRef={askField} />}
        {setup && (
          <>
            <Shown api={api} session={session} spaceId={space.id} start={step ?? asked.current} onProgress={onProgress} onDone={onDone} />
            <p className="x-home-setup-close"><button type="button" className="x-button x-home-bare" data-size="small" onClick={hide}>{t("common.close")}</button></p>
          </>
        )}
        {!setup && (setupMode === "pending" || !revealed) && <Skeleton />}
        {setupMode === "home" && revealed && (
          <>
            <NeedsYou api={api} space={space} caps={caps} input={input} pathOf={pathOf} partial={partial} checking={checking} onRetry={otherFailure ? retry : refreshNeeds} onChanged={relist} />
            <Feed
              data={feed} spaceId={space.id} manager={manager} visit={visit.previous} review={review}
              canAdd={canAdd} onUpload={() => { picker.current?.click() }} memberNote={fills ? undefined : s("home.empty.member", { owner: t("x.spaceOwner") })}
              onRetry={relist}
            />
            {processing && <Reading api={api} spaceId={space.id} tick={lists} />}
            <input
              ref={picker} type="file" multiple hidden tabIndex={-1} aria-hidden="true"
              onChange={(event) => { queueUpload(Array.from(event.target.files ?? []), { spaceId: space.id, folder }); event.target.value = "" }}
            />
          </>
        )}
      </div>
    </div>
  )
}
