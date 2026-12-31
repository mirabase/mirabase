/**
 * The inspector comes from the right and goes back there, about 0.2 s each way and never past its place. It is in the
 * page at once and takes keys and clicks while it moves; closed on its way in, it goes back from where it is, and opened
 * on its way out it comes from there. What leaves is a copy that nothing can reach: the page is already closed. With
 * "reduce motion" it only fades. It moves only for an opening or a closing on the page in view (`movedHere`): another
 * page, another Space or a record in the place of another is simply there.
 */
import { movedHere } from "../nav.ts"

const IN_MS = 200
const OUT_MS = 170
const FADE_MS = 120
const EASE = "cubic-bezier(0.22, 1, 0.36, 1)"
/** A panel beside its list moves this far; a sheet comes in from the edge. */
const DOCKED_PX = 24
/** Too large to copy: it leaves at once. */
const COPY_MAX = 4000

type Leaving = { readonly parts: readonly HTMLElement[]; readonly panel: HTMLElement; readonly timer: ReturnType<typeof setTimeout> }
let leaving: Leaving | undefined

const canMove = (): boolean => typeof Element !== "undefined" && typeof Element.prototype.animate === "function"
const reduced = (): boolean => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches

/** Where an element is on its way: how far from its place, and how much of it is seen. */
function placeOf(element: Element): { readonly x: number; readonly opacity: number } {
  const style = getComputedStyle(element)
  const x = style.transform === "none" || style.transform === "" ? 0 : new DOMMatrixReadOnly(style.transform).m41
  return { x, opacity: Number(style.opacity) }
}

function drop(): void {
  if (leaving === undefined) return
  clearTimeout(leaving.timer)
  for (const part of leaving.parts) part.remove()
  leaving = undefined
}

/** The panel was just drawn. `scrim` is the shade behind a sheet. */
export function panelIn(panel: HTMLElement, sheet: boolean, scrim: Element | null): void {
  const from = leaving === undefined ? undefined : placeOf(leaving.panel)
  drop()
  if (!canMove() || !movedHere()) return
  if (reduced()) { panel.animate({ opacity: [from?.opacity ?? 0, 1] }, { duration: FADE_MS }); return }
  const x = from?.x ?? (sheet ? panel.offsetWidth : DOCKED_PX)
  panel.animate({ transform: [`translateX(${String(x)}px)`, "none"], ...(sheet ? {} : { opacity: [from?.opacity ?? 0, 1] }) }, { duration: IN_MS, easing: EASE })
  scrim?.animate({ opacity: [0, 1] }, { duration: IN_MS })
}

/** A copy that is only a picture: no name, no focus, nothing that loads or plays. */
function pictureOf(panel: HTMLElement): HTMLElement {
  const copy = panel.cloneNode(true) as HTMLElement
  for (const part of copy.querySelectorAll("iframe, object, embed, video, audio, script")) part.remove()
  for (const part of [copy, ...copy.querySelectorAll<HTMLElement>("*")]) for (const name of ["id", "name", "data-testid", "data-keys", "data-row", "for", "autofocus"]) part.removeAttribute(name)
  const typed = panel.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>("textarea, input")
  copy.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>("textarea, input").forEach((field, at) => { field.value = typed[at]?.value ?? "" })
  copy.removeAttribute("role")
  copy.removeAttribute("aria-modal")
  copy.removeAttribute("tabindex")
  copy.setAttribute("aria-hidden", "true")
  copy.setAttribute("inert", "")
  copy.dataset["leaving"] = "true"
  return copy
}

/** The panel is about to be taken out of the page. Called while it is still in it. */
export function panelOut(panel: HTMLElement, sheet: boolean): void {
  const parent = panel.parentElement
  if (parent === null || !canMove() || !movedHere() || panel.dataset["width"] === "full") return
  if (panel.getElementsByTagName("*").length > COPY_MAX) return
  const from = placeOf(panel)
  const box = panel.getBoundingClientRect()
  const scrolled = panel.querySelector(".x-inspector-body")?.scrollTop ?? 0
  const copy = pictureOf(panel)
  queueMicrotask(() => {
    // The page went too, or another record took the place: nothing leaves.
    if (!parent.isConnected || document.querySelector(".x-inspector:not([data-leaving])") !== null) return
    drop()
    Object.assign(copy.style, { position: "fixed", top: `${String(box.top)}px`, left: `${String(box.left - from.x)}px`, right: "auto", bottom: "auto", width: `${String(box.width)}px`, height: `${String(box.height)}px`, zIndex: "28", pointerEvents: "none" })
    const parts = [copy]
    if (sheet) {
      const shade = document.createElement("div")
      shade.className = "x-scrim"
      shade.setAttribute("aria-hidden", "true")
      Object.assign(shade.style, { zIndex: "27", pointerEvents: "none" })
      parts.unshift(shade)
      if (!reduced()) shade.animate({ opacity: [1, 0] }, { duration: OUT_MS, fill: "forwards" })
    }
    parent.append(...parts)
    const body = copy.querySelector(".x-inspector-body")
    if (body !== null) body.scrollTop = scrolled
    if (reduced()) copy.animate({ opacity: [from.opacity, 0] }, { duration: FADE_MS, fill: "forwards" })
    else {
      const x = sheet ? box.width : DOCKED_PX
      copy.animate({ transform: [`translateX(${String(from.x)}px)`, `translateX(${String(x)}px)`], ...(sheet ? {} : { opacity: [from.opacity, 0] }) }, { duration: OUT_MS, easing: EASE, fill: "forwards" })
    }
    // Not the end of the animation: a tab in the background may never tell it.
    leaving = { parts, panel: copy, timer: setTimeout(drop, reduced() ? FADE_MS : OUT_MS) }
  })
}
