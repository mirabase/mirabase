/**
 * The topic map of the Knowledge page, as pure functions: the outline of a topic's island, how big it is, its contour
 * rings, where the islands go, and what is written on one. No DOM, no React, no randomness: the same topics give the
 * same map on every visit.
 *
 * An island's outline is a closed curve whose radius varies a little around the circle (a few low harmonics seeded by
 * the topic's id). Its area is proportional to the topic's files. Inside it lie contour rings: the same outline scaled
 * inward in even steps, each drifting a little off the last, never crossing it; how many follows the topic's
 * independent sources. Islands are packed as their circumscribed circles with a gap, so two never overlap; a label is
 * fitted inside the circle inscribed around the summit, so it never leaves its island.
 */

/** What the map needs of a topic. `related` is drawn when present; the knowledge map does not send it today. */
export type CloudTopic = {
  readonly id: string
  readonly label: string
  /** What the area stands for: the topic's files. */
  readonly size: number
  /** What the rings stand for: the topic's independent sources. */
  readonly depth?: number
  /** Ids of related topics, with how much they share. */
  readonly related?: readonly { readonly id: string; readonly weight?: number }[]
}

export type CloudLink = { readonly source: string; readonly target: string; readonly weight: number }

// ---- seeded numbers ----

/** FNV-1a, 32 bits. */
export function hashOf(text: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/** mulberry32: a sequence in [0, 1) that depends only on the seed. */
function sequence(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

// ---- shape ----

/**
 * A blob's outline, relative to the radius `R` of the circle with the same area: the radius at angle `t` is
 * `R * scale * (1 + Σ a·cos(k·t + phase))`. `inner` and `outer` are the smallest and largest radius, as ratios of `R`.
 */
export type BlobShape = {
  readonly waves: readonly { readonly k: number; readonly a: number; readonly phase: number }[]
  readonly scale: number
  readonly inner: number
  readonly outer: number
}

/** The most each harmonic bends the outline. Low harmonics carry the shape; high ones would look like noise. */
const WAVE_LIMITS: readonly (readonly [number, number])[] = [[2, 0.085], [3, 0.065], [4, 0.04], [5, 0.025]]

function rawRadius(waves: BlobShape["waves"], angle: number): number {
  let value = 1
  for (const wave of waves) value += wave.a * Math.cos(wave.k * angle + wave.phase)
  return value
}

/** The shape of a topic's blob, from its id alone. */
export function shapeOf(id: string): BlobShape {
  const next = sequence(hashOf(id))
  const waves = WAVE_LIMITS.map(([k, limit]) => ({ k, a: limit * (0.45 + 0.55 * next()), phase: next() * Math.PI * 2 }))
  // ½∫r² over the circle is π(1 + Σa²/2): dividing by its root keeps the area at πR².
  const scale = 1 / Math.sqrt(1 + waves.reduce((sum, wave) => sum + (wave.a * wave.a) / 2, 0))
  let [inner, outer] = [Infinity, 0]
  for (let step = 0; step < 720; step += 1) {
    const value = rawRadius(waves, (step / 720) * Math.PI * 2) * scale
    inner = Math.min(inner, value)
    outer = Math.max(outer, value)
  }
  // A hair of margin for what lies between the samples and for the spline through them.
  return { waves, scale, inner: inner * 0.985, outer: outer * 1.015 }
}

/** The outline's radius at `angle`, as a ratio of `R`. */
export function radiusAt(shape: BlobShape, angle: number): number {
  return rawRadius(shape.waves, angle) * shape.scale
}

export const OUTLINE_SAMPLES = 72

/** The outline as points around (`cx`, `cy`). */
export function outlinePoints(shape: BlobShape, cx: number, cy: number, radius: number, samples = OUTLINE_SAMPLES): readonly (readonly [number, number])[] {
  return Array.from({ length: samples }, (_, step) => {
    const angle = (step / samples) * Math.PI * 2
    const r = radiusAt(shape, angle) * radius
    return [cx + Math.cos(angle) * r, cy + Math.sin(angle) * r] as const
  })
}

const fixed = (value: number): string => String(Math.round(value * 100) / 100)

/** The outline as an SVG path: a closed Catmull-Rom spline through the sampled points. */
export function blobPath(shape: BlobShape, cx: number, cy: number, radius: number, samples = OUTLINE_SAMPLES): string {
  const points = outlinePoints(shape, cx, cy, radius, samples)
  const at = (index: number) => points[(index + samples) % samples]!
  const parts = [`M${fixed(at(0)[0])} ${fixed(at(0)[1])}`]
  for (let index = 0; index < samples; index += 1) {
    const [p0, p1, p2, p3] = [at(index - 1), at(index), at(index + 1), at(index + 2)]
    parts.push(`C${fixed(p1[0] + (p2[0] - p0[0]) / 6)} ${fixed(p1[1] + (p2[1] - p0[1]) / 6)} ${fixed(p2[0] - (p3[0] - p1[0]) / 6)} ${fixed(p2[1] - (p3[1] - p1[1]) / 6)} ${fixed(p2[0])} ${fixed(p2[1])}`)
  }
  return `${parts.join("")}Z`
}

/** The area inside the sampled outline (shoelace). For the tests: it equals πR² to well under a percent. */
export function outlineArea(shape: BlobShape, radius: number, samples = 720): number {
  const points = outlinePoints(shape, 0, 0, radius, samples)
  let twice = 0
  for (let index = 0; index < samples; index += 1) {
    const [a, b] = [points[index]!, points[(index + 1) % samples]!]
    twice += a[0] * b[1] - b[0] * a[1]
  }
  return Math.abs(twice) / 2
}

// ---- size ----

/** The radius of the largest blob, in layout units. */
export const UNIT_RADIUS = 100
/**
 * The smallest blob is drawn no smaller than this share of the largest one's radius: below it a topic could not be
 * seen or pressed. Sizes under (1/12)² of the largest are drawn at this floor, and only they leave proportionality.
 */
export const RADIUS_FLOOR = 1 / 12

/** Radii in layout units, area proportional to size (down to the floor). */
export function radiiOf(sizes: readonly number[]): readonly number[] {
  const largest = Math.max(1, ...sizes)
  return sizes.map((size) => UNIT_RADIUS * Math.max(RADIUS_FLOOR, Math.sqrt(Math.max(0, size) / largest)))
}

// ---- links ----

/** The links of the topics that are on the map, each pair once, by the larger of the two weights. */
export function linksOf(topics: readonly Pick<CloudTopic, "id" | "related">[]): readonly CloudLink[] {
  const known = new Set(topics.map((topic) => topic.id))
  const found = new Map<string, CloudLink>()
  for (const topic of topics) {
    for (const other of topic.related ?? []) {
      if (other.id === topic.id || !known.has(other.id)) continue
      const [source, target] = topic.id < other.id ? [topic.id, other.id] : [other.id, topic.id]
      const key = `${source}\n${target}`
      const weight = Math.max(found.get(key)?.weight ?? 0, other.weight ?? 1)
      found.set(key, { source, target, weight })
    }
  }
  return [...found.values()].sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target))
}

// ---- packing ----

export type CloudNode = {
  readonly id: string
  readonly x: number
  readonly y: number
  /** The radius of the circle with the blob's area. */
  readonly r: number
  readonly shape: BlobShape
  /** Position by size, largest first: the order of the Tab key and of the colours. */
  readonly rank: number
}

export type CloudBounds = { readonly minX: number; readonly maxX: number; readonly minY: number; readonly maxY: number }
export type CloudLayout = { readonly nodes: readonly CloudNode[]; readonly bounds: CloudBounds }

/** Clear paper kept between two islands, in layout units. */
export const GAP = 16

/** The radius a blob occupies when packed: its farthest point, plus half the gap. */
export function reachOf(node: Pick<CloudNode, "r" | "shape">): number {
  return node.r * node.shape.outer + GAP / 2
}

/** Width over height, to one decimal and within what a page gives: a pixel of resizing is not a new layout. */
export function quantizeCloudAspect(aspect: number): number {
  return Math.round(Math.min(3.2, Math.max(0.6, Number.isFinite(aspect) ? aspect : 2)) * 10) / 10
}

/**
 * Packs the blobs around the centre: the largest in the middle, the rest pulled in until they touch, related topics
 * pulled together, the whole spread to roughly `aspect` (width over height). Largest first, ties by id, so the order
 * the topics arrive in does not matter.
 */
export function packCloud(topics: readonly Pick<CloudTopic, "id" | "size">[], links: readonly CloudLink[] = [], aspect = 2): CloudLayout {
  const ordered = [...topics].sort((a, b) => b.size - a.size || a.id.localeCompare(b.id))
  const radii = radiiOf(ordered.map((topic) => topic.size))
  const shapes = ordered.map((topic) => shapeOf(topic.id))
  const count = ordered.length
  const reach = radii.map((r, index) => r * shapes[index]!.outer + GAP / 2)
  const mass = radii.map((r) => r * r)
  const xs = new Float64Array(count)
  const ys = new Float64Array(count)
  const spread = Math.min(3.2, Math.max(0.6, aspect)) ** 0.9
  // Start on a sunflower spiral, widened to the aspect: no two blobs start at the same point.
  let ring = 0
  for (let index = 1; index < count; index += 1) {
    ring += reach[index]! * reach[index]!
    const distance = reach[0]! + Math.sqrt(ring) + reach[index]!
    const angle = index * 2.399963229728653 + (hashOf(ordered[0]!.id) % 360) * (Math.PI / 180)
    xs[index] = Math.cos(angle) * distance * spread
    ys[index] = (Math.sin(angle) * distance) / spread
  }
  const index = new Map(ordered.map((topic, at) => [topic.id, at]))
  const pairs = links.flatMap((link) => {
    const [a, b] = [index.get(link.source), index.get(link.target)]
    return a === undefined || b === undefined || a === b ? [] : [{ a, b, weight: Math.min(1, Math.max(0.2, link.weight)) }]
  })
  const separate = (): number => {
    let worst = 0
    for (let a = 0; a < count; a += 1) {
      for (let b = a + 1; b < count; b += 1) {
        let dx = xs[b]! - xs[a]!
        let dy = ys[b]! - ys[a]!
        let distance = Math.hypot(dx, dy)
        const overlap = reach[a]! + reach[b]! - distance
        if (overlap <= 0) continue
        worst = Math.max(worst, overlap)
        if (distance < 1e-9) {
          // Two blobs on one point part along a direction that depends only on their order.
          const angle = (a * 31 + b * 17) * 0.618
          dx = Math.cos(angle)
          dy = Math.sin(angle)
          distance = 1
        }
        const share = mass[b]! / (mass[a]! + mass[b]!)
        const push = overlap + 1e-7
        xs[a] = xs[a]! - (dx / distance) * push * share
        ys[a] = ys[a]! - (dy / distance) * push * share
        xs[b] = xs[b]! + (dx / distance) * push * (1 - share)
        ys[b] = ys[b]! + (dy / distance) * push * (1 - share)
      }
    }
    return worst
  }
  const STEPS = 420
  for (let step = 0; step < STEPS; step += 1) {
    const heat = 1 - step / STEPS
    // Gravity, stronger up and down than sideways on a wide canvas, so the cloud spreads to the canvas.
    for (let at = 0; at < count; at += 1) {
      xs[at] = xs[at]! - (xs[at]! * 0.085 * heat) / spread
      ys[at] = ys[at]! - ys[at]! * 0.085 * heat * spread
    }
    for (const { a, b, weight } of pairs) {
      const dx = xs[b]! - xs[a]!
      const dy = ys[b]! - ys[a]!
      const distance = Math.hypot(dx, dy)
      const slack = distance - reach[a]! - reach[b]!
      if (slack <= 0 || distance < 1e-9) continue
      const pull = slack * 0.12 * weight * heat
      const share = mass[b]! / (mass[a]! + mass[b]!)
      xs[a] = xs[a]! + (dx / distance) * pull * share
      ys[a] = ys[a]! + (dy / distance) * pull * share
      xs[b] = xs[b]! - (dx / distance) * pull * (1 - share)
      ys[b] = ys[b]! - (dy / distance) * pull * (1 - share)
    }
    for (let pass = 0; pass < 3; pass += 1) if (separate() === 0) break
  }
  // Nothing pulls any more: push apart until nothing touches.
  for (let pass = 0; pass < 2000; pass += 1) if (separate() === 0) break
  let bounds: CloudBounds = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity }
  for (let at = 0; at < count; at += 1) {
    const edge = radii[at]! * shapes[at]!.outer
    bounds = { minX: Math.min(bounds.minX, xs[at]! - edge), maxX: Math.max(bounds.maxX, xs[at]! + edge), minY: Math.min(bounds.minY, ys[at]! - edge), maxY: Math.max(bounds.maxY, ys[at]! + edge) }
  }
  if (count === 0) bounds = { minX: 0, maxX: 0, minY: 0, maxY: 0 }
  const round = (value: number) => Math.round(value * 1000) / 1000
  return {
    nodes: ordered.map((topic, at) => ({ id: topic.id, x: round(xs[at]!), y: round(ys[at]!), r: radii[at]!, shape: shapes[at]!, rank: at })),
    bounds,
  }
}

/**
 * How far the two closest blobs reach into each other, as circles around their farthest points: negative when every
 * pair is clear (by at least the gap, after packing). `-Infinity` for fewer than two. For the tests.
 */
export function worstOverlap(nodes: readonly CloudNode[]): number {
  let worst = -Infinity
  for (let a = 0; a < nodes.length; a += 1) {
    for (let b = a + 1; b < nodes.length; b += 1) {
      const [first, second] = [nodes[a]!, nodes[b]!]
      worst = Math.max(worst, first.r * first.shape.outer + second.r * second.shape.outer - Math.hypot(second.x - first.x, second.y - first.y))
    }
  }
  return worst
}

// ---- fitting to the canvas ----

/** Layout point `p` is drawn at `p * k + (x, y)`. */
export type CloudView = { readonly k: number; readonly x: number; readonly y: number }

/** A lone topic, or two, is not blown up to fill the canvas: the largest blob's radius stops here (pixels). */
export const MAX_BLOB_RADIUS = 190

/** The view that shows the whole cloud centred in the canvas, `pad` pixels clear of its edges. */
export function fitCloud(bounds: CloudBounds, width: number, height: number, pad = 20): CloudView {
  if (width <= 0 || height <= 0) return { k: 1, x: 0, y: 0 }
  const k = Math.min(
    MAX_BLOB_RADIUS / UNIT_RADIUS,
    (width - pad * 2) / Math.max(bounds.maxX - bounds.minX, 1),
    (height - pad * 2) / Math.max(bounds.maxY - bounds.minY, 1),
  )
  return { k, x: width / 2 - ((bounds.minX + bounds.maxX) / 2) * k, y: height / 2 - ((bounds.minY + bounds.maxY) / 2) * k }
}

/** The canvas height for a content width: about half as tall as wide, within what a page can give. */
export function canvasHeight(width: number): number {
  return Math.round(Math.min(560, Math.max(400, width * 0.48)))
}

/** At this content width and below the page lists the topics instead of drawing the map. */
export const LIST_ONLY_WIDTH = 640

// ---- labels ----

export const LABEL_MAX_FONT = 16
export const LABEL_MIN_FONT = 10
export const LABEL_SPACING = 0.1
export const COUNT_FONT = 11
const LINE_HEIGHT = 1.28
const COUNT_GAP = 5
const SIDE_PAD = 5

/** CJK, kana, hangul and full-width forms take a full em; everything else in the mono face takes 0.62 at most. */
function isWide(char: string): boolean {
  const code = char.codePointAt(0) ?? 0
  return (code >= 0x1100 && code <= 0x11ff) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7af) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe4f) || (code >= 0xff00 && code <= 0xffef) || code >= 0x1f000
}

/** The width of `text` at `fontSize`, with `spacing` em between letters. An upper estimate for the console's mono face. */
export function textWidth(text: string, fontSize: number, spacing = LABEL_SPACING): number {
  let width = 0
  for (const char of text) width += (isWide(char) ? 1 : 0.62) + spacing
  return width * fontSize
}

type Token = { readonly text: string; readonly space: boolean }

/** Words, and each wide character on its own (they may break anywhere). `space`: a space goes before it within a line. */
function tokensOf(label: string): readonly Token[] {
  const tokens: Token[] = []
  for (const word of label.trim().split(/\s+/u)) {
    if (word === "") continue
    let run = ""
    let first = true
    const flush = () => {
      if (run === "") return
      tokens.push({ text: run, space: first })
      run = ""
      first = false
    }
    for (const char of word) {
      if (isWide(char)) {
        flush()
        tokens.push({ text: char, space: first })
        first = false
      } else run += char
    }
    flush()
  }
  return tokens
}

export type LabelFit = {
  /** `full`: the whole name. `cut`: the name ends in an ellipsis. `none`: nothing is written in the blob. */
  readonly mode: "full" | "cut" | "none"
  readonly fontSize: number
  readonly lines: readonly string[]
  /** Baselines relative to the blob's centre, one per line. */
  readonly baselines: readonly number[]
  /** Whether the count line is written, and its baseline. */
  readonly count: boolean
  readonly countBaseline: number
}

const NO_LABEL: LabelFit = { mode: "none", fontSize: 0, lines: [], baselines: [], count: false, countBaseline: 0 }

/** The width a blob with inscribed radius `inner` gives a row between `top` and `bottom` (relative to its centre). */
export function chordWidth(inner: number, top: number, bottom: number): number {
  const far = Math.max(Math.abs(top), Math.abs(bottom))
  return far >= inner ? 0 : 2 * Math.sqrt(inner * inner - far * far) - SIDE_PAD * 2
}

type Block = { readonly tops: readonly number[]; readonly countTop: number }

/** Where the rows of a label sit when the block is centred on the blob. */
function blockOf(lineCount: number, fontSize: number, count: boolean): Block {
  const line = fontSize * LINE_HEIGHT
  const height = lineCount * line + (count ? COUNT_GAP + COUNT_FONT * LINE_HEIGHT : 0)
  const top = -height / 2
  return { tops: Array.from({ length: lineCount }, (_, index) => top + index * line), countTop: top + lineCount * line + COUNT_GAP }
}

/** Fills up to `lineCount` rows greedily. `undefined` when the tokens do not all fit, unless `cut` ends the last row in an ellipsis. */
function wrap(tokens: readonly Token[], widths: readonly number[], fontSize: number, cut: boolean): readonly string[] | undefined {
  const lines: string[] = []
  let at = 0
  for (let row = 0; row < widths.length && at < tokens.length; row += 1) {
    let line = ""
    while (at < tokens.length) {
      const token = tokens[at]!
      const next = line === "" ? token.text : `${line}${token.space ? " " : ""}${token.text}`
      if (textWidth(next, fontSize) > widths[row]!) break
      line = next
      at += 1
    }
    // The name is cut on the last row, or earlier at a word too long for a row of its own.
    const last = row === widths.length - 1 || line === ""
    if (line === "" && !cut) return undefined
    if (cut && last && at < tokens.length) {
      // What is left does not fit: as much of it as the row holds, then an ellipsis.
      const token = tokens[at]!
      let rest = line === "" ? token.text : `${line}${token.space ? " " : ""}${token.text}`
      while (rest !== "" && textWidth(`${rest}…`, fontSize) > widths[row]!) rest = [...rest].slice(0, -1).join("").trimEnd()
      // A stub of a name ("HIR…") says less than the blob alone, whose name is one hover away.
      if ([...rest].length < 6) return undefined
      lines.push(`${rest}…`)
      return lines
    }
    lines.push(line)
  }
  return at < tokens.length ? undefined : lines
}

/** A label without the sign the engine puts into neutral names (`Topic \u00b7 interviews`). */
const plainLabel = (label: string): string => label.replaceAll("\u00b7", " ").trim().replace(/\s+/gu, " ")

/**
 * What is written inside a blob whose inscribed circle has radius `inner` (pixels): the name in capitals, as large as
 * fits (16px down to 10px) on one to three lines, with the count line under it; in a small blob the name alone, then
 * the name cut with an ellipsis, then nothing (the name is then on hover, on focus and in the list).
 */
export function fitLabel(label: string, countText: string, inner: number): LabelFit {
  const tokens = tokensOf(plainLabel(label).toLocaleUpperCase("en-US"))
  if (tokens.length === 0 || inner < 16) return NO_LABEL
  const attempt = (fontSize: number, lineCount: number, count: boolean, cut: boolean): LabelFit | undefined => {
    const block = blockOf(lineCount, fontSize, count)
    const line = fontSize * LINE_HEIGHT
    const widths = block.tops.map((top) => chordWidth(inner, top, top + line))
    if (widths.some((width) => width <= 0)) return undefined
    if (count && textWidth(countText, COUNT_FONT, 0.02) > chordWidth(inner, block.countTop, block.countTop + COUNT_FONT * LINE_HEIGHT)) return undefined
    const lines = wrap(tokens, widths, fontSize, cut)
    if (lines === undefined || (!cut && lines.length !== lineCount)) return undefined
    const used = blockOf(lines.length, fontSize, count)
    return {
      mode: cut && lines[lines.length - 1]!.endsWith("…") ? "cut" : "full", fontSize, lines,
      baselines: used.tops.map((top) => top + fontSize * 0.5 * LINE_HEIGHT + fontSize * 0.36),
      count, countBaseline: used.countTop + COUNT_FONT * 0.5 * LINE_HEIGHT + COUNT_FONT * 0.36,
    }
  }
  const largest = Math.round(Math.min(LABEL_MAX_FONT, Math.max(LABEL_MIN_FONT, inner * 0.15)))
  for (let fontSize = largest; fontSize >= LABEL_MIN_FONT; fontSize -= 1) {
    for (let lineCount = 1; lineCount <= 3; lineCount += 1) {
      const fit = attempt(fontSize, lineCount, true, false)
      if (fit !== undefined) return fit
    }
  }
  for (let lineCount = 1; lineCount <= 3; lineCount += 1) {
    const fit = attempt(LABEL_MIN_FONT, lineCount, false, false)
    if (fit !== undefined) return fit
  }
  for (const count of [true, false]) {
    const fit = attempt(LABEL_MIN_FONT, 2, count, true)
    if (fit !== undefined) return fit
  }
  return NO_LABEL
}

/** The box a fitted label takes around the blob's centre (pixels), with `pad` around the text. `undefined` with no label. */
export function labelBox(label: LabelFit, countText: string, pad = 4): { readonly x0: number; readonly y0: number; readonly x1: number; readonly y1: number } | undefined {
  if (label.mode === "none") return undefined
  const widths = label.lines.map((line) => textWidth(line, label.fontSize))
  if (label.count) widths.push(textWidth(countText, COUNT_FONT, 0.02))
  const half = Math.max(...widths) / 2 + pad
  const top = label.baselines[0]! - label.fontSize * 0.36 - (label.fontSize * LINE_HEIGHT) / 2 - pad
  const bottom = (label.count ? label.countBaseline - COUNT_FONT * 0.36 + (COUNT_FONT * LINE_HEIGHT) / 2 : label.baselines[label.baselines.length - 1]! - label.fontSize * 0.36 + (label.fontSize * LINE_HEIGHT) / 2) + pad
  return { x0: -half, y0: top, x1: half, y1: bottom }
}

// ---- contour rings ----

/** Each ring is this much smaller than the one outside it, as a share of the outline. */
export const RING_STEP = 0.16
export const MIN_RINGS = 2
export const MAX_RINGS = 5

/**
 * How many rings a topic's island has, by its independent sources: two at least, one more each time the sources
 * quadruple (4, 16, 64), five at most.
 */
export function ringCount(sources: number): number {
  const steps = sources >= 1 ? Math.floor(Math.log(sources) / Math.log(4) + 1e-9) : 0
  return Math.min(MAX_RINGS, MIN_RINGS + steps)
}

/** The rings an island of `radius` pixels has room for: a ring every 11 pixels of radius, one at least. Small islands show fewer than `ringCount`. */
export function roomForRings(count: number, radius: number): number {
  return Math.max(1, Math.min(count, Math.floor(radius / 11)))
}

/** A ring: the outline scaled by `scale` and moved by (`dx`, `dy`), both as ratios of the island's radius. Ring 0 is the outline. */
export type Ring = { readonly scale: number; readonly dx: number; readonly dy: number }

/**
 * The rings of an island, outermost first. Every ring drifts from the one outside it, mostly toward one side (so the
 * rings bunch up there, like a slope), by less than half of what would let the two touch.
 */
export function ringsOf(id: string, shape: BlobShape, count: number): readonly Ring[] {
  const next = sequence(hashOf(`${id}/rings`))
  const toward = next() * Math.PI * 2
  const rings: Ring[] = [{ scale: 1, dx: 0, dy: 0 }]
  for (let index = 1; index < count; index += 1) {
    const last = rings[index - 1]!
    const angle = toward + (next() - 0.5) * 1.3
    const reach = RING_STEP * shape.inner * 0.45 * (0.35 + 0.65 * next())
    rings.push({ scale: 1 - index * RING_STEP, dx: last.dx + Math.cos(angle) * reach, dy: last.dy + Math.sin(angle) * reach })
  }
  return rings
}

/** A ring as an SVG path, for an island at (`cx`, `cy`) of `radius`. */
export function ringPath(shape: BlobShape, cx: number, cy: number, radius: number, ring: Ring, samples = OUTLINE_SAMPLES): string {
  return blobPath(shape, cx + ring.dx * radius, cy + ring.dy * radius, radius * ring.scale, samples)
}

/** A ring as points. */
export function ringPoints(shape: BlobShape, cx: number, cy: number, radius: number, ring: Ring, samples = OUTLINE_SAMPLES): readonly (readonly [number, number])[] {
  return outlinePoints(shape, cx + ring.dx * radius, cy + ring.dy * radius, radius * ring.scale, samples)
}

// ---- labels beside an island ----

export type Box = { readonly x0: number; readonly y0: number; readonly x1: number; readonly y1: number }
export type Disc = { readonly cx: number; readonly cy: number; readonly reach: number }

function boxMeetsDisc(box: Box, disc: Disc, clear: number): boolean {
  const [nx, ny] = [Math.min(box.x1, Math.max(box.x0, disc.cx)), Math.min(box.y1, Math.max(box.y0, disc.cy))]
  return Math.hypot(nx - disc.cx, ny - disc.cy) < disc.reach + clear
}

function boxesMeet(a: Box, b: Box, clear: number): boolean {
  return a.x0 < b.x1 + clear && b.x0 < a.x1 + clear && a.y0 < b.y1 + clear && b.y0 < a.y1 + clear
}

/**
 * Where a label of `width` × `height` goes beside an island that is too small to hold it: under it, over it, right of
 * it, left of it, then off its four corners: the first place that is inside the canvas and clear of every island and of the labels already
 * placed. `undefined` when there is none: the name is then on hover, on focus and in the list.
 */
export function placeBeside(island: Disc, width: number, height: number, islands: readonly Disc[], taken: readonly Box[], canvas: { readonly width: number; readonly height: number }, clear = 3): Box | undefined {
  const { cx, cy, reach } = island
  const off = reach + 5
  const slant = off * Math.SQRT1_2
  const places: readonly Box[] = [
    { x0: cx - width / 2, y0: cy + off, x1: cx + width / 2, y1: cy + off + height },
    { x0: cx - width / 2, y0: cy - off - height, x1: cx + width / 2, y1: cy - off },
    { x0: cx + off, y0: cy - height / 2, x1: cx + off + width, y1: cy + height / 2 },
    { x0: cx - off - width, y0: cy - height / 2, x1: cx - off, y1: cy + height / 2 },
    // Then off the four corners, the label's near corner as far from the island as the sides are.
    { x0: cx + slant, y0: cy + slant, x1: cx + slant + width, y1: cy + slant + height },
    { x0: cx - slant - width, y0: cy + slant, x1: cx - slant, y1: cy + slant + height },
    { x0: cx + slant, y0: cy - slant - height, x1: cx + slant + width, y1: cy - slant },
    { x0: cx - slant - width, y0: cy - slant - height, x1: cx - slant, y1: cy - slant },
  ]
  return places.find((box) => box.x0 >= 4 && box.y0 >= 4 && box.x1 <= canvas.width - 4 && box.y1 <= canvas.height - 4
    && !islands.some((other) => boxMeetsDisc(box, other, other === island ? 1 : clear)) && !taken.some((other) => boxesMeet(box, other, clear)))
}

/** A name on one line of at most `max` characters, cut with an ellipsis. */
export function shortName(label: string, max = 22): string {
  const points = [...plainLabel(label).toLocaleUpperCase("en-US")]
  return points.length <= max ? points.join("") : `${points.slice(0, max - 1).join("").trimEnd()}…`
}

// ---- routes ----

type RouteEnd = Disc & { readonly radius: number; readonly shape: BlobShape }

const ROUTE_BENDS = [0.16, -0.16, 0.32, -0.32, 0] as const

/**
 * A route between two related islands: a gentle curve from outline to outline. Of a few bends to either side it takes
 * the first that passes clear of every other island (so it never runs over an island's label); when none does, the one
 * that crosses the least. The first bend tried depends on the pair's ids.
 */
export function routePath(a: RouteEnd, b: RouteEnd, others: readonly Disc[], seed: string): string {
  const angle = Math.atan2(b.cy - a.cy, b.cx - a.cx)
  const [fromR, toR] = [radiusAt(a.shape, angle) * a.radius + 3, radiusAt(b.shape, angle + Math.PI) * b.radius + 3]
  const from = { x: a.cx + Math.cos(angle) * fromR, y: a.cy + Math.sin(angle) * fromR }
  const to = { x: b.cx - Math.cos(angle) * toR, y: b.cy - Math.sin(angle) * toR }
  const [dx, dy] = [to.x - from.x, to.y - from.y]
  const flip = hashOf(seed) % 2 === 0 ? 1 : -1
  let best: { readonly cost: number; readonly cx: number; readonly cy: number } | undefined
  for (const bend of ROUTE_BENDS) {
    const [qx, qy] = [(from.x + to.x) / 2 - dy * bend * flip, (from.y + to.y) / 2 + dx * bend * flip]
    let cost = 0
    for (let step = 1; step < 24; step += 1) {
      const t = step / 24
      const [x, y] = [(1 - t) ** 2 * from.x + 2 * t * (1 - t) * qx + t * t * to.x, (1 - t) ** 2 * from.y + 2 * t * (1 - t) * qy + t * t * to.y]
      for (const other of [a, b, ...others]) cost += Math.max(0, other.reach + 2 - Math.hypot(x - other.cx, y - other.cy))
    }
    if (best === undefined || cost < best.cost - 1e-9) best = { cost, cx: qx, cy: qy }
    if (cost === 0) break
  }
  return `M${fixed(from.x)} ${fixed(from.y)}Q${fixed(best!.cx)} ${fixed(best!.cy)} ${fixed(to.x)} ${fixed(to.y)}`
}
