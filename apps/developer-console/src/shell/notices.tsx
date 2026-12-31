/**
 * The frame's notice, bottom left of main: one at a time, with `Undo` where the server can undo. The live region is
 * always mounted, so a screen reader hears a notice that appears, a count that changed (`announce`) and a decision
 * that is held, with the key that takes it back: the 8 seconds of its Undo are only drawn in the row. The store is
 * `notice-store.ts`.
 */
import { useEffect, useRef, useSyncExternalStore } from "react"

import { useI18n, useStrings } from "../i18n.ts"
import { onDecision, onSettled } from "./held.ts"
import { announce, currentNotice, dismissNotice, liveSaid, pauseNotice, undoNotice, watchNotices, type Said } from "./notice-store.ts"
import { isApplePlatform } from "./sidebar.ts"
import { FRAME_STRINGS } from "./strings.ts"

export { announce, dismissNotice, notify, undoNotice } from "./notice-store.ts"

const none = (): undefined => undefined
const SILENT: Said = { text: "", at: 0 }
const silent = (): Said => SILENT

export function Notices() {
  const { t } = useI18n()
  const s = useStrings(FRAME_STRINGS)
  const notice = useSyncExternalStore(watchNotices, currentNotice, none)
  const said = useSyncExternalStore(watchNotices, liveSaid, silent)
  const undoneAt = useRef(0)
  useEffect(() => onDecision((held, state) => {
    if (state === "undone") { undoneAt.current = Date.now(); announce(s("held.undone")); return }
    const n = held.ids?.length ?? 1
    const key = isApplePlatform(navigator.platform, navigator.userAgent) ? "⌘ Z" : "Ctrl Z"
    announce(`${held.verb === "confirm" || held.verb === "reject" || held.verb === "correct" ? s(`held.${held.verb}`, { n }) : held.label} ${s("held.undoKey", { key })}`)
  }), [s])
  // Said as done only when the server has answered; what failed has a notice of its own.
  useEffect(() => onSettled((calls) => {
    if (calls.some((call) => call.state === "failed")) return
    const verbs = (["confirm", "reject", "correct"] as const).flatMap((verb) => {
      const n = calls.reduce((sum, call) => sum + (call.verb === verb ? call.ids.length : 0), 0)
      return n === 0 ? [] : [s(`sent.${verb}`, { n })]
    })
    // An Undo can end the run it was made in: both are heard.
    const undone = Date.now() - undoneAt.current < 1000 ? [s("held.undone")] : []
    if (verbs.length > 0) announce([...undone, ...verbs].join(" "))
  }), [s])
  return (
    <div className="x-notices">
      {/* A new element per text: the same words twice are a change, so they are heard twice. */}
      <p className="visually-hidden" role="status" aria-live="polite" data-testid="notice-live"><span key={said.at}>{said.text}</span></p>
      {notice !== undefined && (
        <div
          key={notice.id} className="x-notice" data-tone={notice.tone} data-testid="notice"
          onMouseEnter={() => { pauseNotice(true) }} onMouseLeave={() => { pauseNotice(false) }}
          onFocus={() => { pauseNotice(true) }} onBlur={() => { pauseNotice(false) }}
        >
          <span className="x-notice-text">{notice.text}</span>
          {notice.action !== undefined && <button type="button" className="x-link" onClick={() => { dismissNotice(notice.id); notice.action?.run() }}>{notice.action.label}</button>}
          {notice.undo !== undefined && <button type="button" className="x-link" onClick={() => { undoNotice() }}>{t("x.undo")}</button>}
          <button type="button" className="x-icon-button" aria-label={t("common.close")} onClick={() => { dismissNotice(notice.id) }}><span aria-hidden="true">×</span></button>
        </div>
      )}
    </div>
  )
}
