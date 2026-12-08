/**
 * The memory layer's lifecycle, as pure functions: which state a memory is in, how long since an agent was last served
 * it, and the chains of values that replaced one another. `MemoryLife.tsx` draws them; `layers.test.ts` tests them.
 *
 * Every state here is one the service records. Nothing is inferred from age alone:
 * - `replaced`: evidence-based memory set `valid_to` (a newer value of the same attribute took effect). Still confirmed.
 * - `superseded`: an edit of the source, or an approved consolidation, closed it.
 * - `dormant`: dreaming marked it (`quote_missing` or `unused`). Left out of `MEMORY.md`, still searchable.
 * - `forgotten`: removed at a user's request or by `DELETE /v2/memories/{id}`. Gone from every read but this list.
 * Down-weighting by recency is ranking inside retrieval and is not reported per memory, so the decay encoding uses only
 * the last time a memory was served, when the deployment reports it.
 */
import type { Memory } from "../space-data.ts"

export const LIFE_STATES = ["in_effect", "candidate", "dormant", "replaced", "superseded", "rejected", "forgotten"] as const
export type LifeState = (typeof LIFE_STATES)[number]

/** A glyph per state, so the state never rests on colour alone. */
export const LIFE_GLYPH: Readonly<Record<LifeState, string>> = {
  in_effect: "●", candidate: "◇", dormant: "◌", replaced: "◐", superseded: "⊘", rejected: "−", forgotten: "×",
}

/** The one state a memory is shown in. A forgotten or closed memory wins over a mark it may still carry. */
export function lifeStateOf(memory: Pick<Memory, "status" | "valid_to" | "dormant" | "forgotten_at">, now = Date.now()): LifeState {
  if ((memory.status as string) === "forgotten" || memory.forgotten_at !== undefined) return "forgotten"
  if (memory.status === "rejected") return "rejected"
  if (memory.status === "superseded") return "superseded"
  if (memory.valid_to !== undefined && Date.parse(memory.valid_to) <= now) return "replaced"
  if (memory.dormant !== undefined) return "dormant"
  if (memory.status === "candidate") return "candidate"
  return "in_effect"
}

export function lifeCounts(memories: readonly Memory[], now = Date.now()): Readonly<Record<LifeState, number>> {
  const counts = Object.fromEntries(LIFE_STATES.map((state) => [state, 0])) as Record<LifeState, number>
  for (const memory of memories) counts[lifeStateOf(memory, now)] += 1
  return counts
}

// ---- decay: time since an agent was last served the memory ----

export const DECAY_BANDS = ["week", "month", "quarter", "idle", "never"] as const
export type DecayBand = (typeof DECAY_BANDS)[number]

/** Days that close each band. 90 is the dormancy rule's idle window (`DORMANCY_IDLE_DAYS`). */
export const DECAY_DAYS: Readonly<Record<Exclude<DecayBand, "idle" | "never">, number>> = { week: 7, month: 30, quarter: 90 }

/**
 * How a band is drawn: opacity of the mark and the style of its ring. The ring carries the meaning on its own (solid,
 * dashed, dotted, none), so the encoding does not depend on telling grey levels apart.
 */
export const DECAY_STYLE: Readonly<Record<DecayBand, { readonly opacity: number; readonly ring: "solid" | "dashed" | "dotted" | "none" }>> = {
  week: { opacity: 1, ring: "solid" },
  month: { opacity: 0.78, ring: "solid" },
  quarter: { opacity: 0.56, ring: "dashed" },
  idle: { opacity: 0.34, ring: "dotted" },
  never: { opacity: 0.34, ring: "none" },
}

/**
 * The band of a memory, or `undefined` when the deployment does not report serving for it (no `served`): the view then
 * draws no decay at all rather than a guess.
 */
export function decayOf(memory: Pick<Memory, "served">, now = Date.now()): DecayBand | undefined {
  if (memory.served === undefined) return undefined
  const last = memory.served.last_served_at
  if (last === undefined || memory.served.count === 0) return "never"
  const days = (now - Date.parse(last)) / 86_400_000
  if (!Number.isFinite(days)) return undefined
  if (days <= DECAY_DAYS.week) return "week"
  if (days <= DECAY_DAYS.month) return "month"
  if (days <= DECAY_DAYS.quarter) return "quarter"
  return "idle"
}

/** Whether any memory carries serving data: the decay legend and encoding appear only then. */
/**
 * The live data adapter for serving: where the deployment runs dreaming, every distilled memory is
 * reported on (`last_served_at`, absent when never served), so it gets `served`; elsewhere nothing is added and the decay
 * view stays hidden. A memory that already has `served` (the demo) is left as it is.
 */
export function withLiveServing(memories: readonly Memory[], dreamingOn: boolean): readonly Memory[] {
  if (!dreamingOn) return memories
  return memories.map((memory) => memory.served !== undefined || !memory.id.startsWith("distill:") ? memory
    : { ...memory, served: memory.last_served_at === undefined ? {} : { last_served_at: memory.last_served_at } })
}

export function hasServing(memories: readonly Pick<Memory, "served">[]): boolean {
  return memories.some((memory) => memory.served !== undefined)
}

// ---- value changes: old value → new value ----

export type ValueStep = { readonly id: string; readonly text: string; readonly from?: string; readonly to?: string; readonly state: LifeState }
export type ValueChain = { readonly steps: readonly ValueStep[]; readonly changedAt: string }

/**
 * Chains of values, oldest first. Links come from `replaced_by` (evidence-based memory: a newer value of an attribute)
 * and `supersedes` (the newer memory names the one it closed). A memory outside the loaded list is still a step when a
 * link names it (`replaced_by` carries its text). Cycles are cut.
 */
export function valueChains(memories: readonly Memory[], now = Date.now()): readonly ValueChain[] {
  const byId = new Map(memories.map((memory) => [memory.id, memory]))
  const next = new Map<string, { readonly id: string; readonly text: string }>()
  for (const memory of memories) {
    if (memory.replaced_by !== undefined) next.set(memory.id, memory.replaced_by)
    if (memory.supersedes !== undefined && !next.has(memory.supersedes)) next.set(memory.supersedes, { id: memory.id, text: memory.text })
  }
  const hasPrevious = new Set([...next.values()].map((link) => link.id))
  const heads = [...next.keys()].filter((id) => !hasPrevious.has(id))
  const chains: ValueChain[] = []
  for (const head of heads) {
    const steps: ValueStep[] = []
    const seen = new Set<string>()
    let id: string | undefined = head
    let text = byId.get(head)?.text ?? ""
    while (id !== undefined && !seen.has(id)) {
      seen.add(id)
      const memory = byId.get(id)
      const link = next.get(id)
      const from = memory?.valid_from ?? memory?.created_at
      const to = memory?.valid_to ?? (link === undefined ? undefined : byId.get(link.id)?.valid_from ?? byId.get(link.id)?.created_at)
      steps.push({
        id, text: memory?.text ?? text, state: memory === undefined ? "in_effect" : lifeStateOf(memory, now),
        ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }),
      })
      text = link?.text ?? ""
      id = link?.id
    }
    if (steps.length > 1) chains.push({ steps, changedAt: steps[steps.length - 2]?.to ?? steps[steps.length - 1]?.from ?? "" })
  }
  return chains.sort((a, b) => b.changedAt.localeCompare(a.changedAt))
}

// ---- the lanes: one memory's life on a shared time axis ----

export type LifeEvent = { readonly kind: "recorded" | "replaced" | "dormant" | "forgotten" | "served"; readonly at: string }

/** The dated events of one memory, in time order. A dormant mark is an event when the API dates it (`marked_at`). */
export function lifeEvents(memory: Memory): readonly LifeEvent[] {
  const events: LifeEvent[] = [{ kind: "recorded", at: memory.valid_from ?? memory.created_at }]
  if (memory.valid_to !== undefined) events.push({ kind: "replaced", at: memory.valid_to })
  if (memory.dormant?.marked_at !== undefined) events.push({ kind: "dormant", at: memory.dormant.marked_at })
  if (memory.forgotten_at !== undefined) events.push({ kind: "forgotten", at: memory.forgotten_at })
  if (memory.served?.last_served_at !== undefined) events.push({ kind: "served", at: memory.served.last_served_at })
  return events.filter((event) => Number.isFinite(Date.parse(event.at))).sort((a, b) => a.at.localeCompare(b.at))
}

export type Extent = { readonly start: number; readonly end: number }

/** The time span the lanes share: first event to `now`, padded so a mark at either end is not cut. */
export function extentOf(memories: readonly Memory[], now = Date.now()): Extent {
  let start = now
  for (const memory of memories) for (const event of lifeEvents(memory)) start = Math.min(start, Date.parse(event.at))
  const span = Math.max(now - start, 86_400_000)
  return { start: start - span * 0.02, end: now + span * 0.02 }
}

/** Where a moment falls on the lanes, from 0 to 1, clamped. */
export function positionOf(at: string | number, extent: Extent): number {
  const time = typeof at === "number" ? at : Date.parse(at)
  if (!Number.isFinite(time) || extent.end <= extent.start) return 0
  return Math.min(1, Math.max(0, (time - extent.start) / (extent.end - extent.start)))
}

/**
 * The memories worth a lane, most telling first: every memory with a life event (forgotten, replaced, closed, dormant,
 * rejected), then candidates, then the rest by most recent. At most `limit`.
 */
export function laneOrder(memories: readonly Memory[], limit: number, now = Date.now()): readonly Memory[] {
  const rank: Readonly<Record<LifeState, number>> = { forgotten: 0, replaced: 1, superseded: 2, dormant: 3, rejected: 4, candidate: 5, in_effect: 6 }
  return [...memories]
    .sort((a, b) => rank[lifeStateOf(a, now)] - rank[lifeStateOf(b, now)] || (b.updated_at ?? "").localeCompare(a.updated_at ?? ""))
    .slice(0, limit)
}

/** Axis ticks: the first of each month for spans over 60 days, else every 7 days from the first whole day (UTC). */
export function ticksOf(extent: Extent): readonly number[] {
  const ticks: number[] = []
  const span = extent.end - extent.start
  const first = new Date(extent.start)
  if (span > 60 * 86_400_000) {
    const cursor = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 1))
    while (cursor.getTime() < extent.end && ticks.length < 24) {
      ticks.push(cursor.getTime())
      cursor.setUTCMonth(cursor.getUTCMonth() + 1)
    }
    return ticks
  }
  const day = Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), first.getUTCDate() + 1)
  for (let at = day; at < extent.end && ticks.length < 24; at += 7 * 86_400_000) ticks.push(at)
  return ticks
}
