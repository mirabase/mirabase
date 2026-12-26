/**
 * The movements of Home and Agents, on the browser's own animations. Each lasts half a second at most and says that
 * something changed; nothing runs by itself. With "reduce motion", or where the browser cannot animate, the new state is simply there.
 */

const OUT = "cubic-bezier(0.22, 1, 0.36, 1)"
const LEAVE_MS = 130
const ARRIVE_MS = 320
const FLY_MS = 500

/** Whether nothing should move. */
function still(): boolean {
  return typeof Element === "undefined" || typeof Element.prototype.animate !== "function" || (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches)
}

/** The children of a row leave upwards; `then` puts what comes next. The returned function stops it. */
export function leave(row: Element | null, then: () => void): () => void {
  if (still() || row === null) { then(); return () => undefined }
  const parts = [...row.children].map((part) => part.animate({ transform: ["none", "translateY(-8px)"], opacity: [1, 0] }, { duration: LEAVE_MS, easing: "ease-in", fill: "forwards" }))
  // A row that is taken down meanwhile ends them early, which is no error.
  for (const part of parts) part.finished.catch(() => undefined)
  // Not the end of the animation: a tab in the background may never tell it.
  const timer = setTimeout(() => { for (const part of parts) part.cancel(); then() }, LEAVE_MS)
  return () => { clearTimeout(timer); for (const part of parts) part.cancel() }
}

/** Elements arrive from `dy` pixels away. */
export function arrive(parts: readonly Element[], dy = 8): void {
  if (still()) return
  for (const part of parts) part.animate({ transform: [`translateY(${String(dy)}px)`, "none"], opacity: [0, 1] }, { duration: ARRIVE_MS, easing: OUT })
}

/** An element that stands in another column now comes from where it stood, `dx` pixels away. */
export function slide(el: Element, dx: number): void {
  if (still()) return
  el.animate({ transform: [`translateX(${String(dx)}px)`, "none"] }, { duration: FLY_MS, easing: "cubic-bezier(0.65, 0, 0.35, 1)" })
}

/** The line through a value that no longer holds is drawn. */
export function strike(old: Element | null): void {
  if (still() || old === null) return
  old.animate({ backgroundSize: ["0% 1px", "100% 1px"] }, { duration: 300, delay: 120, easing: "ease-in-out", fill: "backwards" })
}

/** The square of an answered question goes to the row it was about, when that row is in view. */
export function fly(from: Element | null | undefined, to: Element | null | undefined): void {
  if (still() || from === null || from === undefined || to === null || to === undefined) return
  const a = from.getBoundingClientRect()
  const b = to.getBoundingClientRect()
  if (a.width === 0 || b.width === 0 || b.bottom < 0 || b.top > innerHeight) return
  const square = document.createElement("i")
  square.className = "x-home-square x-home-fly"
  square.setAttribute("aria-hidden", "true")
  document.body.append(square)
  const at = (box: DOMRect): string => `translate(${String(box.left + (box.width - 8) / 2)}px, ${String(box.top + (box.height - 8) / 2)}px)`
  square.animate({ transform: [at(a), at(b)] }, { duration: FLY_MS, easing: "cubic-bezier(0.65, 0, 0.35, 1)", fill: "forwards" })
  setTimeout(() => { square.remove() }, FLY_MS)
}
