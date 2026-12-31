/**
 * The API says that the session is over (a 401 on any read, also one in the background). Starting over draws the
 * console from nothing, so it waits while something typed is not saved: the page stays as it is, a notice says so, and
 * the person chooses when to connect again. The drafts (`drafts.ts`) are in the tab, so the text is there afterwards.
 */
import { hasDrafts } from "./drafts.ts"
import { currentNotice, dismissNotice, notify } from "./shell/notice-store.ts"
import { onWorkGone, unsavedNow } from "./unsaved.ts"

const NOTICE = "session-lost"
let stop: (() => void) | undefined

export type LostWords = { readonly text: string; readonly again: string }

/** `start` is the edition's start-over. It runs at once when nothing would be lost. */
export function loseSession(start: () => void, words: () => LostWords): void {
  const go = () => {
    stop?.()
    stop = undefined
    dismissNotice(NOTICE)
    start()
  }
  if (!unsavedNow() && !hasDrafts()) { go(); return }
  stop?.()
  // Saved or thrown away: nothing holds the page any more.
  stop = onWorkGone(() => { if (!hasDrafts()) go() })
  if (currentNotice()?.id === NOTICE) return
  const { text, again } = words()
  notify({ id: NOTICE, tone: "bad", text, action: { label: again, run: go } })
}

/** An edition that gets the session back in place, without starting over, says so: the notice and the wait end. */
export function sessionKept(): void {
  stop?.()
  stop = undefined
  dismissNotice(NOTICE)
}
