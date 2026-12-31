import { useEffect, useId, useRef, type KeyboardEvent } from "react"

import { useI18n, type MessageKey } from "../i18n.ts"
import { routeEntry, routeOf } from "../routes.ts"
import { spaceState } from "../space-store.ts"
import { useLeaveQuestion, type LeaveTo } from "../unsaved.ts"

/** The name of the page or Space a stopped move goes to; `undefined` where it stays on this one. */
function useNameOf(to: LeaveTo | undefined): string | undefined {
  const { t } = useI18n()
  if (to === undefined) return undefined
  if ("space" in to) return spaceState().spaces?.find((space) => space.id === to.space)?.name
  return t(routeEntry(routeOf(to.path)).label)
}

/**
 * The one question about text that is not saved, drawn while a move waits on it (`useMayLeave`): what would be thrown
 * away and where the move goes, `Keep editing | Discard`. The inspector draws it in its foot; a guarded form outside an
 * inspector (the editor of a new file, Home's note) mounts it beside the form. Nothing is drawn while no move waits.
 * It takes the focus (on `Keep editing`, the answer that loses nothing), keeps Tab inside, takes Escape for `Keep
 * editing`, and gives the focus back when it is answered.
 */
export function LeaveQuestion() {
  const { t } = useI18n()
  const { ask, keep: stay, discard } = useLeaveQuestion()
  const to = useNameOf(ask?.to)
  const id = useId()
  const keep = useRef<HTMLButtonElement>(null)
  const drop = useRef<HTMLButtonElement>(null)
  const before = useRef<Element | null>(null)
  const asked = ask !== undefined
  useEffect(() => {
    if (!asked) return
    before.current = document.activeElement
    keep.current?.focus()
    return () => {
      const back = before.current
      if (back instanceof HTMLElement && back.isConnected && (document.activeElement === null || document.activeElement === document.body)) back.focus()
    }
  }, [asked])
  if (ask === undefined) return null
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); stay(); return }
    if (event.key !== "Tab") return
    // Two buttons: Tab goes from one to the other and nowhere else.
    event.preventDefault()
    event.stopPropagation()
    ;(document.activeElement === keep.current ? drop.current : keep.current)?.focus()
  }
  return (
    <div className="x-leave" role="alertdialog" aria-modal="true" aria-labelledby={id} data-testid="leave-question" onKeyDown={onKeyDown}>
      <p id={id} className="x-leave-text">{to === undefined ? t(`leave.${ask.what}` as MessageKey) : t(`leave.${ask.what}.to` as MessageKey, { to })}</p>
      <button ref={keep} type="button" className="x-button" onClick={stay}>{t("x.keepEditing")}</button>
      <button ref={drop} type="button" className="x-button" data-danger="true" onClick={discard}>{t(to === undefined ? "x.discard" : "x.discardOpen")}</button>
    </div>
  )
}
