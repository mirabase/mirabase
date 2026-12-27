/**
 * What the pages of this tab have read, kept so that a page opened again draws its last picture at once and reads
 * behind it. Keyed by the signed-in account (`space-store.ts`) and cleared when the account changes or signs out, so
 * a copy never reaches another account, even for a frame.
 *
 * A value written with `reload` also outlives a reload of the tab: it is put into `sessionStorage` when the page goes
 * away and taken out again, whatever comes of it, when the next one starts. It is used only by the same build, for the
 * same account and within `RELOAD_FOR_MS`; the browser drops it with the tab.
 */
import { onSpaceAccountChange, spaceStoreOwner } from "./space-store.ts"

const RELOAD_KEY = "mb_console_kept"
const RELOAD_FOR_MS = 10 * 60_000
/** The most characters a reload carries over; what was written last goes first. */
const RELOAD_MAX_CHARS = 1_000_000
const BUILD = import.meta.url

type Carried = { readonly build: string; readonly account: string; readonly at: number; readonly values: readonly (readonly [string, unknown])[] }

const kept = new Map<string, unknown>()
/** The keys written with `reload`, the newest last. */
const lasting = new Set<string>()
let carried = takeCarried()

onSpaceAccountChange(() => {
  kept.clear()
  lasting.clear()
  const owner = spaceStoreOwner()
  if (owner === "" || carried === undefined) return
  if (carried.account === owner) for (const [key, value] of carried.values) keptWrite(key, value, { reload: true })
  carried = undefined
})

const keyOf = (key: string) => `${spaceStoreOwner()}\u0000${key}`

export function keptRead<T>(key: string): T | undefined {
  return kept.get(keyOf(key)) as T | undefined
}

/** `reload`: plain data (what JSON holds) that a reload of the tab may show again. */
export function keptWrite(key: string, value: unknown, options: { readonly reload?: boolean } = {}): void {
  if (spaceStoreOwner() === "") return
  kept.set(keyOf(key), value)
  lasting.delete(key)
  if (options.reload === true) lasting.add(key)
}

function tabStorage(): Storage | undefined {
  try {
    return typeof sessionStorage === "undefined" ? undefined : sessionStorage
  } catch {
    return undefined
  }
}

function takeCarried(): Carried | undefined {
  try {
    const raw = tabStorage()?.getItem(RELOAD_KEY)
    if (raw === null || raw === undefined) return undefined
    tabStorage()?.removeItem(RELOAD_KEY)
    const found = JSON.parse(raw) as Carried
    const age = Date.now() - found.at
    return found.build === BUILD && age >= 0 && age < RELOAD_FOR_MS && Array.isArray(found.values) ? found : undefined
  } catch {
    return undefined
  }
}

/** Puts the values of `reload` aside for the page that follows in this tab. */
export function carryKept(): void {
  const account = spaceStoreOwner()
  if (account === "" || lasting.size === 0) return
  const values: string[] = []
  let size = 0
  for (const key of [...lasting].reverse()) {
    const text = JSON.stringify([key, kept.get(keyOf(key))])
    if (size + text.length > RELOAD_MAX_CHARS) continue
    size += text.length
    values.push(text)
  }
  try {
    tabStorage()?.setItem(RELOAD_KEY, `{"build":${JSON.stringify(BUILD)},"account":${JSON.stringify(account)},"at":${String(Date.now())},"values":[${values.reverse().join(",")}]}`)
  } catch {
    // Storage full or refused: the next page reads everything again.
  }
}

if (typeof addEventListener === "function") {
  addEventListener("pagehide", carryKept)
  // Back from the browser's own cache of pages: nothing was lost, and nothing is to stay behind.
  addEventListener("pageshow", (event) => { if ((event as PageTransitionEvent).persisted) tabStorage()?.removeItem(RELOAD_KEY) })
}
