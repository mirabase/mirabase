/**
 * One lane of one row on the Agents page: the line says what the agent may do in that folder, the figure on it that
 * its last change was there, and a line across the rows joins two agents whose last changes are to one file.
 */
import { useLayoutEffect, useRef, useState, type RefObject } from "react"

import { useStrings } from "../../i18n.ts"
import { arrive, slide } from "../../motion.ts"
import type { LaneLevel } from "./lanes.ts"
import { AGENTS_STRINGS } from "./strings.ts"

/** The lanes need this much width; a narrower list says the access in words. */
export const LANES_MIN = 960

/** Whether the list has room for lanes; `false` where nothing has a layout. Known before the first paint. */
export function useWide(box: RefObject<HTMLElement | null>): boolean {
  const [wide, setWide] = useState(false)
  useLayoutEffect(() => {
    const element = box.current
    if (element === null) return undefined
    const measure = () => { setWide(element.clientWidth >= LANES_MIN) }
    measure()
    if (typeof ResizeObserver !== "function") return undefined
    const watcher = new ResizeObserver(measure)
    watcher.observe(element)
    return () => { watcher.disconnect() }
  }, [box])
  return wide
}

export type Join = "start" | "through" | "end"

export function Lane({ id, level, here, join, met }: {
  readonly id: string
  readonly level: LaneLevel | undefined
  /** Its last change was in this lane: `now` within a day, `before` earlier. */
  readonly here?: "now" | "before" | undefined
  readonly join?: Join | undefined
  /** The agent it met here. */
  readonly met?: string | undefined
}) {
  const s = useStrings(AGENTS_STRINGS)
  const words = s(level === undefined ? "phrase.none" : `level.${level}`)
  const whole = met === undefined ? words : `${words}. ${s("lane.met", { name: met })}`
  return (
    <span className="x-agt-lane" data-lane={id} data-level={level} data-join={join} title={whole}>
      {here !== undefined && <i className="x-icon x-agt-at" data-icon="agent" data-when={here} aria-hidden="true" />}
      <span className="visually-hidden">{whole}</span>
    </span>
  )
}

/** A bare join between the two rows: the line passes a group's name too. */
export function LanePass() {
  return <span className="x-agt-lane" data-join="through" aria-hidden="true" />
}

/** The three lines and what they mean, under the list. */
export function LaneKey() {
  const s = useStrings(AGENTS_STRINGS)
  return (
    <span className="x-agt-key">
      {(["write", "review", "read"] as const).map((level) => <span key={level}><i data-level={level} aria-hidden="true" />{s(`level.${level}`)}</span>)}
    </span>
  )
}

/** The lane a figure stood in, and which action was the last. */
type Stood = { readonly lane: string | undefined; readonly last: string | undefined }

/**
 * Moves what changed, and only that: a figure slides from the lane it stood in, a new last action comes in. `stamp`
 * is another value when the changes are; the first drawing, and a list drawn anew, move nothing.
 */
export function useLaneMotion(box: RefObject<HTMLElement | null>, stamp: unknown): void {
  const before = useRef<ReadonlyMap<string, Stood>>(new Map())
  useLayoutEffect(() => {
    const now = new Map<string, Stood>()
    for (const row of box.current?.querySelectorAll<HTMLElement>("tr[data-row]") ?? []) {
      const last = row.querySelector<HTMLElement>(".x-agt-last")
      if (last === null) continue
      const figure = row.querySelector(".x-agt-at")
      const id = row.dataset["row"] ?? ""
      const stands: Stood = { lane: figure?.closest<HTMLElement>("[data-lane]")?.dataset["lane"], last: last.dataset["last"] }
      now.set(id, stands)
      const old = before.current.get(id)
      if (old === undefined) continue
      if (figure !== null && old.lane !== undefined && old.lane !== stands.lane) {
        const from = [...row.querySelectorAll<HTMLElement>("[data-lane]")].find((lane) => lane.dataset["lane"] === old.lane)
        const to = figure.closest("[data-lane]")
        if (from !== undefined && to !== null) slide(figure, from.getBoundingClientRect().left - to.getBoundingClientRect().left)
      }
      if (old.last !== stands.last) arrive([last], 4)
    }
    before.current = now
  }, [box, stamp])
}
