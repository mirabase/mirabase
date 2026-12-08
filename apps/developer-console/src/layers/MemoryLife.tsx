/**
 * The memory layer, made visible: what state each memory is in, how it got there, when an agent was last served it, the
 * values that replaced one another, what was marked down and what was forgotten. Third tab of the Memory page.
 *
 * Live, session-readable: states, `valid_from`/`valid_to`/`replaced_by`, `dormant` marks (where dreaming runs), forget
 * requests with undo, forgotten memories. Shown only where the API sends it: serving times (`served`, proposed) and
 * dreaming settings, runs and proposals (behind the proposed `memory_dreaming` feature).
 */
import { useCallback, useEffect, useMemo, useState } from "react"

import type { Notice } from "../actions.tsx"
import type { Api, ForgetRequest, Space } from "../api.ts"
import type { Memory } from "../space-data.ts"
import { formatDate, formatDateTime, useErrorText } from "../ui.tsx"
import { DREAMING_FEATURE, layersApi, type DreamingState } from "./layers-api.ts"
import {
  DECAY_BANDS, DECAY_STYLE, LIFE_GLYPH, LIFE_STATES, decayOf, extentOf, hasServing, laneOrder, lifeCounts, lifeEvents, lifeStateOf,
  positionOf, ticksOf, valueChains, type DecayBand, type Extent, type LifeState, withLiveServing,
} from "./memory-life.ts"
import { Disclosure } from "./Disclosure.tsx"
import { useLayerText } from "./strings.ts"
import "./layers.css"

const LANES = 40
const CHAINS = 12

function Glyph({ state, band }: { readonly state: LifeState; readonly band?: DecayBand | undefined }) {
  const style = band === undefined ? undefined : DECAY_STYLE[band]
  return (
    <span
      className={`ml-glyph ml-glyph-${state}`} aria-hidden="true"
      style={style === undefined ? undefined : { opacity: style.opacity, borderStyle: style.ring === "none" ? "none" : style.ring }}
      data-ring={style?.ring}
    >
      {LIFE_GLYPH[state]}
    </span>
  )
}

function DecayLegend() {
  const { l } = useLayerText()
  return (
    <div className="ml-legend" role="group" aria-label={l("ml.decay")}>
      <span className="ml-legend-title">{l("ml.decay")}</span>
      {DECAY_BANDS.map((band) => (
        <span key={band} className="ml-legend-item"><Glyph state="in_effect" band={band} />{l(`ml.decay.${band}`)}</span>
      ))}
    </div>
  )
}

function Track({ memory, extent, now }: { readonly memory: Memory; readonly extent: Extent; readonly now: number }) {
  const state = lifeStateOf(memory, now)
  const start = positionOf(memory.valid_from ?? memory.created_at, extent)
  const replacedAt = memory.valid_to === undefined ? undefined : positionOf(memory.valid_to, extent)
  const forgottenAt = memory.forgotten_at === undefined ? undefined : positionOf(memory.forgotten_at, extent)
  const nowAt = positionOf(now, extent)
  const effectEnd = forgottenAt ?? replacedAt ?? nowAt
  const band = decayOf(memory, now)
  const served = memory.served?.last_served_at
  const pct = (value: number) => `${(value * 100).toFixed(2)}%`
  const lineClass = state === "dormant" ? "ml-line ml-line-dormant" : state === "candidate" ? "ml-line ml-line-candidate" : state === "rejected" || state === "superseded" ? "ml-line ml-line-closed" : "ml-line"
  return (
    <div className="ml-track" aria-hidden="true" style={band === undefined ? undefined : { opacity: DECAY_STYLE[band].opacity }}>
      <span className={lineClass} style={{ left: pct(start), width: pct(Math.max(0.004, effectEnd - start)) }} />
      {replacedAt !== undefined && forgottenAt === undefined && <span className="ml-line ml-line-history" style={{ left: pct(replacedAt), width: pct(Math.max(0, nowAt - replacedAt)) }} />}
      <span className="ml-mark ml-mark-start" style={{ left: pct(start) }} />
      {replacedAt !== undefined && <span className="ml-mark ml-mark-replaced" style={{ left: pct(replacedAt) }}>◐</span>}
      {forgottenAt !== undefined && <span className="ml-mark ml-mark-forgotten" style={{ left: pct(forgottenAt) }}>×</span>}
      {served !== undefined && <span className="ml-mark ml-mark-served" style={{ left: pct(positionOf(served, extent)) }}>▲</span>}
      {forgottenAt === undefined && <span className="ml-end" style={{ left: pct(nowAt) }}><Glyph state={state} band={band} /></span>}
    </div>
  )
}

function Lane({ memory, extent, now, open, onToggle, request, onUndo, undoing }: {
  readonly memory: Memory
  readonly extent: Extent
  readonly now: number
  readonly open: boolean
  readonly onToggle: () => void
  readonly request?: ForgetRequest | undefined
  readonly onUndo: (request: ForgetRequest) => void
  readonly undoing: string | undefined
}) {
  const { l, language } = useLayerText()
  const state = lifeStateOf(memory, now)
  const band = decayOf(memory, now)
  const events = lifeEvents(memory)
  const id = `ml-lane-${memory.id.replace(/[^a-zA-Z0-9_-]/gu, "_")}`
  return (
    <li className="ml-lane" data-state={state} data-open={open || undefined}>
      <button type="button" className="ml-lane-head" aria-expanded={open} aria-controls={id} onClick={onToggle}>
        <Glyph state={state} band={band} />
        <span className="ml-lane-text">{memory.text}</span>
        <span className="ml-lane-state">{l(`ml.state.${state}`)}{band === undefined ? "" : ` · ${l(`ml.decay.${band}`)}`}</span>
      </button>
      <Track memory={memory} extent={extent} now={now} />
      <div id={id} className="ml-lane-detail" hidden={!open}>
        <ol className="ml-events">
          {events.map((event) => (
            <li key={`${event.kind}${event.at}`}><span className="ml-event-kind">{l(`ml.event.${event.kind}`)}</span><time dateTime={event.at}>{formatDateTime(event.at, language)}</time></li>
          ))}
        </ol>
        {memory.replaced_by !== undefined && <p className="small">{l("ml.replacedBy", { text: memory.replaced_by.text })}</p>}
        {memory.dormant !== undefined && <p className="small">{l(`ml.dormant.${memory.dormant.reason}`)}</p>}
        {memory.served !== undefined && <p className="small muted">{memory.served.last_served_at === undefined || memory.served.count === 0 ? l("ml.served.never") : memory.served.count === undefined ? l("ml.served.at", { at: formatDateTime(memory.served.last_served_at, language) }) : l("ml.served.count", { n: memory.served.count })}</p>}
        {request !== undefined && (
          <button type="button" className="button button-small button-quiet" disabled={undoing !== undefined} aria-busy={undoing === request.id} onClick={() => { onUndo(request) }}>
            {l(undoing === request.id ? "ml.ledger.undoing" : "ml.ledger.undo")}
          </button>
        )}
      </div>
    </li>
  )
}

function Lanes({ memories, now, requests, onUndo, undoing }: {
  readonly memories: readonly Memory[]
  readonly now: number
  readonly requests: readonly ForgetRequest[]
  readonly onUndo: (request: ForgetRequest) => void
  readonly undoing: string | undefined
}) {
  const { l, language } = useLayerText()
  const [open, setOpen] = useState<string | undefined>(undefined)
  const shown = useMemo(() => laneOrder(memories, LANES, now), [memories, now])
  const extent = useMemo(() => extentOf(shown, now), [shown, now])
  const ticks = useMemo(() => ticksOf(extent), [extent])
  const requestOf = (memory: Memory) => requests.find((request) => request.memories.some((item) => item.id === memory.id))
  if (shown.length === 0) return <p className="muted small">{l("ml.lanes.empty")}</p>
  return (
    <>
      <div className="ml-axis" aria-hidden="true">
        {ticks.filter((tick) => Math.abs(positionOf(tick, extent) - positionOf(now, extent)) > 0.06).map((tick) => <span key={tick} style={{ left: `${(positionOf(tick, extent) * 100).toFixed(2)}%` }}>{formatDate(new Date(tick).toISOString(), language)}</span>)}
        <span className="ml-axis-now" style={{ left: `${(positionOf(now, extent) * 100).toFixed(2)}%` }}>{l("ml.lanes.now")}</span>
      </div>
      <ul className="ml-lanes">
        {shown.map((memory) => (
          <Lane
            key={memory.id} memory={memory} extent={extent} now={now} open={open === memory.id}
            onToggle={() => { setOpen((current) => (current === memory.id ? undefined : memory.id)) }}
            request={requestOf(memory)} onUndo={onUndo} undoing={undoing}
          />
        ))}
      </ul>
      {memories.length > shown.length && <p className="small muted">{l("ml.lanes.count", { shown: shown.length, n: memories.length })}</p>}
    </>
  )
}

function Chains({ memories, now }: { readonly memories: readonly Memory[]; readonly now: number }) {
  const { l, language } = useLayerText()
  const chains = useMemo(() => valueChains(memories, now), [memories, now])
  if (chains.length === 0) return <p className="muted small">{l("ml.chains.empty")}</p>
  return (
    <>
    <ol className="ml-chains">
      {chains.slice(0, CHAINS).map((chain) => (
        <li key={chain.steps[0]?.id} className="ml-chain">
          {chain.steps.map((step, index) => (
            <div key={step.id} className="ml-step" data-current={index === chain.steps.length - 1 || undefined}>
              {index > 0 && <span className="ml-arrow" aria-hidden="true">→</span>}
              <div>
                <p className="ml-step-text"><Glyph state={step.state} />{step.text}</p>
                <p className="small muted">
                  {step.from === undefined ? "" : formatDate(step.from, language)}
                  {step.to === undefined ? ` – ${l("ml.lanes.now")}` : ` – ${formatDate(step.to, language)}`}
                  <span className="visually-hidden"> {l(`ml.state.${step.state}`)}</span>
                </p>
              </div>
            </div>
          ))}
        </li>
      ))}
    </ol>
    {chains.length > CHAINS && <p className="small muted">{l("ml.lanes.count", { shown: CHAINS, n: chains.length })}</p>}
    </>
  )
}

function DownWeighting({ memories, dreaming, onUndoRun, undoingRun, byId }: {
  readonly memories: readonly Memory[]
  readonly dreaming: DreamingState | undefined
  readonly onUndoRun: (id: string) => void
  readonly undoingRun: string | undefined
  readonly byId: ReadonlyMap<string, Memory>
}) {
  const { l, language } = useLayerText()
  const quote = memories.filter((memory) => memory.dormant?.reason === "quote_missing").length
  const unused = memories.filter((memory) => memory.dormant?.reason === "unused").length
  const run = dreaming?.runs.find((item) => item.view !== undefined)
  const view = run?.view
  const max = view === undefined ? 1 : Math.max(view.tokens_before, view.tokens_after, 1)
  return (
    <div className="ml-down">
      <dl className="ml-down-counts">
        <div><dt>{l("ml.down.marked")}</dt><dd className="num">{(quote + unused).toLocaleString("en-US")}</dd></div>
        <div><dt><Glyph state="dormant" />{l("ml.down.quote")}</dt><dd className="num">{quote.toLocaleString("en-US")}</dd></div>
        <div><dt><Glyph state="dormant" />{l("ml.down.unused")}</dt><dd className="num">{unused.toLocaleString("en-US")}</dd></div>
        {dreaming !== undefined && (
          <div><dt>{l("ml.down.mode")}</dt><dd><span className="kn-tag kn-tag-quiet">{l(`ml.down.mode.${dreaming.settings.dormancy}`)}</span></dd></div>
        )}
      </dl>
      {run !== undefined && view !== undefined && (
        <figure className="ml-view">
          <figcaption className="ml-subtitle">{l("ml.down.view")} · {formatDateTime(run.finished_at ?? run.created_at, language)}</figcaption>
          {([["before", view.live_before, view.tokens_before], ["after", view.live_after, view.tokens_after]] as const).map(([which, count, tokens]) => (
            <div key={which} className="ml-view-row">
              <span className="ml-view-label">{l(`ml.down.${which}`)}</span>
              <span className="ml-view-bar" data-which={which}><span style={{ width: `${((tokens / max) * 100).toFixed(1)}%` }} /></span>
              <span className="small num">{l("ml.down.viewLine", { memories: count.toLocaleString("en-US"), tokens: tokens.toLocaleString("en-US") })}</span>
            </div>
          ))}
          <div className="row ml-view-undo">
            {run.status === "undone"
              ? <span className="kn-tag kn-tag-quiet">{l("ml.down.runUndone")}</span>
              : run.undoable && (
                <>
                  <button type="button" className="button button-small button-quiet" disabled={undoingRun !== undefined} aria-busy={undoingRun === run.id} onClick={() => { onUndoRun(run.id) }}>
                    {l(undoingRun === run.id ? "ml.down.undoing" : "ml.down.undo")}
                  </button>
                  {run.undo_expires_at !== undefined && <span className="small muted">{l("ml.down.undoUntil", { time: formatDate(run.undo_expires_at, language) })}</span>}
                </>
              )}
          </div>
        </figure>
      )}
      {dreaming !== undefined && dreaming.proposals.length > 0 && (
        <>
          <h4 className="ml-subtitle">{l("ml.proposals")}</h4>
          <ul className="ml-proposals">
            {dreaming.proposals.map((proposal) => (
              <li key={proposal.id} data-status={proposal.status}>
                <span className="kn-tag">{l(`ml.proposal.${proposal.kind}`)}</span>
                <span className={proposal.status === "open" ? "kn-tag kn-tag-current" : "kn-tag kn-tag-quiet"}>{l(`ml.proposal.${proposal.status}`)}</span>
                {proposal.plan !== undefined && (
                  <span className="ml-proposal-plan">
                    <span><span className="muted small">{l("ml.proposal.keep")} </span>{byId.get(proposal.plan.keep)?.text ?? proposal.plan.keep}</span>
                    {proposal.plan.close.map((id) => (
                      <span key={id} className="ml-proposal-close"><span className="muted small">{l("ml.proposal.close")} </span><s>{byId.get(id)?.text ?? id}</s></span>
                    ))}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}

function Ledger({ requests, direct, onUndo, undoing }: {
  readonly requests: readonly ForgetRequest[]
  readonly direct: number
  readonly onUndo: (request: ForgetRequest) => void
  readonly undoing: string | undefined
}) {
  const { l, language } = useLayerText()
  if (requests.length === 0 && direct === 0) return <p className="muted small">{l("ml.ledger.empty")}</p>
  return (
    <>
      <ol className="ml-ledger">
        {requests.map((request) => (
          <li key={request.id}>
            <div className="ml-ledger-main">
              <p className="ml-ledger-text"><Glyph state="forgotten" />“{request.text}”</p>
              <p className="small">
                <span className="muted">{l("ml.ledger.scope")} </span>
                {request.keywords.map((keyword) => <span key={keyword} className="kn-tag kn-tag-quiet kn-tag-case">{keyword}</span>)}
              </p>
              <p className="small muted">{formatDateTime(request.requested_at, language)}</p>
              <Disclosure label={l("ml.ledger.retired", { n: request.memories.length })}>
                <ul className="ml-ledger-memories">{request.memories.map((memory) => <li key={memory.id}><s>{memory.text}</s></li>)}</ul>
              </Disclosure>
            </div>
            <button type="button" className="button button-small button-quiet" disabled={undoing !== undefined} aria-busy={undoing === request.id} onClick={() => { onUndo(request) }}>
              {l(undoing === request.id ? "ml.ledger.undoing" : "ml.ledger.undo")}
            </button>
          </li>
        ))}
      </ol>
      {direct > 0 && <p className="small muted">{l("ml.ledger.direct", { n: direct })}</p>}
    </>
  )
}

export function MemoryLife({ api, space, memories, features, notify, onChanged }: {
  readonly api: Api
  readonly space: Space
  readonly memories: readonly Memory[]
  readonly features: ReadonlySet<string> | undefined
  readonly notify: (notice: Notice) => void
  readonly onChanged: () => void
}) {
  const { l } = useLayerText()
  const errorText = useErrorText()
  const client = useMemo(() => layersApi(api), [api])
  const [forgotten, setForgotten] = useState<readonly Memory[] | undefined>(undefined)
  const [requests, setRequests] = useState<readonly ForgetRequest[]>([])
  const [dreaming, setDreaming] = useState<DreamingState | undefined>(undefined)
  const [filter, setFilter] = useState<LifeState | undefined>(undefined)
  const [undoing, setUndoing] = useState<string | undefined>(undefined)
  const [undoingRun, setUndoingRun] = useState<string | undefined>(undefined)
  const [now] = useState(() => Date.now())
  const dreamingOn = features?.has(DREAMING_FEATURE) === true

  const load = useCallback(async () => {
    const [found, asked] = await Promise.allSettled([client.forgotten(space.id), api.listForgetRequests(space.id)])
    setForgotten(found.status === "fulfilled" ? found.value.data : undefined)
    setRequests(asked.status === "fulfilled" ? asked.value.data : [])
  }, [api, client, space.id])
  useEffect(() => { void load() }, [load])
  useEffect(() => {
    if (!dreamingOn) { setDreaming(undefined); return }
    client.dreaming(space.id).then(setDreaming, () => { setDreaming(undefined) })
  }, [client, space.id, dreamingOn])

  const all = useMemo(() => withLiveServing([...memories, ...(forgotten ?? [])], dreamingOn), [memories, forgotten, dreamingOn])
  const byId = useMemo(() => new Map(all.map((memory) => [memory.id, memory])), [all])
  const counts = useMemo(() => lifeCounts(all, now), [all, now])
  const shown = useMemo(() => (filter === undefined ? all : all.filter((memory) => lifeStateOf(memory, now) === filter)), [all, filter, now])
  const inRequests = new Set(requests.flatMap((request) => request.memories.map((memory) => memory.id)))
  const direct = (forgotten ?? []).filter((memory) => !inRequests.has(memory.id)).length

  const undo = async (request: ForgetRequest) => {
    setUndoing(request.id)
    try {
      const receipt = await api.undoForgetRequest(request.id)
      notify({ text: l("ml.ledger.undone", { n: receipt.restored.length }) })
      onChanged()
    } catch (caught) {
      notify({ text: errorText(caught), tone: "error" })
    } finally {
      setUndoing(undefined)
      await load()
    }
  }
  const undoRun = async (id: string) => {
    setUndoingRun(id)
    try {
      await client.undoDream(id)
      notify({ text: l("ml.down.undone") })
      onChanged()
      setDreaming(await client.dreaming(space.id))
    } catch (caught) {
      notify({ text: errorText(caught), tone: "error" })
    } finally {
      setUndoingRun(undefined)
    }
  }

  return (
    <div className="ml">
      <section className="ml-section" aria-labelledby="ml-states-title">
        <div className="lx-title-row">
          <h2 id="ml-states-title" className="section-title">{l("ml.states")}</h2>
          <Disclosure help label={l("ml.help")}>
            <p>{l("ml.down.effect")}</p>
            {!hasServing(all) && <p>{l("ml.decay.off")}</p>}
            {forgotten === undefined && <p>{l("ml.ledger.unavailable")}</p>}
            <p>{l("ml.lanes.help")}</p>
          </Disclosure>
        </div>
        <div className="ml-states" role="group" aria-label={l("ml.states")}>
          <button type="button" className="ml-state" aria-pressed={filter === undefined} onClick={() => { setFilter(undefined) }}>
            <span>{l("ml.filter.all")}</span><span className="num">{all.length.toLocaleString("en-US")}</span>
          </button>
          {LIFE_STATES.map((state) => (
            <button
              key={state} type="button" className="ml-state" aria-pressed={filter === state} disabled={counts[state] === 0}
              onClick={() => { setFilter((current) => (current === state ? undefined : state)) }}
            >
              <Glyph state={state} /><span>{l(`ml.state.${state}`)}</span><span className="num">{counts[state].toLocaleString("en-US")}</span>
            </button>
          ))}
        </div>
        {hasServing(all) && <DecayLegend />}
      </section>
      <div className="ml-grid">
        <section className="ml-section ml-lanes-section" aria-labelledby="ml-lanes-title">
          <h2 id="ml-lanes-title" className="section-title">{l("ml.lanes")}</h2>
          <Lanes memories={shown} now={now} requests={requests} onUndo={(request) => { void undo(request) }} undoing={undoing} />
        </section>
        <div className="ml-side">
          <section className="ml-section" aria-labelledby="ml-down-title">
            <h2 id="ml-down-title" className="section-title">{l("ml.down")}</h2>
            <DownWeighting memories={all} dreaming={dreaming} onUndoRun={(id) => { void undoRun(id) }} undoingRun={undoingRun} byId={byId} />
          </section>
          <section className="ml-section" aria-labelledby="ml-ledger-title">
            <h2 id="ml-ledger-title" className="section-title">{l("ml.ledger")}</h2>
            <Ledger requests={requests} direct={direct} onUndo={(request) => { void undo(request) }} undoing={undoing} />
          </section>
        </div>
      </div>
      <section className="ml-section" aria-labelledby="ml-chains-title">
        <h2 id="ml-chains-title" className="section-title">{l("ml.chains")}</h2>
        <Chains memories={all} now={now} />
      </section>
    </div>
  )
}
