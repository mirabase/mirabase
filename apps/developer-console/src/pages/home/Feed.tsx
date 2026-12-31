/**
 * Home's Just changed: eight places that never move, and in each a thing that changed (`feed-model.ts` folds the lists
 * and says what stands where). One place changes at a time, at most one in three seconds, and only when something did
 * change; then all is still. The row under the pointer or with the focus is left alone.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"

import { ApiError, type Api } from "../../api.ts"
import { formatNumber, useI18n, useStrings } from "../../i18n.ts"
import { keptRead, keptWrite } from "../../kept.ts"
import { useLivePaused } from "../../live.ts"
import { placeHref } from "../../routes.ts"
import type { Entry, Memory } from "../../space-data.ts"
import { tallyOf, tallyText } from "../../tally.ts"
import { ageText } from "../../time.ts"
import { useErrorText } from "../../ui.tsx"
import { onLinkClick, recordHref, spaceHref } from "../../x/open.ts"
import { fileName, shownPath } from "../../x/paths.ts"
import type { IconName } from "../../x/types.ts"
import { caughtUp, changedPart, feedRows, firstPlaces, folderOfPath, foldedStates, follows, nextStep, PLACES, type FeedRow, type Place } from "./feed-model.ts"
import { arrive, leave, strike } from "../../motion.ts"
import { HOME_STRINGS } from "./strings.ts"
import { drawnText } from "../../drawn-text.ts"

/** The shortest time between two changes of the picture. */
export const BEAT_MS = 3000
/** How often the ages are written anew. */
const AGE_MS = 30_000

export type FeedLists = {
  readonly entries: readonly Entry[]
  /** False when the Space has more files than the page read: what is counted from it is a lower bound. */
  readonly entriesComplete: boolean
  readonly memories: readonly Memory[]
  readonly memoriesComplete: boolean
  readonly superseded: readonly Memory[]
  /** Local edition: who last changed a file, by entry id. */
  readonly actors: ReadonlyMap<string, string> | undefined
  /** Read earlier in this tab and drawn at once, while the lists are read again. */
  readonly kept?: boolean
  /** The last read failed: these are the lists of the read before it, and nothing counted from them is a total. */
  readonly stale?: boolean
  /** A live first page can be drawn before the other list finishes. Never cache this partial view. */
  readonly pending?: boolean
  /** The primary lists arrived. Older text and actor names can still fill in. */
  readonly enriching?: boolean
  readonly unavailable?: "entries" | "memories"
}

export type FeedData =
  | { readonly state: "loading" }
  | { readonly state: "failed"; readonly error: string }
  | ({ readonly state: "ready" } & FeedLists)

type FeedApi = Pick<Api, "more" | "spaceActivity">

/** Read the two independent lists first. Only a replacement needs the text of an older memory. */
export async function readFeed(api: FeedApi, spaceId: string, withActors: boolean, first?: (lists: FeedLists) => void, signal?: AbortSignal): Promise<FeedLists> {
  const activityRead = withActors ? api.spaceActivity(spaceId).catch(() => undefined) : undefined
  const preview = (entries: readonly Entry[], memories: readonly Memory[]): void => {
    if (entries.length + memories.length > 0) first?.({
      entries, memories, entriesComplete: false, memoriesComplete: false, superseded: [], actors: undefined, pending: true,
    })
  }
  const [files, facts] = await Promise.allSettled([
    api.more("entries", spaceId, undefined, 1).then((page) => { preview(page.items, []); return page }),
    api.more("memories", spaceId, undefined, 1).then((page) => { preview([], page.items); return page }),
  ])
  if (files.status === "rejected" && facts.status === "rejected") throw files.reason
  const entries = files.status === "fulfilled" ? files.value.items : []
  const memories = facts.status === "fulfilled" ? facts.value.items : []
  const ids = new Set(memories.map(({ id }) => id))
  const history = !signal?.aborted && memories.some((item) => item.supersedes !== undefined && !ids.has(item.supersedes))
  const current: FeedLists = {
    entries, entriesComplete: files.status === "fulfilled" && files.value.next === undefined,
    memories, memoriesComplete: facts.status === "fulfilled" && facts.value.next === undefined,
    superseded: [], actors: undefined,
    ...(files.status === "rejected" ? { unavailable: "entries" as const }
      : facts.status === "rejected" ? { unavailable: "memories" as const } : {}),
  }
  if (history || withActors) first?.({ ...current, enriching: true })
  const [superseded, activity] = await Promise.all([
    history ? api.more("superseded", spaceId, undefined, 1).then((page) => page.items).catch(() => []) : [],
    activityRead,
  ])
  let actors: Map<string, string> | undefined
  if (activity !== undefined) {
    const newest = new Map<string, string>()
    actors = new Map()
    for (const actor of activity.data) {
      const name = actor.display_name ?? undefined
      if (name === undefined || name === "") continue
      for (const file of actor.files) {
        if ((newest.get(file.entry_id) ?? "") >= file.changed_at) continue
        newest.set(file.entry_id, file.changed_at)
        actors.set(file.entry_id, name)
      }
    }
  }
  return { ...current, superseded, actors }
}

/**
 * A newer read over the lists on screen. A list that failed keeps its last rows, and older text and actor names stay
 * until the read that fills them in: a refresh must not take away what did not change.
 */
export function mergeFeed(shown: FeedLists | undefined, read: FeedLists): FeedLists {
  if (shown === undefined) return read
  const next: FeedLists = read.unavailable === "entries" ? { ...read, entries: shown.entries, actors: shown.actors }
    : read.unavailable === "memories" ? { ...read, memories: shown.memories, superseded: shown.superseded } : read
  if (!read.enriching) return next
  // The memories on screen are the old text of the ones that replace them now.
  const superseded = [...shown.superseded, ...shown.memories]
  if (read.unavailable === "entries" || shown.actors === undefined) return { ...next, superseded }
  // A name belongs to the version it was read with; a file that changed since waits for the new one.
  const versions = new Map(shown.entries.map((entry) => [entry.id, entry.updated_at]))
  const actors = new Map<string, string>()
  for (const entry of read.entries) {
    const name = shown.actors.get(entry.id)
    if (name !== undefined && versions.get(entry.id) === entry.updated_at) actors.set(entry.id, name)
  }
  return { ...next, superseded, actors }
}

/** The feed's lists for a Space. What was read before in this tab is drawn at once; `tick` reads again. */
export function useFeed(api: FeedApi, spaceId: string | undefined, withActors: boolean, tick: number): FeedData {
  const errorText = useErrorText()
  const keptOf = (id: string | undefined): FeedData => {
    const lists = id === undefined ? undefined : keptRead<FeedLists>(`home-feed:${id}`)
    return lists === undefined ? { state: "loading" } : { state: "ready", ...lists, kept: true }
  }
  const [found, setFound] = useState<{ readonly for: string | undefined; readonly data: FeedData }>(() => ({ for: spaceId, data: keptOf(spaceId) }))
  if (found.for !== spaceId) setFound({ for: spaceId, data: keptOf(spaceId) })
  useEffect(() => {
    if (spaceId === undefined) return undefined
    const controller = new AbortController()
    const { signal } = controller
    let preview: ReturnType<typeof setTimeout> | undefined
    const show = (lists: FeedLists): void => {
      setFound((now) => ({
        for: spaceId, data: { state: "ready", ...mergeFeed(now.for === spaceId && now.data.state === "ready" ? now.data : undefined, lists) },
      }))
    }
    readFeed(api, spaceId, withActors, (lists) => {
      // Avoid drawing half the list for a single frame when both pages arrive together.
      if (signal.aborted) return
      if (!lists.pending) {
        clearTimeout(preview)
        show(lists)
        return
      }
      if (preview !== undefined) return
      preview = setTimeout(() => {
        setFound((now) => now.for === spaceId && now.data.state === "loading"
          ? { for: spaceId, data: { state: "ready", ...lists } } : now)
      }, 120)
    }, signal).then((lists) => {
      clearTimeout(preview)
      if (signal.aborted) return
      if (!lists.unavailable) keptWrite(`home-feed:${spaceId}`, lists)
      show(lists)
    }, (caught: unknown) => {
      clearTimeout(preview)
      if (signal.aborted) return
      const error = caught instanceof ApiError && caught.code === "deadline_exceeded" ? "" : errorText(caught)
      setFound((now) => (now.for === spaceId && now.data.state === "ready" && !now.data.pending
        ? { for: spaceId, data: { ...now.data, stale: true } } : { for: spaceId, data: { state: "failed", error } }))
    })
    return () => { controller.abort(); clearTimeout(preview) }
  }, [api, spaceId, withActors, tick, errorText])
  return found.for === spaceId ? found.data : { state: "loading" }
}

const ROW_ICON: Readonly<Record<FeedRow["type"], IconName>> = { file: "file", files: "folder", memory: "memory" }

/** The rows of the lists, and what stands in the eight places: the lists catch up one place at a time. */
function usePlaces(data: FeedData, spaceId: string, held: (at: number) => boolean): { readonly rows: readonly FeedRow[]; readonly places: readonly Place[] } {
  const paused = useLivePaused()
  const rows = useMemo(() => (data.state !== "ready" ? [] : feedRows({ spaceId, entries: data.entries, memories: data.memories, superseded: data.superseded, actors: data.actors })), [data, spaceId])
  const [places, setPlaces] = useState<readonly Place[]>(() => firstPlaces(rows))
  // The first lists of a visit to the page are what there is, not a change: they are drawn at once, not step by step.
  const settled = useRef(false)
  // The rows drawn that way: kept lists stay unsettled until the read lands, and must not be drawn over and over.
  const drawn = useRef(rows)
  const last = useRef(0)
  const look = useRef(held)
  look.current = held
  useLayoutEffect(() => {
    if (data.state !== "ready") return undefined
    if (!settled.current) {
      if (drawn.current !== rows) setPlaces((now) => caughtUp(now, rows, look.current))
      drawn.current = rows
      settled.current = !data.kept && !data.pending && !data.enriching && !data.unavailable
      return undefined
    }
    if (paused || nextStep(places, rows, () => false) === undefined) return undefined
    let timer: ReturnType<typeof setTimeout>
    const beat = () => {
      const step = document.hidden ? undefined : nextStep(places, rows, look.current)
      // In the background, or the place is under the pointer: looked at again a moment later.
      if (step === undefined) { timer = setTimeout(beat, 1000); return }
      last.current = Date.now()
      setPlaces(step.places)
    }
    timer = setTimeout(beat, Math.max(0, last.current + BEAT_MS - Date.now()))
    return () => { clearTimeout(timer) }
  }, [data, rows, places, paused])
  return { rows, places }
}

type Words = { readonly icon: IconName; readonly href: string; readonly what: ReactNode; readonly who: string; readonly where: string; readonly bad?: boolean }

/** One place. What stood in it leaves, what is there now arrives; a thing that changed again changes where it is. */
function PlaceRow({ row, words, age, fresh, waits, begun, onHeld }: {
  readonly row: FeedRow
  readonly words: Words
  readonly age: string
  /** Changed since the last visit. */
  readonly fresh: boolean
  /** The question above is about it. */
  readonly waits: boolean
  /** The page has been drawn once: a row that joins it now arrives. */
  readonly begun: boolean
  readonly onHeld: (held: boolean) => void
}) {
  const line = useRef<HTMLLIElement>(null)
  const [shown, setShown] = useState({ row, words, age, fresh, waits })
  const next = useRef({ row, words, age, fresh, waits })
  next.current = { row, words, age, fresh, waits }
  const moved = useRef<"new" | "again" | undefined>(begun ? "new" : undefined)
  const other = shown.row.key !== row.key || shown.row.at !== row.at
  useEffect(() => {
    if (!other) return undefined
    if (follows(shown.row, row)) { moved.current = "again"; setShown(next.current); return undefined }
    return leave(line.current, () => { moved.current = "new"; setShown(next.current) })
  }, [other, row, shown.row])
  useEffect(() => {
    const how = moved.current
    moved.current = undefined
    if (how === undefined || line.current === null) return
    arrive(how === "new" ? [...line.current.children] : [...line.current.querySelectorAll("b, .x-home-row-state")], how === "new" ? 8 : -8)
    strike(line.current.querySelector("s"))
  }, [shown.row])
  // The same thing said a little otherwise (an age, a state) is drawn as it is now.
  const now = other ? shown : next.current
  return (
    <li
      ref={line} className="x-home-row" data-type={now.row.type} data-key={now.row.key} data-fresh={now.fresh ? "true" : undefined}
      onPointerEnter={() => { onHeld(true) }} onPointerLeave={() => { onHeld(false) }}
    >
      <span className="x-home-row-mark">
        {now.waits ? <i className="x-home-square" /> : <i className="x-icon" data-icon={now.words.icon} data-size="14" aria-hidden="true" />}
      </span>
      <span className="x-home-row-what">{now.words.what}</span>
      <span className="x-home-row-who" title={now.words.who}>{now.words.who}</span>
      <span className="x-home-row-where" title={now.words.where}>{now.words.where}</span>
      <time className="x-home-row-age" dateTime={now.row.at}>{now.age}</time>
    </li>
  )
}

export function Feed({ data, spaceId, manager, visit, review, canAdd, onUpload, memberNote, onRetry }: {
  readonly data: FeedData
  readonly spaceId: string
  readonly manager: boolean
  /** When the visit before this one ended. */
  readonly visit: string | undefined
  /** The memories this person is asked about. */
  readonly review: ReadonlySet<string>
  /** The person may add files here: an empty feed offers `Upload files`. */
  readonly canAdd: boolean
  readonly onUpload: () => void
  /** What an empty Space says to someone who cannot add to it. */
  /** An empty Space this person cannot fill: whom to ask. `undefined` for those who can connect an agent to it. */
  readonly memberNote: string | undefined
  readonly onRetry: () => void
}) {
  const { t, language } = useI18n()
  const s = useStrings(HOME_STRINGS)
  const list = useRef<HTMLOListElement>(null)
  const over = useRef<number | undefined>(undefined)
  const held = (at: number): boolean => over.current === at || list.current?.children[at]?.contains(document.activeElement) === true
  const begun = useRef(false)
  const ready = data.state === "ready"
  useEffect(() => { begun.current = ready }, [ready])
  const { rows, places } = usePlaces(data, spaceId, held)
  const [, setMinute] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) setMinute((n) => n + 1) }, AGE_MS)
    return () => { clearInterval(timer) }
  }, [])
  const now = new Date()
  const number = (n: number): string => formatNumber(n, language)
  const standing = places.flatMap((row) => (row === undefined ? [] : [row]))
  // Only what this person has not seen yet: the rest is in the lists, and no news.
  const more = visit === undefined || data.state !== "ready" ? 0 : rows.filter((row) => row.at > visit).length - standing.filter((row) => row.at > visit).length
  const whole = data.state === "ready" && data.entriesComplete && data.memoriesComplete && data.stale !== true
  // Who did it is known on the local console only: a column that is always empty is not drawn.
  const named = data.state === "ready" && data.actors !== undefined && data.actors.size > 0

  const stateOf = (entry: Entry): ReactNode => {
    const { state } = entry.knowledge
    if (state === "indexed" || state === "searchable") return null
    return <span className="x-home-row-state" data-tone={state === "failed" ? "bad" : undefined}>{t(state === "failed" ? "state.failed" : "state.readable")}</span>
  }
  const wordsOf = (row: FeedRow): Words => {
    if (row.type === "memory") {
      const { memory } = row
      const text = drawnText(memory.text)
      const was = row.was === undefined ? undefined : drawnText(row.was)
      const part = was === undefined ? undefined : changedPart(was, text)
      const href = recordHref({ kind: "memory", id: memory.id }, spaceId)
      return {
        icon: ROW_ICON.memory, href, who: "",
        where: row.from === "conversation" ? s("home.fromConversation") : row.from?.name ?? "",
        what: (
          <>
            <a className="x-home-row-link" href={href} title={text} onClick={onLinkClick}>
              {part === undefined ? <b>{text}</b> : <>{part.before}<b>{part.is}</b>{part.after}</>}
            </a>
            {was !== undefined && <s>{part?.was ?? was}</s>}
          </>
        ),
      }
    }
    if (row.type === "files") {
      const states = foldedStates(row.entries)
      const href = `${spaceHref("/files", spaceId)}&path=${encodeURIComponent(row.folder === "/" ? "/" : `/${row.folder}`)}`
      return {
        icon: ROW_ICON.files, href, who: row.actor ?? "", where: row.folder,
        what: (
          <>
            <a className="x-home-row-link" href={href} onClick={onLinkClick}><b>{s("home.added", { n: number(row.entries.length) })}</b></a>
            {states.failed > 0 ? <span className="x-home-row-state" data-tone="bad">{s("home.failedCount", { n: number(states.failed) })}</span>
              : states.processing > 0 && <span className="x-home-row-state">{s("home.processing", { n: number(states.processing) })}</span>}
          </>
        ),
      }
    }
    const { entry } = row
    const href = recordHref({ kind: "file", id: entry.id }, spaceId)
    const path = entry.file === null ? undefined : shownPath(entry.file.path)
    return {
      icon: ROW_ICON.file, href, who: row.actor ?? "", where: path === undefined ? "" : folderOfPath(path),
      what: (
        <>
          <a className="x-home-row-link" href={href} title={path ?? entry.title} onClick={onLinkClick}><b className={path === undefined ? undefined : "x-mono"}>{path === undefined ? entry.title : fileName(path)}</b></a>
          <span className="x-home-row-did">{s(row.what === "added" ? "home.wasAdded" : "home.wasChanged")}</span>
          {stateOf(entry)}
        </>
      ),
    }
  }

  return (
    <section className="x-home-changed" data-block="activity" aria-labelledby="x-home-activity">
      <div className="x-home-head">
        <h2 id="x-home-activity" className="x-lab">{s("home.changed")}</h2>
        <span className="x-spacer" />
        {manager ? <a className="x-link" href={placeHref("activity")} onClick={onLinkClick}>{more > 0 ? s("home.moreIn", { n: tallyText(tallyOf(more, whole), language), page: t("nav.activity") }) : t("nav.activity")}</a>
          : more > 0 && <span className="x-home-more">{s("home.more", { n: tallyText(tallyOf(more, whole), language) })}</span>}
      </div>
      {data.state === "loading" && (
        <div className="x-home-rows" aria-busy="true" aria-label={t("common.loading")}>
          {Array.from({ length: PLACES }, (_, row) => <div key={row} className="x-home-row" data-skeleton="true"><span className="skeleton" /></div>)}
        </div>
      )}
      {data.state === "ready" && data.pending && <p className="x-home-state" role="status">{t("common.loading")}</p>}
      {(data.state === "failed" || (data.state === "ready" && (data.stale || data.unavailable))) && (
        <p className="x-home-state" role="alert">
          <span>{data.state === "failed" ? `${s("home.feed.error")} ${data.error}`.trim()
            : data.stale ? s("home.feed.stale") : s(data.unavailable === "entries" ? "home.feed.files" : "home.feed.memories")}</span>
          <button type="button" className="x-button" data-size="small" onClick={onRetry}>{t("common.retry")}</button>
        </p>
      )}
      {data.state === "ready" && !data.pending && !data.stale && !data.unavailable && standing.length === 0 && rows.length === 0 && (
        <p className="x-home-state">
          <span>{canAdd || data.entries.length > 0 ? s("home.feed.empty") : memberNote ?? s("home.empty")}</span>
          {!canAdd && data.entries.length === 0 && memberNote === undefined && <a className="x-link" href={placeHref("agents.connect")} onClick={onLinkClick}>{s("home.setup.connect")}</a>}
          {canAdd && <button type="button" className="x-button" data-size="small" onClick={onUpload}><i className="x-icon" data-icon="upload" data-size="10" aria-hidden="true" />{t("x.uploadFiles")}</button>}
        </p>
      )}
      {data.state === "ready" && (standing.length > 0 || rows.length > 0) && (
        <ol ref={list} className="x-home-rows" data-testid="feed" data-named={named ? "true" : undefined}>
          {places.map((row, at) => (row === undefined
            // Without rows for all the places the list ends early; a place that lost its row keeps its height.
            ? places.slice(at).some((other) => other !== undefined) && <li key={at} className="x-home-row" aria-hidden="true" />
            : (
              <PlaceRow
                key={at} row={row} words={wordsOf(row)} age={ageText(row.at, language, now)} fresh={visit === undefined || row.at > visit}
                begun={begun.current} waits={row.type === "memory" && review.has(row.memory.id)}
                onHeld={(is) => { if (is) over.current = at; else if (over.current === at) over.current = undefined }}
              />
            )))}
        </ol>
      )}
    </section>
  )
}
