import assert from "node:assert/strict"
import { test } from "node:test"
import {
  COUNT_FONT, GAP, LABEL_MAX_FONT, LABEL_MIN_FONT, LIST_ONLY_WIDTH, MAX_BLOB_RADIUS, MAX_RINGS, MIN_RINGS, RADIUS_FLOOR, RING_STEP, UNIT_RADIUS,
  blobPath, canvasHeight, chordWidth, fitCloud, fitLabel, hashOf, labelBox, linksOf, outlineArea, outlinePoints, packCloud, placeBeside, quantizeCloudAspect,
  radiiOf, radiusAt, ringCount, ringPath, ringPoints, ringsOf, roomForRings, routePath, shapeOf, shortName, textWidth, worstOverlap,
} from "./knowledge-cloud-layout.ts"

// The topic map's pure rules: a topic keeps its outline, area follows files, islands never overlap, rings are nested
// and never cross, their number follows the sources, and a label stays inside its island.

const DEMO = [
  { id: "kt_demo01", size: 58 }, { id: "kt_demo02", size: 31 }, { id: "kt_demo04", size: 24 }, { id: "kt_demo03", size: 14 },
  { id: "kt_demo06", size: 9 }, { id: "kt_demo07", size: 6 }, { id: "kt_demo05", size: 4 }, { id: "kt_demo08", size: 2 },
]
const many = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `kt_many${String(index)}`, size: Math.max(1, Math.round(480 / (index + 1) ** 1.25)) }))

test("shape: the same id gives the same outline every time, different ids give different outlines", () => {
  assert.deepEqual(shapeOf("kt_demo01"), shapeOf("kt_demo01"))
  assert.equal(blobPath(shapeOf("kt_demo01"), 10, 20, 80), blobPath(shapeOf("kt_demo01"), 10, 20, 80))
  assert.notEqual(blobPath(shapeOf("kt_demo01"), 0, 0, 80), blobPath(shapeOf("kt_demo02"), 0, 0, 80))
  assert.equal(hashOf("kt_demo01"), hashOf("kt_demo01"))
  assert.match(blobPath(shapeOf("kt_demo01"), 0, 0, 80), /^M-?[\d.]+ -?[\d.]+(C[-\d. ]+){72}Z$/u)
})

test("shape: an organic outline, never far from round, and always between its inner and outer radius", () => {
  for (const id of [...DEMO.map((topic) => topic.id), ...many(60).map((topic) => topic.id), "", "主题"]) {
    const shape = shapeOf(id)
    assert.ok(shape.inner > 0.72 && shape.inner < 1, `${id} inner ${String(shape.inner)}`)
    assert.ok(shape.outer > 1 && shape.outer < 1.26, `${id} outer ${String(shape.outer)}`)
    for (let step = 0; step < 2000; step += 1) {
      const r = radiusAt(shape, (step / 2000) * Math.PI * 2)
      assert.ok(r >= shape.inner && r <= shape.outer)
    }
    for (const [x, y] of outlinePoints(shape, 0, 0, 50)) assert.ok(Math.hypot(x, y) <= 50 * shape.outer)
  }
})

test("size: an island's area is proportional to the topic's files", () => {
  const radii = radiiOf(DEMO.map((topic) => topic.size))
  assert.equal(radii[0], UNIT_RADIUS)
  DEMO.forEach((topic, index) => {
    const area = outlineArea(shapeOf(topic.id), radii[index]!)
    const expected = Math.PI * UNIT_RADIUS ** 2 * (topic.size / 58)
    assert.ok(Math.abs(area / expected - 1) < 0.005, `${topic.id}: ${String(area)} for ${String(expected)}`)
  })
  // Twice the files, twice the area.
  const [a, b] = radiiOf([40, 20])
  assert.ok(Math.abs((a! * a!) / (b! * b!) - 2) < 1e-9)
})

test("size: a topic far smaller than the largest is still drawn at the floor; nothing breaks on zero or one topic", () => {
  const radii = radiiOf([5000, 1, 0])
  assert.equal(radii[1], UNIT_RADIUS * RADIUS_FLOOR)
  assert.equal(radii[2], UNIT_RADIUS * RADIUS_FLOOR)
  assert.deepEqual(radiiOf([]), [])
  assert.deepEqual(radiiOf([0]), [UNIT_RADIUS * RADIUS_FLOOR])
  assert.deepEqual(packCloud([]).nodes, [])
  const one = packCloud([{ id: "kt_one", size: 7 }])
  assert.equal(one.nodes.length, 1)
  assert.deepEqual([one.nodes[0]!.x, one.nodes[0]!.y, one.nodes[0]!.r], [0, 0, UNIT_RADIUS])
})

test("packing: no two blobs overlap, with the gap kept, for a few topics and for many, at every aspect", () => {
  for (const topics of [DEMO, DEMO.slice(0, 2), many(30), many(54), many(120), Array.from({ length: 12 }, (_, index) => ({ id: `same${String(index)}`, size: 10 }))]) {
    for (const aspect of [0.8, 1.4, 2.1, 3]) {
      const { nodes, bounds } = packCloud(topics, [], aspect)
      assert.equal(nodes.length, topics.length)
      assert.ok(nodes.length < 2 || worstOverlap(nodes) <= -GAP + 0.01, `${String(topics.length)} topics at ${String(aspect)}: ${String(worstOverlap(nodes))}`)
      for (const node of nodes) {
        assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y))
        const edge = node.r * node.shape.outer
        assert.ok(node.x - edge >= bounds.minX - 1e-3 && node.x + edge <= bounds.maxX + 1e-3 && node.y - edge >= bounds.minY - 1e-3 && node.y + edge <= bounds.maxY + 1e-3)
      }
    }
  }
})

test("packing: deterministic, and the order the topics arrive in does not matter", () => {
  const first = packCloud(DEMO, [], 2.1)
  assert.deepEqual(packCloud(DEMO, [], 2.1), first)
  assert.deepEqual(packCloud([...DEMO].reverse(), [], 2.1), first)
  assert.deepEqual(first.nodes.map((node) => node.id), ["kt_demo01", "kt_demo02", "kt_demo04", "kt_demo03", "kt_demo06", "kt_demo07", "kt_demo05", "kt_demo08"])
  assert.deepEqual(first.nodes.map((node) => node.rank), [0, 1, 2, 3, 4, 5, 6, 7])
})

test("packing: the cloud is compact and spreads to a wide canvas", () => {
  const wide = packCloud(DEMO, [], 2.1).bounds
  const tall = packCloud(DEMO, [], 0.8).bounds
  const ratio = (bounds: typeof wide) => (bounds.maxX - bounds.minX) / (bounds.maxY - bounds.minY)
  assert.ok(ratio(wide) > 1.5, String(ratio(wide)))
  assert.ok(ratio(tall) < 1.1, String(ratio(tall)))
  const area = radiiOf(DEMO.map((topic) => topic.size)).reduce((sum, r) => sum + Math.PI * r * r, 0)
  assert.ok(area / ((wide.maxX - wide.minX) * (wide.maxY - wide.minY)) > 0.3)
})

test("links: each pair once, unknown and self links dropped; linked topics end up closer", () => {
  const topics = [
    { id: "a", related: [{ id: "b", weight: 0.4 }, { id: "a" }, { id: "gone" }] },
    { id: "b", related: [{ id: "a", weight: 0.9 }] },
    { id: "c", related: [{ id: "a" }] },
  ]
  assert.deepEqual(linksOf(topics), [{ source: "a", target: "b", weight: 0.9 }, { source: "a", target: "c", weight: 1 }])
  assert.deepEqual(linksOf([{ id: "a" }, { id: "b" }]), [])
  const even = Array.from({ length: 14 }, (_, index) => ({ id: `t${String(index).padStart(2, "0")}`, size: 10 }))
  const distance = (layout: ReturnType<typeof packCloud>, a: string, b: string) => {
    const [first, second] = [layout.nodes.find((node) => node.id === a)!, layout.nodes.find((node) => node.id === b)!]
    return Math.hypot(first.x - second.x, first.y - second.y)
  }
  const free = packCloud(even, [], 2)
  // The two that end up farthest apart when nothing links them.
  let pair: readonly [string, string] = ["t00", "t01"]
  for (const a of even) for (const b of even) if (distance(free, a.id, b.id) > distance(free, pair[0], pair[1])) pair = [a.id, b.id]
  const linked = packCloud(even, [{ source: pair[0], target: pair[1], weight: 1 }], 2)
  assert.ok(distance(linked, pair[0], pair[1]) < distance(free, pair[0], pair[1]) * 0.6)
  assert.ok(worstOverlap(linked.nodes) <= -GAP + 0.01)
})

test("fit: the whole cloud inside the canvas, centred, and a lone topic is not blown up", () => {
  for (const [width, height] of [[1088, 522], [720, 400], [641, 400]] as const) {
    const { nodes, bounds } = packCloud(many(54), [], quantizeCloudAspect(width / height))
    const view = fitCloud(bounds, width, height)
    for (const node of nodes) {
      const [cx, cy, edge] = [node.x * view.k + view.x, node.y * view.k + view.y, node.r * node.shape.outer * view.k]
      assert.ok(cx - edge >= 19.9 && cx + edge <= width - 19.9 && cy - edge >= 19.9 && cy + edge <= height - 19.9)
    }
  }
  const one = packCloud([{ id: "kt_one", size: 3 }])
  const view = fitCloud(one.bounds, 1088, 522)
  assert.equal(one.nodes[0]!.r * view.k, MAX_BLOB_RADIUS)
  assert.ok(Math.abs(view.x - 544) < 30 && Math.abs(view.y - 261) < 30)
  assert.deepEqual(fitCloud(one.bounds, 0, 0), { k: 1, x: 0, y: 0 })
  assert.equal(canvasHeight(1088), 522)
  assert.equal(canvasHeight(400), 400)
  assert.equal(canvasHeight(2400), 560)
  assert.equal(quantizeCloudAspect(2.0842), 2.1)
  assert.equal(quantizeCloudAspect(Number.NaN), 2)
  assert.equal(LIST_ONLY_WIDTH, 640)
})

/** Every row of a fitted label lies inside the inscribed circle. */
function assertInside(label: ReturnType<typeof fitLabel>, countText: string, inner: number) {
  const line = label.fontSize * 1.28
  label.lines.forEach((text, row) => {
    const middle = label.baselines[row]! - label.fontSize * 0.36
    assert.ok(textWidth(text, label.fontSize) <= chordWidth(inner, middle - line / 2, middle + line / 2) + 1e-6, `"${text}" at ${String(label.fontSize)}px in ${String(inner)}`)
  })
  if (label.count) {
    const middle = label.countBaseline - COUNT_FONT * 0.36
    assert.ok(textWidth(countText, COUNT_FONT, 0.02) <= chordWidth(inner, middle - COUNT_FONT * 0.64, middle + COUNT_FONT * 0.64) + 1e-6)
    assert.ok(label.countBaseline > label.baselines[label.baselines.length - 1]!)
  }
}

test("label: capitals, as large as fits, wrapped to at most three lines, with the count under it", () => {
  const big = fitLabel("Launch planning and on-call", "58 files", 150)
  assert.equal(big.mode, "full")
  assert.equal(big.fontSize, LABEL_MAX_FONT)
  assert.equal(big.lines.join(" "), "LAUNCH PLANNING AND ON-CALL")
  assert.ok(big.lines.length <= 3 && big.count)
  const medium = fitLabel("Support tickets and imports", "24 files", 60)
  assert.equal(medium.mode, "full")
  assert.ok(medium.fontSize < LABEL_MAX_FONT && medium.fontSize >= LABEL_MIN_FONT)
  assert.ok(medium.lines.length >= 2 && medium.lines.length <= 3)
  assert.equal(medium.lines.join(" "), "SUPPORT TICKETS AND IMPORTS")
  assert.deepEqual(fitLabel("Pricing", "1 file", 60).lines, ["PRICING"])
  // The font grows with the blob.
  const sizes = [40, 60, 80, 110, 150].map((inner) => fitLabel("Pricing and refunds", "31 files", inner).fontSize)
  assert.deepEqual(sizes, [...sizes].sort((a, b) => a - b))
})

test("label: what does not fit is cut with an ellipsis, and a very small blob has no label at all", () => {
  const long = "Quarterly business review preparation, customer advisory board follow-ups and renewal forecasting for the enterprise segment"
  const cut = fitLabel(long, "120 files", 60)
  assert.equal(cut.mode, "cut")
  assert.ok(cut.lines.length <= 3 && cut.lines[cut.lines.length - 1]!.endsWith("…"))
  assert.equal(cut.fontSize, LABEL_MIN_FONT)
  const word = fitLabel("Internationalization-and-localization-pipeline-migration", "38 files", 50)
  assert.equal(word.mode, "cut")
  assert.match(word.lines.join(""), /^INTERNAT.*…$/u)
  assert.equal(fitLabel("Hiring plan", "2 files", 14).mode, "none")
  assert.equal(fitLabel("Hiring plan", "2 files", 21).mode, "none")
  assert.equal(fitLabel("", "2 files", 120).mode, "none")
  assert.equal(fitLabel("   ", "2 files", 120).mode, "none")
  // A small blob drops the count before it cuts the name.
  const small = fitLabel("Security review", "6 files", 40)
  assert.deepEqual([small.mode, small.count, small.lines], ["full", false, ["SECURITY", "REVIEW"]])
})

test("label: neutral names and Chinese names are fitted like any other; wide characters break anywhere", () => {
  const neutral = fitLabel("Topic · interviews", "4 files", 62)
  assert.equal(neutral.lines.join(" "), "TOPIC INTERVIEWS")
  const chinese = fitLabel("上线计划与值班安排、回滚预案和灰度发布节奏", "64 个文件", 90)
  assert.equal(chinese.mode, "full")
  assert.equal(chinese.lines.join(""), "上线计划与值班安排、回滚预案和灰度发布节奏")
  assert.ok(chinese.lines.length >= 2)
  assert.equal(textWidth("上线", 10, 0), 20)
  assert.ok(Math.abs(textWidth("AB", 10, 0) - 12.4) < 1e-9)
})

test("label: every row stays inside the blob, whatever the name and the size", () => {
  const names = [
    "Launch planning and on-call", "Pricing and refunds", "Topic · interviews", "Hiring plan", "A", "ACME contract terms",
    "Quarterly business review preparation, customer advisory board follow-ups and renewal forecasting for the enterprise segment",
    "Internationalization-and-localization-pipeline-migration", "上线计划与值班安排、回滚预案和灰度发布节奏", "定价 and refunds 2026",
  ]
  for (const name of names) {
    // An older engine names a topic "Topic · x": the dot is not drawn.
    const drawn = name.replace("·", "").toLocaleUpperCase("en-US").replace(/\s/gu, "")
    for (let inner = 10; inner <= 180; inner += 3) {
      const label = fitLabel(name, "1,204 files", inner)
      if (label.mode === "none") {
        assert.equal(labelBox(label, "1,204 files"), undefined)
        continue
      }
      assertInside(label, "1,204 files", inner)
      assert.ok(label.fontSize >= LABEL_MIN_FONT && label.fontSize <= LABEL_MAX_FONT && label.lines.length <= 3)
      if (label.mode === "full") assert.equal(label.lines.join("").replace(/\s/gu, ""), drawn)
      // The plate holds every row, and its corners stay within a cell of the cloud's inscribed circle.
      const box = labelBox(label, "1,204 files")!
      assert.ok(box.x0 === -box.x1 && box.y0 < 0 && box.y1 > 0)
      for (const text of label.lines) assert.ok(textWidth(text, label.fontSize) <= box.x1 - box.x0)
      assert.ok(Math.hypot(box.x1, Math.max(-box.y0, box.y1)) <= inner + 10)
    }
  }
})

// ---- contour rings ----

test("rings: two at least, one more each time the independent sources quadruple, five at most", () => {
  assert.deepEqual([0, 1, 2, 3].map(ringCount), [2, 2, 2, 2])
  assert.deepEqual([4, 8, 15].map(ringCount), [3, 3, 3])
  assert.deepEqual([16, 49, 63].map(ringCount), [4, 4, 4])
  assert.deepEqual([64, 255, 256, 100_000].map(ringCount), [5, 5, 5, 5])
  assert.equal(ringCount(Number.NaN), MIN_RINGS)
  assert.equal(ringCount(-3), MIN_RINGS)
  let last = 0
  for (let sources = 0; sources < 2000; sources += 1) {
    const count = ringCount(sources)
    assert.ok(count >= last && count >= MIN_RINGS && count <= MAX_RINGS)
    last = count
  }
  // A small island shows only the rings it has room for.
  assert.equal(roomForRings(5, 190), 5)
  assert.equal(roomForRings(5, 40), 3)
  assert.equal(roomForRings(4, 24), 2)
  assert.equal(roomForRings(3, 8), 1)
  assert.equal(roomForRings(2, 190), 2)
})

test("rings: the same topic has the same rings every time; ring 0 is the outline; each is an even step smaller", () => {
  const shape = shapeOf("kt_demo01")
  const rings = ringsOf("kt_demo01", shape, 5)
  assert.deepEqual(ringsOf("kt_demo01", shape, 5), rings)
  assert.deepEqual(rings[0], { scale: 1, dx: 0, dy: 0 })
  assert.equal(ringPath(shape, 40, 50, 80, rings[0]!), blobPath(shape, 40, 50, 80))
  rings.forEach((ring, index) => { assert.ok(Math.abs(ring.scale - (1 - index * RING_STEP)) < 1e-12) })
  // Fewer rings are the first of more: an island keeps its inner lines when it grows a ring.
  assert.deepEqual(ringsOf("kt_demo01", shape, 3), rings.slice(0, 3))
  assert.notDeepEqual(ringsOf("kt_demo02", shapeOf("kt_demo02"), 5).slice(1), rings.slice(1))
  // Rings are not concentric: each drifts off the last.
  for (let index = 1; index < rings.length; index += 1) assert.ok(Math.hypot(rings[index]!.dx - rings[index - 1]!.dx, rings[index]!.dy - rings[index - 1]!.dy) > 0.005)
  assert.equal(ringsOf("kt_demo01", shape, 1).length, 1)
})

/** Whether (`x`, `y`) is inside the closed polygon, and how far it is from the polygon's nearest vertex. */
function inside(polygon: readonly (readonly [number, number])[], x: number, y: number): boolean {
  let within = false
  for (let a = 0, b = polygon.length - 1; a < polygon.length; b = a, a += 1) {
    const [[ax, ay], [bx, by]] = [polygon[a]!, polygon[b]!]
    if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) within = !within
  }
  return within
}

test("rings: nested, never crossing, with clear paper between one ring and the next, for every topic", () => {
  const ids = [...DEMO.map((topic) => topic.id), ...many(120).map((topic) => topic.id), "", "主题", "kt_skeleton_a"]
  for (const id of ids) {
    const shape = shapeOf(id)
    const rings = ringsOf(id, shape, MAX_RINGS)
    const radius = 100
    for (let index = 1; index < rings.length; index += 1) {
      const outer = ringPoints(shape, 0, 0, radius, rings[index - 1]!, 360)
      const inner = ringPoints(shape, 0, 0, radius, rings[index]!, 360)
      let nearest = Infinity
      for (const [x, y] of inner) {
        assert.ok(inside(outer, x, y), `${id}: ring ${String(index)} leaves ring ${String(index - 1)}`)
        for (const [ox, oy] of outer) nearest = Math.min(nearest, Math.hypot(ox - x, oy - y))
      }
      // At least a third of the even step stays between two neighbouring rings, everywhere around.
      assert.ok(nearest > RING_STEP * radius * shape.inner * 0.33, `${id}: rings ${String(index - 1)} and ${String(index)} come within ${String(nearest)}`)
    }
    // The summit stays well inside the island.
    const summit = rings[rings.length - 1]!
    assert.ok(Math.hypot(summit.dx, summit.dy) < shape.inner * 0.3)
  }
})

// ---- labels beside an island, routes ----

test("beside: a small island's name goes under it, or over it, right or left of it, wherever the paper is free", () => {
  const canvas = { width: 600, height: 400 }
  const island = { cx: 300, cy: 200, reach: 20 }
  const under = placeBeside(island, 80, 24, [island], [], canvas)
  assert.deepEqual(under, { x0: 260, y0: 225, x1: 340, y1: 249 })
  // Another island under it: the name goes over it instead.
  const below = { cx: 300, cy: 262, reach: 30 }
  assert.deepEqual(placeBeside(island, 80, 24, [island, below], [], canvas), { x0: 260, y0: 151, x1: 340, y1: 175 })
  // A label already there too: right of it.
  assert.deepEqual(placeBeside(island, 80, 24, [island, below], [{ x0: 250, y0: 150, x1: 350, y1: 176 }], canvas), { x0: 325, y0: 188, x1: 405, y1: 212 })
  // The four sides taken: off a corner.
  const sides = [{ cx: 270, cy: 250, reach: 15 }, { cx: 300, cy: 150, reach: 20 }, { cx: 400, cy: 200, reach: 20 }, { cx: 220, cy: 200, reach: 20 }]
  const corner = placeBeside(island, 60, 20, [island, ...sides], [], canvas)!
  const slant = 25 * Math.SQRT1_2
  assert.deepEqual([corner.x0, corner.y0, corner.x1, corner.y1].map((value) => Math.round(value * 100)), [300 + slant, 200 + slant, 360 + slant, 220 + slant].map((value) => Math.round(value * 100)))
  // Boxed in all around, or at the edge of the canvas with no room: nowhere.
  const wall = Array.from({ length: 12 }, (_, index) => ({ cx: 300 + Math.cos(index * Math.PI / 6) * 60, cy: 200 + Math.sin(index * Math.PI / 6) * 60, reach: 30 }))
  assert.equal(placeBeside(island, 80, 24, [island, ...wall], [], canvas), undefined)
  assert.equal(placeBeside({ cx: 20, cy: 20, reach: 12 }, 300, 380, [], [], canvas), undefined)
  const placed = placeBeside({ cx: 30, cy: 380, reach: 12 }, 50, 24, [], [], canvas)!
  assert.ok(placed.x0 >= 4 && placed.y1 <= 396)
  assert.equal(shortName("Hiring plan"), "HIRING PLAN")
  assert.equal(shortName("  Topic ·   interviews "), "TOPIC INTERVIEWS")
  assert.equal([...shortName("Quarterly business review preparation and follow-ups")].length, 22)
  assert.ok(shortName("Quarterly business review preparation and follow-ups").endsWith("…"))
})

test("routes: from shore to shore, bending around an island that lies between", () => {
  const end = (id: string, cx: number, cy: number, radius: number) => ({ cx, cy, radius, shape: shapeOf(id), reach: radius * shapeOf(id).outer })
  const [a, b] = [end("a", 100, 200, 40), end("b", 500, 200, 40)]
  const open = routePath(a, b, [], "a b")
  assert.match(open, /^M[\d.]+ [\d.]+Q[\d.]+ [\d.]+ [\d.]+ [\d.]+$/u)
  assert.equal(routePath(a, b, [], "a b"), open)
  const numbers = (path: string) => path.match(/-?[\d.]+/gu)!.map(Number)
  const [x0, , , , x1] = numbers(open)
  // It starts and ends outside the two islands.
  assert.ok(x0! > 100 + 40 * shapeOf("a").inner && x1! < 500 - 40 * shapeOf("b").inner)
  // An island in the middle: the curve takes a bend that clears it.
  const between = { cx: 300, cy: 200, reach: 45 }
  const [fx, fy, qx, qy, tx, ty] = numbers(routePath(a, b, [between], "a b"))
  for (let step = 0; step <= 40; step += 1) {
    const t = step / 40
    const [x, y] = [(1 - t) ** 2 * fx! + 2 * t * (1 - t) * qx! + t * t * tx!, (1 - t) ** 2 * fy! + 2 * t * (1 - t) * qy! + t * t * ty!]
    assert.ok(Math.hypot(x - between.cx, y - between.cy) > between.reach, `the route crosses the island at ${String(x)},${String(y)}`)
  }
})
