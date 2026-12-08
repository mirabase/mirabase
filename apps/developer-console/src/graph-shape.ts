/**
 * 脑图的节点多大、画布的宽高比怎么取：排版（Worker 里）和画布（主线程）都要用，单独放在这里，
 * 主线程的包就不必带上力导向的库（它只在 Worker 里，以及没有 Worker 时按需加载）。
 */

export type LayoutNode = { readonly id: string; readonly kind: "file" | "memory"; readonly degree: number }

/**
 * 节点的半径（像素），只有四档：记忆一档，资料按被引用的次数分三档（1–4、5–11、12 以上）。
 * 连续变化的大小看着乱，分档以后一眼分得出“普通的、常用的、核心的”。
 */
export function radiusOf(node: Pick<LayoutNode, "kind" | "degree">): number {
  if (node.kind === "memory") return 2.2
  return node.degree >= 12 ? 6.4 : node.degree >= 5 ? 4 : 3
}

/** 宽高比只取到一位小数：窗口宽一两个像素不该重新排版。 */
export function quantizeAspect(aspect: number): number {
  return Math.round(Math.min(2.4, Math.max(0.5, aspect)) * 10) / 10
}


/** A camera: world point `p` is drawn at `p * k + (x, y)`. */
export type FitView = { readonly k: number; readonly x: number; readonly y: number }
export type Bounds = { readonly minX: number; readonly maxX: number; readonly minY: number; readonly maxY: number }

/** The most a fit magnifies: a handful of nodes is not blown up to fill the canvas. */
export const FIT_MAX = 2.2
/** The least a fit shrinks: a runaway layout (a node flung far away) still leaves the rest of the graph visible. */
export const FIT_MIN = 0.02

const finite = (value: number): boolean => Number.isFinite(value)

/**
 * Bounds that can be fitted: every side a finite number and min <= max. Anything else (no nodes, a NaN position from
 * a layout that has not settled) is no bounds at all.
 */
export function usableBounds(bounds: Bounds | undefined): Bounds | undefined {
  if (bounds === undefined) return undefined
  const { minX, maxX, minY, maxY } = bounds
  if (![minX, maxX, minY, maxY].every(finite) || minX > maxX || minY > maxY) return undefined
  return bounds
}

/** The box around the given points, skipping any that are not finite; `undefined` when none is. */
export function boundsOf(points: Iterable<{ readonly x: number; readonly y: number; readonly r?: number }>): Bounds | undefined {
  let [minX, maxX, minY, maxY] = [Infinity, -Infinity, Infinity, -Infinity]
  for (const { x, y, r = 0 } of points) {
    if (!finite(x) || !finite(y)) continue
    const pad = finite(r) ? Math.max(0, r) : 0
    minX = Math.min(minX, x - pad); maxX = Math.max(maxX, x + pad)
    minY = Math.min(minY, y - pad); maxY = Math.max(maxY, y + pad)
  }
  return minX === Infinity ? undefined : { minX, maxX, minY, maxY }
}

/**
 * The camera that shows all of `bounds` centred in a `width` x `height` canvas. The margin leaves room for the names
 * written beside the nodes (8% of the width up to 72px, 6% of the height up to 40px); the scale stays between
 * `FIT_MIN` and `FIT_MAX`. A canvas with no size yet, or nothing (or nothing finite) to show, gets the identity scale
 * centred on the canvas. The result is always finite.
 */
export function fitBounds(bounds: Bounds | undefined, width: number, height: number): FitView {
  const [w, h] = [finite(width) ? Math.max(0, width) : 0, finite(height) ? Math.max(0, height) : 0]
  const usable = usableBounds(bounds)
  if (usable === undefined || w <= 0 || h <= 0) return { k: 1, x: w / 2, y: h / 2 }
  const [padX, padY] = [Math.min(72, w * 0.08), Math.min(40, h * 0.06)]
  const raw = Math.min(
    (w - padX * 2) / Math.max(usable.maxX - usable.minX, 1),
    (h - padY * 2) / Math.max(usable.maxY - usable.minY, 1),
  )
  const k = Math.min(FIT_MAX, Math.max(FIT_MIN, finite(raw) ? raw : 1))
  return { k, x: w / 2 - ((usable.minX + usable.maxX) / 2) * k, y: h / 2 - ((usable.minY + usable.maxY) / 2) * k }
}

/**
 * Keeps the graph in view after a pan or zoom. On each axis the graph's box on screen must overlap the canvas by half
 * of whichever is smaller (the box or the canvas): zoomed out, at least half the graph is visible; zoomed in past the
 * canvas, the canvas centre stays over the graph. A pan or a scroll-wheel zoom anchored off the graph can no longer
 * leave an empty canvas (the blank 1000% graph of 2026-12-04). A view that is not finite falls back to `fallback`.
 */
export function keepInView(view: FitView, bounds: Bounds | undefined, width: number, height: number, fallback: FitView): FitView {
  if (![view.k, view.x, view.y].every(finite) || view.k <= 0) return fallback
  const usable = usableBounds(bounds)
  if (usable === undefined || !(width > 0) || !(height > 0)) return view
  const axis = (offset: number, lo: number, hi: number, length: number): number => {
    const [a, b] = [lo * view.k + offset, hi * view.k + offset]
    const need = Math.min(b - a, length) / 2
    if (b < need) return offset + (need - b)
    if (a > length - need) return offset - (a - (length - need))
    return offset
  }
  return { k: view.k, x: axis(view.x, usable.minX, usable.maxX, width), y: axis(view.y, usable.minY, usable.maxY, height) }
}

/**
 * Keeps at least one node on the canvas, inside a 10% inset: a sparse graph zoomed far in can have the canvas centre
 * over its box and still show nothing (a corner of the box with no node in it). When no node is inside the inset, the
 * view moves just far enough to bring the node nearest the canvas centre to the inset's edge.
 */
export function keepNodeInView(view: FitView, points: readonly { readonly x: number; readonly y: number }[], width: number, height: number): FitView {
  if (!(width > 0) || !(height > 0) || points.length === 0) return view
  const [left, right, top, bottom] = [width * 0.1, width * 0.9, height * 0.1, height * 0.9]
  let best: readonly [number, number] | undefined
  let bestD = Infinity
  for (const point of points) {
    if (!finite(point.x) || !finite(point.y)) continue
    const [sx, sy] = [point.x * view.k + view.x, point.y * view.k + view.y]
    if (sx >= left && sx <= right && sy >= top && sy <= bottom) return view
    const d = (sx - width / 2) ** 2 + (sy - height / 2) ** 2
    if (d < bestD) [best, bestD] = [[sx, sy], d]
  }
  if (best === undefined) return view
  const [sx, sy] = best
  return { k: view.k, x: view.x + (Math.min(right, Math.max(left, sx)) - sx), y: view.y + (Math.min(bottom, Math.max(top, sy)) - sy) }
}

/**
 * The zoom factor for one wheel event. A pinch (ctrl) is fine-grained; a plain wheel or trackpad scroll is capped per
 * event, so one momentum flick of a trackpad does not jump straight to the maximum. Line and page deltas are turned
 * into pixels first.
 */
export function wheelZoomFactor(deltaY: number, deltaMode: number, pinch: boolean): number {
  if (!finite(deltaY)) return 1
  const pixels = deltaY * (deltaMode === 1 ? 16 : deltaMode === 2 ? 400 : 1)
  if (pinch) return Math.exp(-Math.max(-100, Math.min(100, pixels)) * 0.01)
  return Math.exp(-Math.max(-40, Math.min(40, pixels)) * 0.0022)
}

/** The shortest the graph gets when it fills the window: below this the page scrolls instead. */
export const FILL_MIN = 320

/**
 * The height of the graph when it runs to the bottom of the window: the window's height less where the graph starts
 * (`top`, in page coordinates) and what has to stay in view under it (`below`: its legend and a margin).
 */
export function fillHeight(viewport: number, top: number, below: number): number {
  return Math.max(FILL_MIN, Math.floor(viewport - top - below))
}
