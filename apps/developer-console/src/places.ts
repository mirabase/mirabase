/**
 * Where a page was left: Back, Forward and a return to a Space show it as it was. For each page, Space and set of filters
 * the first row in view is kept with its distance from the top, so that rows added above it meanwhile do not move it;
 * for each page and Space also what was open there. Kept in memory for this tab, and forgotten with the account.
 */
import { onSpaceAccountChange } from "./space-store.ts"

type Spot = { readonly box: string; readonly top: number; readonly row: string | undefined; readonly offset: number }
type Left = { readonly filters: string; readonly own: readonly (readonly [string, string])[] }

const PLACES_MAX = 60
/** A page that is still reading is given this long to be tall enough. */
const RESTORE_MS = 15_000
/** The place is held this long once it is reached: a part that arrives above it would push it away. */
const STEADY_MS = 600

/** The parameters of what is open over a page: it stays the same page with or without them. */
const OVER: readonly string[] = ["open", "tab", "at", "from", "version", "diff", "do", "connect", "new", "replace"]

const places = new Map<string, readonly Spot[]>()
const leaves = new Map<string, Left>()
let stop: (() => void) | undefined

onSpaceAccountChange(() => { stop?.(); places.clear(); leaves.clear() })

function keep<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key)
  map.set(key, value)
  const first = map.keys().next().value
  if (map.size > PLACES_MAX && first !== undefined) map.delete(first)
}

/** The page an address shows, whatever is open over it. */
export function placeKey(href: string): string {
  const url = new URL(href, "https://console.invalid")
  const params = [...url.searchParams].filter(([name]) => !OVER.includes(name)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `${url.pathname}?${new URLSearchParams(params).toString()}`
}

/** The boxes of the page that scroll, outside the open record. They are known by their class, which is their place in the page. */
function boxes(): readonly HTMLElement[] {
  const main = document.getElementById("main")
  if (main === null) return []
  return [main, ...main.querySelectorAll<HTMLElement>("*")].filter((box) => box.closest(".x-inspector") === null)
}
const nameOf = (box: HTMLElement): string => box.classList[0] ?? ""

/** Keeps where the page on screen is, under the address it was shown at. Called before it goes. */
export function keepPlace(href: string): void {
  if (typeof document === "undefined") return
  const spots = boxes().filter((box) => box.scrollTop > 0 && nameOf(box) !== "").map((box): Spot => {
    const edge = box.getBoundingClientRect().top
    const row = [...box.querySelectorAll<HTMLElement>("[data-row]")].find((each) => each.getBoundingClientRect().bottom > edge)
    return { box: nameOf(box), top: box.scrollTop, row: row?.dataset["row"], offset: row === undefined ? 0 : row.getBoundingClientRect().top - edge }
  })
  const key = placeKey(href)
  if (spots.length === 0) places.delete(key)
  else keep(places, key, spots)
}

/** Puts one box back. True when it is where it was. */
function put(spot: Spot): boolean {
  const box = document.querySelector<HTMLElement>(`#main .${CSS.escape(spot.box)}`)
  if (box === null) return false
  const row = spot.row === undefined ? null : box.querySelector<HTMLElement>(`[data-row="${CSS.escape(spot.row)}"]`)
  const wanted = row === null ? spot.top : box.scrollTop + (row.getBoundingClientRect().top - box.getBoundingClientRect().top) - spot.offset
  if (Math.abs(box.scrollTop - wanted) > 1) box.scrollTop = wanted
  return Math.abs(box.scrollTop - wanted) <= 1
}

/**
 * Puts the page back where it was left at this address. It is tried again while the page is still reading, and given up
 * at the first sign that the person scrolls or types.
 */
export function restorePlace(href: string): void {
  stop?.()
  const spots = places.get(placeKey(href))
  if (spots === undefined || typeof requestAnimationFrame !== "function") return
  const start = performance.now()
  let since: number | undefined
  let frame = 0
  const inputs = ["wheel", "touchstart", "pointerdown", "keydown"] as const
  const end = () => {
    cancelAnimationFrame(frame)
    for (const name of inputs) removeEventListener(name, end, true)
    if (stop === end) stop = undefined
  }
  const step = () => {
    const now = performance.now()
    const there = spots.map(put).every(Boolean)
    since = there ? since ?? now : undefined
    if (now - start > RESTORE_MS || (since !== undefined && now - since > STEADY_MS)) { end(); return }
    frame = requestAnimationFrame(step)
  }
  stop = end
  for (const name of inputs) addEventListener(name, end, { capture: true, passive: true })
  frame = requestAnimationFrame(step)
}

/** What was open in a Space on a page when the person left it for another Space: `own` are the parameters that do not go along. */
export function keepLeft(route: string, spaceId: string, filters: string, own: readonly (readonly [string, string])[]): void {
  keep(leaves, `${route}?${spaceId}`, { filters, own })
}

/** The same, for the way back; nothing when the page is filtered in another way by now. */
export function leftAt(route: string, spaceId: string, filters: string): readonly (readonly [string, string])[] {
  const left = leaves.get(`${route}?${spaceId}`)
  return left !== undefined && left.filters === filters ? left.own : []
}
