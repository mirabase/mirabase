import assert from "node:assert/strict"
import { test } from "node:test"

import { FILL_MIN, FIT_MAX, fillHeight, fitBounds } from "./graph-shape.ts"
import { DEFAULT_PANELS, PANELS_KEY, parsePanels, readPanels, togglePanel, writePanels } from "./memory-panels.ts"
import { PANEL_ICONS, pixelIconPath } from "./section-icons.ts"

function memoryStorage(seed: Readonly<Record<string, string>> = {}) {
  const data = new Map(Object.entries(seed))
  return { data, getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value) } }
}

test("with nothing stored both panels of the Memory page are closed: the graph has the page", () => {
  assert.deepEqual(DEFAULT_PANELS, { list: false, profile: false })
  assert.deepEqual(readPanels(memoryStorage()), DEFAULT_PANELS)
  assert.deepEqual(readPanels(undefined), DEFAULT_PANELS)
})

test("the stored choice is read strictly: only a true opens a panel, and anything unreadable is the default", () => {
  assert.deepEqual(parsePanels('{"list":true,"profile":false}'), { list: true, profile: false })
  assert.deepEqual(parsePanels('{"list":true}'), { list: true, profile: false })
  assert.deepEqual(parsePanels('{"list":"yes","profile":1}'), DEFAULT_PANELS)
  for (const raw of [null, undefined, "", "not json", "null", "[true,true]", "3"]) assert.deepEqual(parsePanels(raw), DEFAULT_PANELS, String(raw))
})

test("a choice is written and read back per device", () => {
  const storage = memoryStorage()
  const next = togglePanel(togglePanel(DEFAULT_PANELS, "list"), "profile")
  assert.deepEqual(next, { list: true, profile: true })
  writePanels(storage, togglePanel(next, "profile"))
  assert.equal(storage.data.get(PANELS_KEY), '{"list":true,"profile":false}')
  assert.deepEqual(readPanels(storage), { list: true, profile: false })
})

test("blocked storage neither throws nor changes the default", () => {
  const blocked = {
    getItem: (): string | null => { throw new Error("blocked") },
    setItem: (): void => { throw new Error("blocked") },
  }
  assert.deepEqual(readPanels(blocked), DEFAULT_PANELS)
  assert.doesNotThrow(() => { writePanels(blocked, { list: true, profile: true }) })
  assert.doesNotThrow(() => { writePanels(undefined, { list: true, profile: true }) })
})

test("the fit shows all of the bounds, centred, inside the margin", () => {
  const bounds = { minX: -400, maxX: 400, minY: -150, maxY: 150 }
  const [width, height] = [1088, 520]
  const view = fitBounds(bounds, width, height)
  const [left, right] = [bounds.minX * view.k + view.x, bounds.maxX * view.k + view.x]
  const [top, bottom] = [bounds.minY * view.k + view.y, bounds.maxY * view.k + view.y]
  // Margins: 8% of the width up to 72px, 6% of the height up to 40px.
  assert.ok(left >= 72 - 1e-6 && right <= width - 72 + 1e-6, `${String(left)}..${String(right)}`)
  assert.ok(top >= 520 * 0.06 - 1e-6 && bottom <= height - 520 * 0.06 + 1e-6, `${String(top)}..${String(bottom)}`)
  assert.ok(Math.abs((left + right) / 2 - width / 2) < 1e-6)
  assert.ok(Math.abs((top + bottom) / 2 - height / 2) < 1e-6)
  // One of the two directions is used up: the graph is as large as the canvas lets it be.
  const tight = Math.min((width - 144) / 800, (height - 520 * 0.12) / 300)
  assert.ok(Math.abs(view.k - tight) < 1e-9)
})

test("a wider canvas gives a larger fit, a narrower one a smaller fit", () => {
  const bounds = { minX: 0, maxX: 1200, minY: 0, maxY: 300 }
  const wide = fitBounds(bounds, 1088, 520)
  const narrow = fitBounds(bounds, 480, 520)
  assert.ok(wide.k > narrow.k)
  assert.ok(narrow.k * 1200 <= 480)
})

test("a tiny graph is not blown up: the fit is capped", () => {
  const view = fitBounds({ minX: -5, maxX: 5, minY: -5, maxY: 5 }, 1088, 520)
  assert.equal(view.k, FIT_MAX)
  assert.equal(view.x, 544)
  assert.equal(view.y, 260)
  // A single point (no extent) does not divide by zero.
  assert.equal(fitBounds({ minX: 3, maxX: 3, minY: 3, maxY: 3 }, 400, 300).k, FIT_MAX)
})

test("no bounds or no canvas yet: the identity scale, centred", () => {
  assert.deepEqual(fitBounds(undefined, 800, 600), { k: 1, x: 400, y: 300 })
  assert.deepEqual(fitBounds({ minX: 0, maxX: 10, minY: 0, maxY: 10 }, 0, 0), { k: 1, x: 0, y: 0 })
})

test("the graph runs to the bottom of the window, and stops shrinking at its minimum", () => {
  // 1440 x 900: the graph starts 357px down, the legend and margin under it take 57px.
  assert.equal(fillHeight(900, 357, 57), 486)
  assert.equal(fillHeight(768, 337, 57.4), 373)
  assert.equal(fillHeight(500, 357, 57), FILL_MIN)
})

test("the two panel icons are drawn in the sidebar icons' hand and mirror each other", () => {
  for (const [name, rows] of Object.entries(PANEL_ICONS)) {
    assert.equal(rows.length, 5, name)
    for (const row of rows) assert.match(row, /^[#.]{5}$/, name)
    assert.equal((pixelIconPath(rows).match(/M[1-5] [1-5]h1v1h-1z/g) ?? []).length, rows.join("").split("#").length - 1, name)
  }
  assert.deepEqual(PANEL_ICONS.list.map((row) => [...row].reverse().join("")), [...PANEL_ICONS.profile])
})
