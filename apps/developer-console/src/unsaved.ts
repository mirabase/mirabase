import { useEffect, useRef, useSyncExternalStore } from "react"

/**
 * Work the console would lose if the page were left: text typed in the editor and not saved. (Uploads go on from page to
 * page; the dock asks before the tab closes, and sign-out asks about them.) A piece of work registers while it exists
 * (`useUnsavedWork`); the browser asks before the tab closes (`beforeunload`),
 * and a change of page inside the console asks through `leaveBlocked`. Every in-console page change must call it
 * before it moves the address. The browser's own Back and Forward buttons are asked through `watchHistory` (`nav.ts`).
 */
const held = new Set<{ readonly message: string }>()

/**
 * Holds the page while `unsaved` is true; `message` is what the console asks when the user changes page. Without one
 * only the browser asks, before the tab closes: for work whose change of page is asked about by `useMayLeave`, so that
 * nobody is asked twice.
 */
export function useUnsavedWork(unsaved: boolean, message?: string): void {
  useEffect(() => {
    if (!unsaved) return
    const work = message === undefined ? undefined : { message }
    if (work !== undefined) held.add(work)
    const ask = (event: BeforeUnloadEvent) => { event.preventDefault() }
    window.addEventListener("beforeunload", ask)
    return () => {
      if (work !== undefined) held.delete(work)
      window.removeEventListener("beforeunload", ask)
    }
  }, [unsaved, message])
}

/** Whether a change of page should stop: something would be lost and the user, asked, said no. */
export function leaveBlocked(): boolean {
  const [first] = held
  return first !== undefined && !window.confirm(first.message)
}

// ---- Work inside an open record: asked in the page, not by the browser ----

/** What would be thrown away, for the question: a correction, a new memory, a note, the text of a file, a form. */
export type Work = "correction" | "memory" | "note" | "file" | "form"
/** Where the stopped move goes, when that is another page or another Space. */
export type LeaveTo = { readonly path: string } | { readonly space: string }
export type LeaveAsk = { readonly what: Work; readonly to: LeaveTo | undefined }
type Guard = { readonly dirty: () => boolean; readonly what: () => Work; readonly discard: () => void }

const guards = new Set<Guard>()
const askers = new Set<() => void>()
const cleared = new Set<() => void>()
let pending: (() => void) | undefined
let question: LeaveAsk | undefined
let forced = false

function tell(): void {
  for (const listener of askers) listener()
}

/**
 * Holds the open record while `dirty()` is true: text typed in a form and not saved. One guard for every way out
 * (open another record, close, Previous / Next, a tab, a Space switch, a link, the palette, Back); each asks `mayLeave`
 * first. The form stands in an `Inspector` or beside a `LeaveQuestion`, which draw the question. `what` names the work in
 * the question, and `discard` runs when the person throws it away (the kept draft goes with it, `drafts.ts`).
 */
export function useMayLeave(dirty: () => boolean, what: Work = "form", discard?: () => void): void {
  const latest = useRef({ dirty, what, discard })
  latest.current = { dirty, what, discard }
  useEffect(() => guardLeave(() => latest.current.dirty(), () => latest.current.what, () => { latest.current.discard?.() }), [])
}

/** `useMayLeave` outside a component: holds until the returned function is called. */
export function guardLeave(dirty: () => boolean, what: () => Work = () => "form", discard: () => void = () => undefined): () => void {
  const guard: Guard = { dirty, what, discard }
  guards.add(guard)
  return () => {
    guards.delete(guard)
    if (guards.size === 0 && question !== undefined) answerLeave(false)
    if (!unsavedNow()) for (const listener of [...cleared]) listener()
  }
}

/** Whether something typed on this page is not saved. */
export function unsavedNow(): boolean {
  return held.size > 0 || [...guards].some((guard) => guard.dirty())
}

/** Hears that the last form with unsaved text has gone (`session-lost.ts`). Returns the function that stops it. */
export function onWorkGone(listener: () => void): () => void {
  cleared.add(listener)
  return () => { cleared.delete(listener) }
}

/** The other page or Space an address leads to, seen from another one; `undefined` when it stays on both. */
export function leaveTo(to: string, from: string): LeaveTo | undefined {
  const next = new URL(to, "https://console.invalid")
  const now = new URL(from, "https://console.invalid")
  if (next.pathname !== now.pathname) return { path: next.pathname }
  const space = next.searchParams.get("space")
  return space === null || space === now.searchParams.get("space") ? undefined : { space }
}

/**
 * Whether a move may go ahead. With unsaved text it may not: the question `Keep editing | Discard` is raised
 * (`useLeaveQuestion`, drawn by `x/LeaveQuestion.tsx` in the inspector foot or beside a form), and `retry` runs if the
 * person discards. With nowhere to draw the question there is no guard: a move is never stopped without a way on.
 */
export function mayLeave(retry?: () => void, to?: LeaveTo): boolean {
  if (forced || askers.size === 0) return true
  const guard = [...guards].find((each) => each.dirty())
  if (guard === undefined) return true
  pending = retry
  question = { what: guard.what(), to }
  tell()
  return false
}

/** Answers the question: `discard` runs the move that was stopped, `false` keeps the person where they are. */
export function answerLeave(discard: boolean): void {
  const run = pending
  pending = undefined
  question = undefined
  tell()
  if (!discard) return
  for (const guard of guards) if (guard.dirty()) guard.discard()
  if (run === undefined) return
  forced = true
  try { run() } finally { forced = false }
}

/** Registers a place that draws the question (`useLeaveQuestion` does); the question is raised only while one exists. */
export function watchLeaveQuestion(listener: () => void): () => void {
  askers.add(listener)
  return () => {
    askers.delete(listener)
    if (askers.size === 0 && question !== undefined) answerLeave(false)
  }
}

/** Whether a move is waiting for an answer. */
export function leaveAsked(): boolean {
  return question !== undefined
}

/** The move that waits for `Keep editing | Discard`, and the two answers. */
export function useLeaveQuestion(): { readonly asked: boolean; readonly ask: LeaveAsk | undefined; readonly keep: () => void; readonly discard: () => void } {
  const now = useSyncExternalStore(watchLeaveQuestion, () => question, () => undefined)
  return { asked: now !== undefined, ask: now, keep: keepEditing, discard: discardWork }
}
const keepEditing = (): void => { answerLeave(false) }
const discardWork = (): void => { answerLeave(true) }
