import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type Force, type SimulationLinkDatum, type SimulationNodeDatum } from "d3-force"

import { quantizeAspect, radiusOf, type LayoutNode } from "./graph-shape.ts"

export type { LayoutNode } from "./graph-shape.ts"

/**
 * 脑图的排版：一次力导向模拟，把几百个节点收成一团紧凑的簇。
 *
 * - 连着的拉近（连线很短），互相推开的力只在近处起作用，再加一股较强的向心力：图是一整团，不是一片散点。
 * - 碰撞力按半径挡住重叠：连线多的资料画得大，周围自然空出一圈。
 * - 横竖两个方向的向心力按画布的宽高比分开设，簇的形状跟着画布走（高的画布排成竖的一团）。
 * - 结果是确定的：起点由节点 id 的哈希决定，节点按 id 排序后再模拟，和数据到达的先后无关；同一份数据、同一个宽高比，
 *   每次排出来一样。模拟跑固定的轮数后停下，不会一直抖。
 *
 * 这个模块不碰 DOM：浏览器里在 Worker 里跑（`graph-layout.worker.ts`），没有 Worker 的环境（测试）按需加载后直接调用。
 */

export type LayoutEdge = { readonly from: string; readonly to: string }
export type GraphMode = "ascii" | "ribbon" | "galaxy"
export type LayoutRequest = {
  readonly mode?: GraphMode
  readonly nodes: readonly LayoutNode[]
  readonly edges: readonly LayoutEdge[]
  /** 画布的宽除以高。 */
  readonly aspect: number
}
/** 排版的结果：每个节点的坐标，以簇的中心为原点，单位是缩放为 1 时的像素。 */
export type LayoutResult = ReadonlyMap<string, { readonly x: number; readonly y: number }>

/** FNV-1a：把 id 变成一个确定的 32 位整数。 */
function hash(text: string): number {
  let value = 0x811c9dc5
  for (let at = 0; at < text.length; at += 1) {
    value ^= text.charCodeAt(at)
    value = Math.imul(value, 0x01000193)
  }
  return value >>> 0
}

type SimNode = SimulationNodeDatum & { readonly id: string; readonly r: number }

const TICKS = 280

/**
 * 斥力隔一轮算一次、力度加倍：它占了模拟八成的时间（一千个节点每轮约 2 毫秒），而近处的斥力变化慢，
 * 隔轮算排出来的形状看不出差别，时间省一半。
 */
function everyOtherTick(inner: Force<SimNode, undefined>): Force<SimNode, undefined> {
  let tick = 0
  const force = (alpha: number): void => {
    tick += 1
    if (tick % 2 === 1) inner(alpha * 2)
  }
  force.initialize = (nodes: SimNode[], random: () => number): void => { inner.initialize?.(nodes, random) }
  return force
}

export function computeLayout(request: LayoutRequest): LayoutResult {
  const count = request.nodes.length
  if (count === 0) return new Map()
  const aspect = quantizeAspect(request.aspect)
  const spread = Math.sqrt(count) * 7
  const nodes: SimNode[] = [...request.nodes]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((node) => {
      const seed = hash(node.id)
      // 起点放在一个和画布同样比例的椭圆里，按哈希取角度和半径。
      const angle = ((seed & 0xffff) / 0x10000) * Math.PI * 2
      const radius = Math.sqrt((seed >>> 16) / 0x10000) * spread
      return { id: node.id, r: radiusOf(node), x: Math.cos(angle) * radius * Math.sqrt(aspect), y: Math.sin(angle) * radius / Math.sqrt(aspect) }
    })
  const known = new Set(nodes.map((node) => node.id))
  // 连通块的大小：只有一两条记忆、一份资料的小块，没有连线拉住，会被斥力推到簇的边上排成一列。
  // 给它们三倍的向心力，贴着大簇的边，而不是在远处另起一排。
  const parent = new Map(nodes.map((node) => [node.id, node.id]))
  const root = (id: string): string => {
    let at = id
    while (parent.get(at) !== at) at = parent.get(at)!
    parent.set(id, at)
    return at
  }
  for (const edge of request.edges) if (known.has(edge.from) && known.has(edge.to)) parent.set(root(edge.from), root(edge.to))
  const sizes = new Map<string, number>()
  for (const node of nodes) sizes.set(root(node.id), (sizes.get(root(node.id)) ?? 0) + 1)
  const pullOf = (node: SimNode): number => ((sizes.get(root(node.id)) ?? 1) < 12 ? 3 : 1)
  const links: SimulationLinkDatum<SimNode>[] = request.edges
    .filter((edge) => known.has(edge.from) && known.has(edge.to))
    .map((edge) => ({ source: edge.from, target: edge.to }))
    .sort((a, b) => `${String(a.source)}|${String(a.target)}` < `${String(b.source)}|${String(b.target)}` ? -1 : 1)

  // 向心力：横竖分开设，弹簧越硬那个方向越窄。斥力和碰撞会把形状往圆里推，所以比例取宽高比的平方，排出来的宽高比才接近画布。
  const pull = 0.05
  const simulation = forceSimulation<SimNode>(nodes)
    .stop()
    .alphaDecay(1 - Math.pow(0.001, 1 / TICKS))
    .velocityDecay(0.42)
    .force("link", forceLink<SimNode, SimulationLinkDatum<SimNode>>(links).id((node) => node.id)
      .distance((link) => 6 + (link.source as SimNode).r + (link.target as SimNode).r)
      .iterations(2))
    // 核心资料（最大的那一档）互相推得更开、周围多留一圈：几个枢纽分散在簇里，而不是挤成一个疙瘩。
    .force("charge", everyOtherTick(forceManyBody<SimNode>().strength((node) => (node.r >= 6 ? -34 : -6 - node.r * 1.6)).distanceMax(110).theta(1.1)))
    .force("collide", forceCollide<SimNode>((node) => node.r + (node.r >= 6 ? 7 : 1.6)).strength(0.9))
    .force("x", forceX<SimNode>(0).strength((node) => (pull / (aspect * aspect)) * pullOf(node)))
    .force("y", forceY<SimNode>(0).strength((node) => pull * aspect * aspect * pullOf(node)))
  simulation.tick(TICKS)

  // 以簇的重心为原点：有一两个飘远的散点时，重心比外框的中点更稳。
  let [cx, cy] = [0, 0]
  for (const node of nodes) { cx += node.x ?? 0; cy += node.y ?? 0 }
  cx /= count
  cy /= count
  if (request.mode === "ribbon") {
    return new Map(nodes.map((node) => {
      const x = ((node.x ?? 0) - cx) * 1.35
      const y = ((node.y ?? 0) - cy) * 0.48 - 42 * Math.sin(x / 105) - x * 0.26
      return [node.id, { x, y }]
    }))
  }
  if (request.mode === "galaxy") {
    return new Map(nodes.map((node) => {
      const dx = (node.x ?? 0) - cx
      const dy = (node.y ?? 0) - cy
      const angle = Math.atan2(dy, dx)
      const arm = Math.round(angle / (Math.PI * 2 / 3)) * (Math.PI * 2 / 3)
      const radius = Math.hypot(dx, dy)
      const twist = arm + radius / 35 + (angle - arm) * 0.45
      return [node.id, { x: Math.cos(twist) * radius * 1.16, y: Math.sin(twist) * radius * 0.83 }]
    }))
  }
  // Preserve the clusters, then assign each node a unique cell on the ASCII grid.
  const step = 9
  const cells = new Set<string>()
  const result = new Map<string, { x: number; y: number }>()
  for (const node of nodes) {
    const x = Math.round(((node.x ?? 0) - cx) / step)
    const y = Math.round(((node.y ?? 0) - cy) / step)
    for (let ring = 0; !result.has(node.id); ring += 1) {
      for (let dy = -ring; dy <= ring && !result.has(node.id); dy += 1) {
        for (let dx = -ring; dx <= ring; dx += 1) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue
          const key = `${x + dx}:${y + dy}`
          if (cells.has(key)) continue
          cells.add(key)
          result.set(node.id, { x: (x + dx) * step, y: (y + dy) * step })
          break
        }
      }
    }
  }
  return result
}
