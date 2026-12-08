import assert from "node:assert/strict"
import { test } from "node:test"

import { GraphScene, type SceneModel, type SceneNode } from "./graph-scene.ts"
import { FIT_MAX, FIT_MIN, boundsOf, fitBounds, keepInView, keepNodeInView, wheelZoomFactor, type Bounds, type FitView } from "./graph-shape.ts"

const finiteView = (view: FitView): boolean => [view.k, view.x, view.y].every(Number.isFinite) && view.k > 0

test("fit: a zero-size or unmeasured canvas gets the identity, never a huge scale", () => {
  const bounds: Bounds = { minX: -180, maxX: 162, minY: -27, maxY: 18 }
  for (const [w, h] of [[0, 0], [0, 600], [800, 0], [-5, 300], [Number.NaN, 400], [Infinity, 400]] as const) {
    const view = fitBounds(bounds, w, h)
    assert.equal(view.k, 1, `${String(w)}x${String(h)}`)
    assert.ok(finiteView(view))
  }
})

test("fit: a single node, and all nodes at one point, are centred at the capped scale", () => {
  const single = fitBounds(boundsOf([{ x: 40, y: -12, r: 2.2 }]), 1240, 587)
  assert.equal(single.k, FIT_MAX)
  assert.ok(Math.abs(single.x + 40 * single.k - 620) < 1e-9)
  assert.ok(Math.abs(single.y - 12 * single.k - 293.5) < 1e-9)
  const stacked = fitBounds(boundsOf(Array.from({ length: 93 }, () => ({ x: 5, y: 5 }))), 1240, 587)
  assert.equal(stacked.k, FIT_MAX)
  assert.ok(finiteView(stacked))
})

test("fit: NaN and infinite positions are skipped; nothing finite is no bounds", () => {
  assert.equal(boundsOf([{ x: Number.NaN, y: 1 }, { x: 2, y: Infinity }]), undefined)
  assert.deepEqual(boundsOf([{ x: Number.NaN, y: 0 }, { x: 10, y: -4 }, { x: -10, y: 4 }]), { minX: -10, maxX: 10, minY: -4, maxY: 4 })
  assert.deepEqual(fitBounds({ minX: Number.NaN, maxX: 3, minY: 0, maxY: 1 }, 800, 600), { k: 1, x: 400, y: 300 })
  assert.deepEqual(fitBounds({ minX: 5, maxX: -5, minY: 0, maxY: 1 }, 800, 600), { k: 1, x: 400, y: 300 })
})

test("fit: a very wide canvas is bounded by the height, and a runaway layout by FIT_MIN", () => {
  const view = fitBounds({ minX: -200, maxX: 200, minY: -150, maxY: 150 }, 2560, 400)
  assert.ok(Math.abs(view.k - (400 - 48) / 300) < 1e-9)
  assert.ok(view.k * 400 < 2560)
  const runaway = fitBounds({ minX: -1e9, maxX: 1e9, minY: 0, maxY: 1 }, 1240, 587)
  assert.equal(runaway.k, FIT_MIN)
  assert.ok(finiteView(runaway))
})

test("keepInView: a view pushed off the graph is pulled back so the graph stays on the canvas", () => {
  const bounds: Bounds = { minX: -180, maxX: 162, minY: -27, maxY: 18 }
  const home = fitBounds(bounds, 1240, 587)
  // The owner's blank graph: 10x the fit, anchored in an empty corner.
  const off: FitView = { k: home.k * 10, x: 5039, y: 2135 }
  const kept = keepInView(off, bounds, 1240, 587, home)
  const [left, right] = [bounds.minX * kept.k + kept.x, bounds.maxX * kept.k + kept.x]
  const [top, bottom] = [bounds.minY * kept.k + kept.y, bounds.maxY * kept.k + kept.y]
  assert.ok(left <= 620 && right >= 620, `${String(left)}..${String(right)}`)
  assert.ok(top <= 293.5 && bottom >= 293.5, `${String(top)}..${String(bottom)}`)
  // A view already over the graph is left alone; a NaN view falls back.
  assert.deepEqual(keepInView(home, bounds, 1240, 587, home), home)
  assert.deepEqual(keepInView({ k: Number.NaN, x: 0, y: 0 }, bounds, 1240, 587, home), home)
})

test("keepNodeInView: a sparse graph zoomed in over an empty corner of its box is moved onto a node", () => {
  // Two nodes at opposite corners; the canvas centre sits over the empty middle of their box.
  const points = [{ x: -100, y: -100 }, { x: 100, y: 100 }]
  const view: FitView = { k: 20, x: 600, y: 300 }
  const kept = keepNodeInView(view, points, 1200, 600)
  const shown = points.filter((point) => {
    const [sx, sy] = [point.x * kept.k + kept.x, point.y * kept.k + kept.y]
    return sx >= 120 - 1e-9 && sx <= 1080 + 1e-9 && sy >= 60 - 1e-9 && sy <= 540 + 1e-9
  })
  assert.equal(shown.length, 1)
  // A view that already shows a node is unchanged.
  assert.deepEqual(keepNodeInView({ k: 1, x: 600, y: 300 }, points, 1200, 600), { k: 1, x: 600, y: 300 })
})

test("wheel: one trackpad flick event is capped; a pinch stays fine-grained", () => {
  assert.ok(wheelZoomFactor(-1200, 0, false) < 1.1)
  assert.ok(wheelZoomFactor(1200, 0, false) > 0.9)
  assert.equal(wheelZoomFactor(Number.NaN, 0, false), 1)
  assert.ok(wheelZoomFactor(-3, 1, false) > 1)
  assert.ok(wheelZoomFactor(-10, 0, true) > wheelZoomFactor(-10, 0, false))
})

function fakeCanvas(): HTMLCanvasElement {
  return { getContext: () => null, style: {}, width: 0, height: 0 } as unknown as HTMLCanvasElement
}

type Peek = { readonly view: FitView; readonly home: FitView; readonly baseK: number }

/** 93 memories, 27 sources, 93 links: the owner's account on 2026-12-04, laid out as a wide flat band. */
function ownerShape(): { readonly model: SceneModel; readonly layout: Map<string, { x: number; y: number }> } {
  const nodes: SceneNode[] = []
  const edges: SceneModel["edges"][number][] = []
  const layout = new Map<string, { x: number; y: number }>()
  for (let at = 0; at < 27; at += 1) {
    nodes.push({ id: `f${String(at)}`, kind: "file", label: `file ${String(at)}`, degree: 3, sub: "", state: "indexed", at: "2026-12-01T00:00:00Z" })
    layout.set(`f${String(at)}`, { x: -180 + at * 13, y: (at % 5) * 9 - 27 })
  }
  for (let at = 0; at < 93; at += 1) {
    nodes.push({ id: `m${String(at)}`, kind: "memory", label: `memory ${String(at)}`, degree: 1, sub: "", status: "confirmed", at: "2026-12-01T00:00:00Z" })
    edges.push({ from: `m${String(at)}`, to: `f${String(at % 27)}`, kind: "provenance" })
    layout.set(`m${String(at)}`, { x: -180 + (at * 37) % 342, y: (at % 6) * 9 - 27 })
  }
  return { model: { nodes, edges } as SceneModel, layout }
}

test("scene: the owner's graph, scrolled in hard at an empty corner, still shows the graph", () => {
  const scene = new GraphScene(fakeCanvas(), () => undefined)
  const peek = scene as unknown as Peek
  scene.setReducedMotion(true)
  scene.setSize(1240, 587, 2)
  const { model, layout } = ownerShape()
  scene.setGraph(model, layout, false)
  assert.equal(peek.view.k, peek.home.k)
  for (let tick = 0; tick < 200; tick += 1) scene.zoomAt(wheelZoomFactor(-400, 0, false), 150, 100)
  assert.ok(peek.view.k <= peek.home.k * 10 + 1e-9)
  // Nodes are on the canvas, near its centre: the canvas centre stays over the graph.
  const { k, x, y } = peek.view
  const shown = [...layout.values()].filter((point) => {
    const [sx, sy] = [point.x * k + x, point.y * k + y]
    return sx >= 124 && sx <= 1116 && sy >= 58.7 && sy <= 528.3
  })
  assert.ok(shown.length > 0, JSON.stringify(peek.view))
  scene.resetView()
  assert.deepEqual(peek.view, peek.home)
})

test("scene: a graph laid out before the canvas had a size is re-fitted, and 100% is that fit", () => {
  const scene = new GraphScene(fakeCanvas(), () => undefined)
  const peek = scene as unknown as Peek
  scene.setReducedMotion(true)
  const { model, layout } = ownerShape()
  scene.setGraph(model, layout, false)
  scene.setSize(0, 0, 1)
  scene.setSize(1822, 900, 2)
  assert.equal(peek.view.k, peek.home.k)
  assert.equal(peek.baseK, peek.home.k)
  assert.ok(peek.home.k > 1)
})

test("scene: NaN positions from a layout do not poison the camera", () => {
  const scene = new GraphScene(fakeCanvas(), () => undefined)
  const peek = scene as unknown as Peek
  scene.setReducedMotion(true)
  scene.setSize(1440, 700, 1)
  const { model, layout } = ownerShape()
  layout.set("m3", { x: Number.NaN, y: Number.NaN })
  layout.set("f2", { x: Infinity, y: 0 })
  scene.setGraph(model, layout, false)
  assert.ok(finiteView(peek.view))
  assert.ok(peek.view.k > 1 && peek.view.k <= FIT_MAX)
})
