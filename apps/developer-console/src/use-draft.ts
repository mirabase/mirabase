/**
 * Keeps what is typed in a form as a draft (`drafts.ts`) for as long as the form differs from what is saved.
 */
import { useCallback, useLayoutEffect, useRef } from "react"

import { dropDraft, writeDraft, type Draft, type DraftKind } from "./drafts.ts"

/** A text up to this long is kept with every key; a longer one a moment after the last. */
const AT_ONCE = 20_000
const LATER_MS = 300

/**
 * `draft` is what the form holds: `undefined` when it holds nothing that is not saved (the kept draft goes), `null`
 * while the form does not know yet (nothing is touched). The returned function drops the draft, after a save or a
 * discard: the form keeps nothing more until its text changes again.
 */
export function useDraft(kind: DraftKind, spaceId: string | undefined, id: string, draft: Draft | undefined | null): () => void {
  const waiting = useRef<(() => void) | undefined>(undefined)
  const { text, base, extra } = draft ?? {}
  const state = draft === null ? "unknown" : draft === undefined ? "saved" : "typed"
  useLayoutEffect(() => {
    waiting.current = undefined
    if (state === "unknown") return
    if (state === "saved" || text === undefined) { dropDraft(kind, spaceId, id); return }
    const write = () => {
      waiting.current = undefined
      writeDraft(kind, spaceId, id, { text, ...(base === undefined ? {} : { base }), ...(extra === undefined ? {} : { extra }) })
    }
    if (text.length <= AT_ONCE) { write(); return }
    waiting.current = write
    const timer = setTimeout(write, LATER_MS)
    return () => { clearTimeout(timer) }
  }, [kind, spaceId, id, state, text, base, extra])
  // The tab reloads or the form goes with a key stroke not kept yet.
  useLayoutEffect(() => {
    const flush = () => { waiting.current?.() }
    window.addEventListener("pagehide", flush)
    return () => { window.removeEventListener("pagehide", flush); flush() }
  }, [])
  return useCallback(() => {
    waiting.current = undefined
    dropDraft(kind, spaceId, id)
  }, [kind, spaceId, id])
}
