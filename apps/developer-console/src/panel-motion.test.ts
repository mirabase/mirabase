// The panel's way in and out (`x/panel-motion.ts`): from where it is when it is interrupted, never past its place,
// without a displacement under "reduce motion", and only for a move on the page in view. What leaves is a picture.
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { Window } from "happy-dom"

const window = new Window({ url: "http://console.test/memory?space=s1" })
const define = (name: string, value: unknown) => { Object.defineProperty(globalThis, name, { value, configurable: true, writable: true }) }
for (const name of ["document", "location", "history", "Element", "HTMLElement", "PopStateEvent", "sessionStorage", "localStorage"] as const) define(name, window[name])
define("window", window)
for (const name of ["addEventListener", "removeEventListener", "dispatchEvent", "getComputedStyle"] as const) define(name, (window[name] as (...args: never[]) => unknown).bind(window))
define("scrollTo", () => undefined)
let reduce = false
define("matchMedia", () => ({ matches: reduce, addEventListener: () => undefined, removeEventListener: () => undefined }))
define("DOMMatrixReadOnly", class { readonly m41: number; constructor(transform: string) { this.m41 = Number(/translateX\((-?[\d.]+)px\)/u.exec(transform)?.[1] ?? 0) } })
type Move = { readonly on: string; readonly frames: { readonly transform?: readonly string[]; readonly opacity?: readonly number[] } }
let moves: Move[] = []
Object.defineProperty(window.Element.prototype, "animate", {
  configurable: true,
  value(this: Element, frames: Move["frames"]) { moves.push({ on: (this as HTMLElement).dataset["leaving"] === "true" ? "leaving" : this.className, frames }); return {} },
})

const { panelIn, panelOut } = await import("./x/panel-motion.ts")
const { navigateTo } = await import("./nav.ts")

const panel = (): HTMLElement => {
  const element = document.createElement("section")
  element.className = "x-inspector"
  element.setAttribute("role", "dialog")
  element.innerHTML = '<h2 id="head">Fact</h2><textarea id="t" name="t"></textarea><iframe></iframe><button data-keys="inspector">Close</button>'
  document.getElementById("host")?.append(element)
  return element
}
const settle = () => new Promise<void>((resolve) => { setTimeout(resolve, 0) })
const close = async (element: HTMLElement) => { panelOut(element, false); element.remove(); await settle() }

beforeEach(async () => {
  await new Promise((resolve) => { setTimeout(resolve, 200) })
  reduce = false
  document.body.innerHTML = '<div id="host"></div>'
  navigateTo("/memory?space=s1&open=memory:m1")
  moves = []
})

test("it comes from the right and rests at its place", () => {
  panelIn(panel(), false, null)
  assert.deepEqual(moves.map((move) => move.frames.transform), [["translateX(24px)", "none"]])
})

test("closed on its way in it goes back from where it is; opened on its way out it comes from there", async () => {
  const element = panel()
  element.style.transform = "translateX(15px)"
  await close(element)
  assert.deepEqual(moves.at(-1)?.frames.transform, ["translateX(15px)", "translateX(24px)"])
  const picture = document.querySelector("[data-leaving]") as HTMLElement
  picture.style.transform = "translateX(19px)"
  panelIn(panel(), false, null)
  assert.deepEqual(moves.at(-1)?.frames.transform, ["translateX(19px)", "none"])
  assert.equal(document.querySelectorAll(".x-inspector").length, 1, "never two")
})

test("what leaves is a picture: inert, unnamed, nothing in it loads, and it goes", async () => {
  const element = panel()
  await close(element)
  const picture = document.querySelector("[data-leaving]") as HTMLElement
  assert.equal(picture.hasAttribute("inert"), true)
  assert.equal(picture.getAttribute("aria-hidden"), "true")
  assert.equal(picture.getAttribute("role"), null)
  assert.equal(picture.style.pointerEvents, "none")
  assert.equal(picture.querySelector("iframe, [id], [name], [data-keys]"), null)
  await new Promise((resolve) => { setTimeout(resolve, 220) })
  assert.equal(document.querySelector("[data-leaving]"), null)
})

test("with reduced motion nothing is displaced", async () => {
  reduce = true
  const element = panel()
  panelIn(element, true, null)
  await close(element)
  assert.equal(moves.length, 2)
  assert.ok(moves.every((move) => move.frames.transform === undefined && move.frames.opacity !== undefined))
})

test("another Space, another page or a record in the place of another: nothing moves", async () => {
  navigateTo("/memory?space=s2")
  await close(panel())
  panelIn(panel(), false, null)
  assert.equal(moves.length, 0)
  document.body.innerHTML = '<div id="host"></div>'
  navigateTo("/memory?space=s2&open=memory:m2")
  const element = panel()
  panelOut(element, false)
  element.remove()
  panel()
  await settle()
  assert.equal(document.querySelector("[data-leaving]"), null)
})
