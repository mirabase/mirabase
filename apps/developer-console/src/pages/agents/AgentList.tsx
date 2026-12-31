/**
 * The list of the Agents page with the bar over it: agents, API keys and, on a local console, what was found on this
 * computer, as three groups of one list. What stands in the inspector's place (`children`) is beside it.
 *
 * The list is of the Space in view: what reaches it, and what each may do there. The counts, the filters and the lanes
 * are of the same rows. `scope=all` lists every connection of the account, and the access then names the Spaces.
 *
 * What no longer works is left out unless the address asks for it (`view=revoked`). Ticked rows can only be revoked;
 * the bar then holds that verb and its question. The list never says that there is nothing while a part was not read.
 *
 * Where there is room, the access is drawn: a lane per top folder of the Space in view, and the agent's last change on
 * it (`lanes.ts`). A narrow list, a phone, and the list of every Space say the access in words.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"

import { edition } from "#edition"
import { agentActionOf } from "../../agent-activity.ts"
import { managesTeam, type Space } from "../../api.ts"
import { joinNames, joinParts, partGap, useI18n, useStrings, type Language } from "../../i18n.ts"
import { setLivePaused, useLivePaused, useLiveState } from "../../live.ts"
import { useKeys } from "../../shell/keys.ts"
import { useSpaces } from "../../space-store.ts"
import { exactly, tallyOf, tallyText } from "../../tally.ts"
import { ageText, formatShortDate, formatTimestamp } from "../../time.ts"
import { ConfirmFoot } from "../../x/ConfirmFoot.tsx"
import { reasonOfError } from "../../x/errors.ts"
import { FilterBar } from "../../x/FilterBar.tsx"
import { FilterPicker, type PickGroup } from "../../x/FilterPicker.tsx"
import { cutKeys } from "../../x/key-text.ts"
import { List, type Column } from "../../x/List.tsx"
import { hrefOf, onLinkClick, useAddress, withFilters } from "../../x/open.ts"
import { ScopeSwitch, SeeAll } from "../../x/ScopeSwitch.tsx"
import { offerVerbs, useVerbContext, useVerbs, verbSetOf, type VerbScope } from "../../x/registry.ts"
import { fileName, shownPath } from "../../x/paths.ts"
import { SelectionBar } from "../../x/SelectionBar.tsx"
import type { BoardState, IconName, PageProps, VerbChange } from "../../x/types.ts"
import { useCaps } from "../../x/use-caps.ts"
import { VerbButtons, type VerbAsk } from "../../x/VerbButtons.tsx"
import { AGENTS_PATH, connectHref, connectStartOf, type AgentFilters } from "./address.ts"
import { accessText, beyondText, clustersOf, daysLeft, expiresSoon, filterRows, hereText, labelsOf, type AgentItem } from "./agents-view.ts"
import type { AgentSourcesRead } from "./contract.ts"
import { Lane, LaneKey, LanePass, useLaneMotion, useWide, type Join } from "./Lane.tsx"
import { laneLevel, laneOfPath, lastOf, meetingOf, reachIn, REST, rowsIn, type Last, type Reach } from "./lanes.ts"
import { rowName } from "./sources.ts"
import { AGENTS_STRINGS, type AgentsKey } from "./strings.ts"
import { useLanes } from "./use-lanes.ts"
import { Also } from "../../x/Also.tsx"

export type AgentListProps = PageProps & {
  /** `undefined` while the first read runs, and when it failed (`error`). */
  readonly read: AgentSourcesRead | undefined
  /** Every row of the account: the list keeps those of the Space in view. */
  readonly rows: readonly AgentItem[]
  readonly error?: { readonly error: unknown } | undefined
  readonly filters: AgentFilters
  readonly openRow: AgentItem | undefined
  readonly onChanged: () => void
  /** The rows on screen in their order, for Previous and Next of the inspector. */
  readonly onOrder: (ids: readonly string[]) => void
  /** What stands under the list: the management keys. */
  readonly below?: ReactNode
  readonly children: ReactNode
}

type Group = AgentItem["group"]
/** `item`: one agent, key or host. `cluster`: one client with several connections. Neither: the head of a group. */
type Row = { readonly id: string; readonly group: Group; readonly item?: AgentItem; readonly nested?: true; readonly cluster?: readonly AgentItem[]; readonly count?: number }

const GROUPS: readonly { readonly id: Group; readonly label: AgentsKey }[] = [
  { id: "agent", label: "group.agents" }, { id: "key", label: "group.keys" }, { id: "host", label: "group.found" },
]
const NO_IDS: ReadonlySet<string> = new Set()
const DAY_MS = 86_400_000
const DID: Readonly<Record<ReturnType<typeof agentActionOf>, AgentsKey>> = {
  "retrieval.search": "did.search", "retrieval.context": "did.ask", "retrieval.answer": "did.ask", "tree.read": "did.list", "entry.read": "did.read",
  "entry.write": "did.write", "entry.delete": "did.write", "memory.create": "did.memory", "memory.forget": "did.memory", "memory.update": "did.memory",
  "memory.read": "did.memoryRead", "other": "did.other",
}
const idOf = (row: Row): string => row.id
const clusterId = (first: AgentItem, language: Language): string => `client:${first.personId ?? ""}:${rowName(first, language)}`

/** What could not be read, each part by its name. In a list of one Space the members of the others are no part of it. */
function useMissing(read: AgentSourcesRead | undefined, here: Space | undefined): readonly string[] {
  const { t, language } = useI18n()
  const s = useStrings(AGENTS_STRINGS)
  return useMemo(() => {
    if (read === undefined || read.complete) return []
    const lines: string[] = []
    if (read.keysError !== undefined) lines.push(`${s("part.keys")} ${reasonOfError(read.keysError, t, language)}`)
    if (read.signIn === "failed") lines.push(s("part.signin"))
    for (const problem of read.read?.problems ?? []) {
      if (problem.part === "members") {
        const unread = here === undefined ? problem.spaces : read.read?.members.has(here.id) === true ? [] : [here.name]
        const names = joinNames(unread, language)
        if (unread.length > 0) lines.push(unread.length === 1 ? t("agentKeys.problem.membersOne", { names }) : t("agentKeys.problem.members", { count: unread.length, names }))
      } else lines.push(t(problem.part === "clients" ? "agentKeys.problem.clients" : "agentKeys.problem.principals"))
    }
    if (read.read?.truncated === true) lines.push(s("part.cut"))
    const skipped = read.read?.spacesSkipped ?? 0
    if (skipped > 0 && (here === undefined || read.read?.members.has(here.id) !== true)) lines.push(t("agentKeys.spacesSkipped", { count: skipped }))
    // All that is missing is the members of other Spaces: this list is whole.
    const elsewhere = here !== undefined && (skipped > 0 || read.read?.problems.some((problem) => problem.part === "members") === true)
    return lines.length > 0 || elsewhere ? lines : [s("part.title")]
  }, [read, here, t, language, s])
}

export function AgentList(p: AgentListProps) {
  const { api, session, space, read, filters, openRow, onChanged, onOrder } = p
  const { t, language } = useI18n()
  const s = useStrings(AGENTS_STRINGS)
  const { params, set } = useAddress()
  const caps = useCaps(api, session, space)
  const manages = managesTeam(session)
  const self = session.principal_id
  const expiring = filters.expiring && !filters.revoked
  const [closed, setClosed] = useState<ReadonlySet<string>>(NO_IDS)
  const [opened, setOpened] = useState<ReadonlySet<string>>(NO_IDS)
  const [ticked, setTicked] = useState<ReadonlySet<string>>(NO_IDS)
  const [ask, setAsk] = useState<VerbAsk | undefined>(undefined)
  const [focused, setFocused] = useState<string | undefined>(undefined)

  // ---- The Space in view ----
  // An account without a Space has no list but the whole one.
  const all = filters.all || (space === undefined && p.spaces === "none")
  const inView = all ? undefined : space
  const spaceId = inView?.id
  const viewer = useMemo(() => ({ principalId: self, space: read?.spaces.find((one) => one.id === spaceId) }), [self, read, spaceId])
  const rows = useMemo<readonly AgentItem[]>(() => (spaceId === undefined ? p.rows : rowsIn(p.rows, read?.read, spaceId, viewer)), [p.rows, read, spaceId, viewer])

  // ---- The rows ----
  const kept = useMemo(
    () => filterRows(rows, filters, { expiring, language, self, you: s("you") }),
    [rows, filters, expiring, language, self, s],
  )
  const shown = useMemo<readonly Row[]>(() => GROUPS.flatMap(({ id }) => {
    const items = kept.filter((row) => row.group === id)
    if (items.length === 0) return []
    const clusters = clustersOf(items, language)
    return [{ id: `group:${id}`, group: id, count: clusters.length }, ...(closed.has(id) ? [] : clusters.flatMap((cluster): readonly Row[] => {
      const [first] = cluster
      if (first === undefined) return []
      if (cluster.length === 1) return [{ id: first.id, group: id, item: first }]
      const head = clusterId(first, language)
      // The record in the inspector stays in the list.
      const open = opened.has(head) || cluster.some((item) => item.id === openRow?.id)
      return [{ id: head, group: id, cluster }, ...(open ? cluster.map((item) => ({ id: item.id, group: id, item, nested: true as const })) : [])]
    }))]
  }), [kept, closed, opened, openRow?.id, language])
  const order = useMemo(() => shown.flatMap((row) => (row.item?.open === undefined ? [] : [row.id])), [shown])
  useEffect(() => { onOrder(order) }, [order, onOrder])
  const byId = useMemo(() => new Map(shown.map((row) => [row.id, row])), [shown])

  // ---- The lanes ----
  const box = useRef<HTMLDivElement>(null)
  const wide = useWide(box) && !filters.revoked
  // Once drawn they are followed on, also while an open record leaves no room for them.
  const [asked, setAsked] = useState(false)
  useEffect(() => { if (wide) setAsked(true) }, [wide])
  const found = useLanes(api, spaceId, read === undefined ? undefined : rows, { enabled: asked, logs: manages, cli: edition.name === "local" })
  const lanes = wide ? found ?? undefined : undefined
  const drawn = useMemo(() => {
    if (lanes === undefined) return undefined
    const reach = new Map<string, Reach>()
    const last = new Map<string, Last>()
    for (const { item } of shown) {
      const may = item === undefined ? undefined : reachIn(item, read?.read, lanes.spaceId, viewer)
      if (item === undefined || may === undefined) continue
      reach.set(item.id, may)
      const did = lastOf(item, lanes.changes.get(item.id), lanes.logs, lanes.spaceId)
      if (did !== undefined) last.set(item.id, did)
    }
    const meeting = meetingOf(lanes.changes, shown.flatMap((row) => (reach.has(row.id) ? [row.id] : [])), lanes.folders)
    const joins = new Map<string, Join>()
    if (meeting !== undefined) {
      const [from, to] = meeting.rows.map((id) => shown.findIndex((row) => row.id === id))
      for (let index = from ?? 0; index <= (to ?? -1); index += 1) joins.set(shown[index]?.id ?? "", index === from ? "start" : index === to ? "end" : "through")
    }
    return { reach, last, meeting, joins }
  }, [lanes, shown, read, viewer])
  useLaneMotion(box, lanes)
  const paused = useLivePaused()
  const feed = useLiveState()

  // ---- Ticks and verbs ----
  const tickable = useMemo(() => shown.flatMap((row) => (row.item?.status === "active" && row.item.may.revoke ? [row.item] : [])), [shown])
  const picked = useMemo(() => tickable.filter((row) => ticked.has(row.id)), [tickable, ticked])
  // The head's box counts every row of the list, the group rows and those without a box too.
  const selected = useMemo<ReadonlySet<string>>(
    () => (picked.length > 0 && picked.length === tickable.length ? new Set(shown.map(idOf)) : new Set(picked.map((row) => row.id))),
    [picked, tickable, shown],
  )
  const select = useCallback((ids: ReadonlySet<string>) => { setTicked(new Set(tickable.filter((row) => ids.has(row.id)).map((row) => row.id))) }, [tickable])
  const done = useCallback((_change: VerbChange) => { setTicked(NO_IDS); onChanged() }, [onChanged])
  const scope = useMemo<VerbScope>(() => ({ api, spaceId: space?.id, caps, done }), [api, space?.id, caps, done])
  const agentVerbs = useVerbContext<AgentItem>("agent", scope)
  const keyVerbs = useVerbContext<AgentItem>("key", scope)
  const setOf = (row: AgentItem) => {
    const { verbs, ctx } = row.open === "key" ? keyVerbs : agentVerbs
    return verbSetOf(row.open === "key" ? "key" : "agent", verbs, [row], ctx)
  }
  const inHand = useMemo<readonly AgentItem[]>(() => {
    if (picked.length > 0) return picked
    const one = openRow ?? (focused === undefined ? undefined : byId.get(focused)?.item)
    return one?.open === undefined ? [] : [one]
  }, [picked, openRow, focused, byId])
  const hand = useVerbs<AgentItem>(inHand.length > 0 && inHand.every((row) => row.open === "key") ? "key" : "agent", inHand, scope)
  useEffect(() => { offerVerbs(inHand.length === 0 ? undefined : hand) }, [inHand, hand])
  useEffect(() => () => { offerVerbs(undefined) }, [])

  const filtered = filters.q !== "" || filters.kind !== undefined || (filters.access !== undefined && !filters.revoked) || expiring
  const clearFilters = useCallback(() => {
    set({ q: undefined, kind: undefined, access: undefined, expiring: undefined }, { replace: true })
  }, [set])
  useKeys("page", {
    Escape: () => {
      if (ask !== undefined) ask.cancel()
      else if (picked.length > 0) setTicked(NO_IDS)
      else if (filtered) clearFilters()
      else return false
      return undefined
    },
  })

  // ---- The bar ----
  const ended = rows.filter((row) => row.status !== "active").length
  const soon = rows.filter((row) => expiresSoon(row)).length
  const missing = useMissing(read, inView)
  const complete = read !== undefined && missing.length === 0
  // What the filter leaves of the account, and how much works, or ended, that is not in this list.
  const everywhere = useMemo(() => (all ? [] : filterRows(p.rows, filters, { expiring, language, self, you: s("you") }).filter((row) => row.kind !== "host")), [all, p.rows, filters, expiring, language, self, s])
  const outside = useMemo(() => {
    const listed = new Set(rows.map((row) => row.id))
    return all ? [] : p.rows.filter((row) => row.kind !== "host" && !listed.has(row.id))
  }, [all, p.rows, rows])
  const { spaces: known } = useSpaces(api)
  const switchable = space !== undefined && (filters.all || (known?.length ?? 0) > 1 || outside.length > 0)
  const groups: readonly PickGroup[] = [
    ...(manages ? [{ id: "kind", label: s("filter.kind"), options: [{ id: "agent", label: s("group.agents") }, { id: "key", label: s("group.keys") }] }] : []),
    ...(filters.revoked ? [] : [{ id: "access", label: s("filter.access"), options: (["write", "review", "read"] as const).map((id) => ({ id, label: s(`level.${id}`) })) }]),
  ]
  const here = typeof location === "undefined" ? { pathname: AGENTS_PATH, search: "" } : { pathname: location.pathname, search: params.toString() }
  const viewHref = (() => {
    const next = new URLSearchParams(params)
    if (filters.revoked) next.delete("view")
    else { next.set("view", "revoked"); next.delete("access") }
    const query = next.toString()
    return `${AGENTS_PATH}${query === "" ? "" : `?${query}`}`
  })()
  const bar = ask !== undefined
    ? <div className="x-selectionbar"><ConfirmFoot text={ask.text} danger={ask.danger} onConfirm={ask.confirm} onCancel={ask.cancel} {...(ask.returnTo === undefined ? {} : { returnTo: ask.returnTo })} /></div>
    : picked.length > 0
      ? <SelectionBar count={picked.length} set={hand} onClear={() => { setTicked(NO_IDS) }} />
      : (
        <FilterBar
          field={{
            value: filters.q, label: s("filter"), onChange: (value) => { set({ q: value === "" ? undefined : cutKeys(value) }, { replace: true }) },
            found: filters.q === "" || read === undefined ? undefined : s("found", { n: kept.length }),
          }}
          left={(
            <>
              {switchable && <ScopeSwitch name={space.name} all={filters.all} />}
              {groups.length > 0 && (
                <FilterPicker
                  label={t("x.filter")} groups={groups} values={{ kind: filters.kind, access: filters.revoked ? undefined : filters.access }}
                  onPick={(group, option) => { set({ [group]: option }) }}
                />
              )}
            </>
          )}
          chips={manages && !filters.revoked ? [{
            id: "expiring", label: s("expiring"), tone: "bad", on: expiring, onToggle: () => { set({ expiring: expiring ? undefined : "1" }, { replace: true }) },
            ...(soon === 0 ? {} : { count: tallyOf(soon, complete) }),
          }] : []}
          right={(
            <>
              {(filters.revoked || ended > 0) && (
                <a className="x-link" href={viewHref} onClick={onLinkClick}>
                  {filters.revoked ? s("ended.back") : <>{s("ended")} <span className="x-num">{tallyText(tallyOf(ended, complete), language)}</span></>}
                </a>
              )}
              {lanes !== undefined && (paused || (feed !== undefined && feed !== "off")) && (
                <button type="button" className="x-link" aria-pressed={paused} onClick={() => { setLivePaused(!paused) }}>{s(paused ? "resume" : "pause")}</button>
              )}
            </>
          )}
        />
      )

  // ---- The table ----
  const muted = (text: string) => <span>{text}</span>
  const accessOf = (item: AgentItem): string => (item.here === undefined ? accessText(item.access, s) : joinParts([hereText(item.here, s), beyondText(item, s)], language))
  const accessCell = (item: AgentItem): ReactNode => {
    if (item.found !== undefined) {
      return (
        <>
          <span>{t(`agentKeys.hosts.${item.found.status}`)}</span>
          {item.found.status !== "connected" && <a className="x-link" href={hostHref(item)} onClick={onLinkClick}>{s("connect")}</a>}
        </>
      )
    }
    if (item.status !== "active") return muted(s(`status.${item.status}`))
    const phrase = accessOf(item)
    const labels = labelsOf(item)
    const whole = joinParts([phrase, labels], language)
    return <span title={whole}>{whole}</span>
  }
  const expiryCell = (item: AgentItem): ReactNode => {
    const days = daysLeft(item)
    if (item.kind === "host") return null
    // Only an end is worth a word: a key that never expires, and a sign-in whose end is not told, say nothing.
    if (days === undefined || item.expiresAt === undefined) return null
    return <span title={formatTimestamp(item.expiresAt, language)} data-soon={expiresSoon(item) ? "true" : undefined}>{days === 0 ? s("days.today") : s("days", { n: days })}</span>
  }
  const didText = (last: Last): string => last.kind === "change" ? s(`did.${last.op}`, { file: fileName(last.path) })
    : last.kind === "late" ? s("did.late") : last.failed ? s("did.failed") : s(DID[agentActionOf(last.route)])
  const lastCell = (item: AgentItem): ReactNode => {
    if (item.found !== undefined || drawn?.reach.has(item.id) !== true) return accessCell(item)
    const last = drawn.last.get(item.id)
    const labels = labelsOf(item)
    const said = joinParts([labels, last === undefined ? undefined : didText(last)], language)
    const beyond = beyondText(item, s)
    const full = joinParts([last?.kind === "change" ? shownPath(last.path) : said, beyond], language)
    return (
      <span className="x-agt-last" data-last={last === undefined ? undefined : `${last.kind} ${last.at}`} title={full}>
        {said !== "" && <span>{said}</span>}
        {beyond !== undefined && <span className="x-agt-beyond">{said === "" ? beyond.charAt(0).toLocaleUpperCase() + beyond.slice(1) : `${partGap(language)}${beyond}`}</span>}
      </span>
    )
  }
  const lane = (id: string, head: string): Column<Row> => ({
    id: `lane:${id}`, head, ownHead: true, width: "minmax(56px, 1fr)", phone: "hide",
    cell: ({ id: rowId, item }) => {
      if (lanes === undefined || drawn === undefined) return null
      const join = drawn.meeting?.lane === id ? drawn.joins.get(rowId) : undefined
      if (item === undefined || !drawn.reach.has(rowId)) return join === undefined ? null : <LanePass />
      const change = lanes.changes.get(rowId)
      const other = join === undefined || join === "through" ? undefined : byId.get(drawn.meeting?.rows.find((one) => one !== rowId) ?? "")?.item
      return (
        <Lane
          id={id} level={laneLevel(drawn.reach.get(rowId), lanes.folders, id)} join={join} met={other === undefined ? undefined : rowName(other, language)}
          here={change === undefined || laneOfPath(lanes.folders, change.path) !== id ? undefined : Date.now() - Date.parse(change.at) < DAY_MS ? "now" : "before"}
        />
      )
    },
  })
  // The last action is of this Space, a later request may have been for another one.
  const seenAt = (item: AgentItem): string | undefined => [drawn?.last.get(item.id)?.at, item.lastSeenAt].filter((at) => at !== undefined).toSorted((a, b) => Date.parse(a) - Date.parse(b)).at(-1)
  const { others = [], more = false, loose = false } = lanes?.folders ?? {}
  const columns: readonly Column<Row>[] = [
    ...(lanes === undefined ? [] : [
      ...lanes.folders.shown.map((name) => lane(name, name)),
      ...(others.length > 0 || more ? [lane(REST, s(more ? "lane.more" : "lane.others", { n: others.length }))] : loose ? [lane(REST, s("lane.top"))] : []),
    ]),
    lanes !== undefined ? { id: "last", head: s("col.last"), width: "minmax(180px, 2fr)", phone: "line", cell: (row) => (row.cluster !== undefined ? clusterBeyond(row.cluster) : row.item === undefined ? null : lastCell(row.item)) }
    : { id: "access", head: s("col.access"), width: "minmax(180px, 2fr)", phone: "line", cell: (row) => (row.cluster !== undefined ? clusterAccess(row.cluster) : row.item === undefined ? null : accessCell(row.item)) },
    {
      id: "seen", head: s("col.seen"), width: "88px", hideBelow: 700, phone: "hide",
      cell: ({ item, cluster }) => {
        if (cluster === undefined && (item === undefined || item.kind === "host")) return null
        const at = (cluster ?? (item === undefined ? [] : [item])).flatMap((one) => seenAt(one) ?? []).toSorted().at(-1)
        return at === undefined ? muted("–") : <span title={formatTimestamp(at, language)}>{ageText(at, language)}</span>
      },
    },
    filters.revoked
      ? { id: "ended", head: s("col.ended"), width: "76px", align: "end", phone: "side", cell: ({ item }) => (item?.endedAt === undefined ? null : <span title={formatTimestamp(item.endedAt, language)}>{formatShortDate(item.endedAt, language)}</span>) }
      : { id: "expires", head: s("col.expires"), width: "72px", align: "end", phone: "side", cell: ({ item }) => (item === undefined ? null : expiryCell(item)) },
  ]
  const clusterAccess = (cluster: readonly AgentItem[]): ReactNode => {
    const phrases = new Set(cluster.map((item) => (item.status === "active" ? accessOf(item) : s(`status.${item.status}`))))
    return muted(phrases.size === 1 ? [...phrases][0] ?? "" : s("cluster.mixed"))
  }
  /** A closed group row draws no lanes: that one of its connections reaches more is said all the same. */
  const clusterBeyond = (cluster: readonly AgentItem[]): ReactNode => (cluster.some((item) => beyondText(item, s) !== undefined) ? clusterAccess(cluster) : null)
  const hostHref = (item: AgentItem): string => withFilters(connectHref(connectStartOf(item.found?.host ?? "")), here)
  const nameOf = (row: Row): string => (row.cluster?.[0] !== undefined ? rowName(row.cluster[0], language)
    : row.nested === true && row.item?.keyName !== undefined ? row.item.keyName : row.item === undefined ? s(GROUPS.find((group) => group.id === row.group)?.label ?? "group.agents") : rowName(row.item, language))
  const linkOf = (row: Row): string => {
    const { item } = row
    if (item === undefined) return `${AGENTS_PATH}${here.search === "" ? "" : `?${here.search}`}`
    return item.open === undefined ? hostHref(item) : hrefOf(AGENTS_PATH, { kind: item.open, id: item.id }, params)
  }
  const afterName = (row: Row): ReactNode => {
    const { item } = row
    if (row.cluster?.[0] !== undefined) {
      const [first] = row.cluster
      const whose = first.personId === self ? s("you") : first.person
      return <Also className="x-agt-who">{joinParts([whose, s("cluster.count", { n: row.cluster.length })].filter((part) => part !== undefined), language)}</Also>
    }
    if (item === undefined) return <span className="x-row-after x-num">{tallyText(row.group === "host" ? exactly(row.count ?? 0) : tallyOf(row.count ?? 0, complete), language)}</span>
    const who = item.personId === undefined ? undefined : item.personId === self ? s("you") : item.person
    // Two agents of one name: the day each connected tells them apart.
    const extra = [row.nested === true ? undefined : who, row.nested === true ? undefined : item.keyName, (item.twin === true || row.nested === true) && item.createdAt !== undefined ? formatShortDate(item.createdAt, language) : undefined, item.older === true ? s("older") : undefined].filter((part) => part !== undefined)
    return extra.length === 0 ? null : <Also className="x-agt-who">{joinParts(extra, language)}</Also>
  }
  const toggle = (row: Row) => {
    if (row.cluster !== undefined) {
      setOpened((now) => {
        const next = new Set(now)
        if (!next.delete(row.id)) next.add(row.id)
        return next
      })
      return
    }
    setClosed((now) => {
      const next = new Set(now)
      if (!next.delete(row.group)) next.add(row.group)
      return next
    })
  }

  const clear = <button type="button" className="x-button" onClick={clearFilters}>{t("common.clearFilters")}</button>
  // What the list of this Space leaves out, in the view it is in: what works, or what ended.
  const elsewhere = outside.filter((row) => (row.status !== "active") === filters.revoked)
  const alone = inView !== undefined && !filters.revoked && elsewhere.length > 0 && !rows.some((row) => row.kind !== "host" && row.status === "active")
  const noneHere = inView === undefined ? "" : s("none.here", { space: inView.name, n: tallyText(tallyOf(elsewhere.length, complete), language) })
  const state: BoardState = p.error !== undefined ? { kind: "error", title: s("failed"), message: reasonOfError(p.error.error, t, language), retry: onChanged }
    // With room for the lanes the list waits for them: nothing moves aside when they come.
    : read === undefined || (wide && spaceId !== undefined && found === undefined) || (wide && !asked) ? { kind: "loading" }
      : shown.length > 0 ? { kind: "ready" }
        : !manages && read.signIn === "none" ? { kind: "denied", title: s("denied") }
          : filtered && p.rows.length > 0 ? { kind: "empty", title: s("none"), action: <>{clear}{everywhere.length > 0 && <SeeAll />}</> }
            : alone ? { kind: "empty", title: noneHere, action: <SeeAll /> }
            : !complete ? { kind: "empty", title: s("none.unread") }
              : filters.revoked ? { kind: "empty", title: s("none.ended"), ...(elsewhere.length > 0 ? { action: <SeeAll /> } : {}) }
                : rows.length > 0 ? { kind: "empty", title: s("none.active") }
                  : { kind: "empty", title: s(manages ? "empty" : "empty.member") }

  return (
    <>
      {bar}
      <div className="x-split">
        <div className="x-split-main">
          {missing.length > 0 && (
            <div className="x-agt-unread" role="alert">
              <span>{missing.join(" ")}</span>
              <button type="button" className="x-link" onClick={onChanged}>{t("common.retry")}</button>
            </div>
          )}
          {/* Only what could be connected is listed: the Space itself has no agent yet. */}
          {alone && !filtered && state.kind === "ready" && <div className="x-agt-unread x-agt-none"><span>{noneHere}</span><SeeAll /></div>}
          <div
            ref={box} className="x-agt-list"
            onClickCapture={(event) => {
              // A group's name opens and closes it, as the rest of its row does; with a modifier key the link is the browser's.
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || !(event.target instanceof Element)) return
              const link = event.target.closest("a.x-row-link")
              const row = byId.get(link?.closest<HTMLElement>("tr[data-row]")?.dataset["row"] ?? "")
              if (link === null || row === undefined || row.item !== undefined) return
              event.preventDefault()
              event.stopPropagation()
              toggle(row)
            }}
          >
            <List<Row>
              rows={shown} idOf={idOf} nameOf={nameOf} hrefOf={linkOf} columns={columns} label={s("title")} state={state} openId={openRow?.id}
              tree={{ levelOf: (row) => (row.nested === true ? 2 : row.item === undefined && row.cluster === undefined ? 0 : 1),
                expanded: (row) => (row.cluster !== undefined ? opened.has(row.id) || row.cluster.some((item) => item.id === openRow?.id) : row.item === undefined ? !closed.has(row.group) : undefined), toggle }}
              iconOf={(row): IconName => (row.group === "key" ? "key" : "agent")} afterName={afterName}
              markOf={(row) => (row.cluster !== undefined ? "fixed" : row.item === undefined ? undefined : tickable.includes(row.item) ? undefined : "fixed")}
              onFocusRow={(row) => { setFocused(row?.id) }}
              {...(lanes !== undefined && state.kind === "ready" ? { foot: <LaneKey /> } : {})}
              {...(tickable.length > 0 ? { selected, onSelect: select } : {})}
              menuOf={(row) => (row.item?.open === undefined ? null : <VerbButtons set={setOf(row.item)} list="menu" max={0} onAsk={setAsk} />)}
            />
          </div>
          {!manages && state.kind !== "denied" && read !== undefined && <p className="x-agt-note x-agt-scope">{t("agents.memberScope")}</p>}
          {p.below}
        </div>
        {p.children}
      </div>
    </>
  )
}
