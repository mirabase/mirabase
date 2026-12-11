/**
 * Where the Connected agents diagram puts its boxes (`agents-graph.tsx`). Pure geometry, in CSS pixels of the drawing's
 * own width, so text stays at its real size and nothing is scaled.
 *
 * The account sits in the middle; active agents stand in one column on each side of it (one column, to its right, when
 * the drawing is narrow). In two columns each edge is a straight line from its own port on the account's side to the
 * middle of the agent's facing side; ports keep the agents' top-to-bottom order, so edges never cross each other, and
 * every edge stays in the empty band between the account and its column, so no edge passes over a box. In one column a
 * tall stack would squeeze those lines into a fan, so they hang off a vertical bus instead: one neutral line from the
 * account down the band, and one short horizontal edge from the bus to each agent. Revoked agents sit apart below a rule,
 * in rows, without edges.
 */

export type Box = { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
export type PlacedAgent = Box & { readonly id: string; readonly side: "left" | "right" | "revoked" }
export type Edge = { readonly id: string; readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number }
export type AgentsLayout = {
  readonly width: number
  readonly height: number
  readonly center: Box
  readonly agents: readonly PlacedAgent[]
  readonly edges: readonly Edge[]
  /** One column only: the shared line the edges hang off (`x`, from `y1` to `y2`), fed from the account at `y`. */
  readonly bus?: { readonly x: number; readonly y1: number; readonly y2: number; readonly from: number; readonly y: number }
  /** The rule above the revoked agents and the baseline of its label; absent when none is revoked. */
  readonly revokedRule?: { readonly y: number; readonly labelY: number }
}

export const NODE_H = 48
const ROW_GAP = 12
const PITCH = NODE_H + ROW_GAP
const CENTER_H = 64
const CENTER_W_WIDE = 168
const CENTER_W_NARROW = 104
const MIN_NODE_W = 180
const MAX_NODE_W = 240
const EDGE_BAND = 64
const EDGE_BAND_NARROW = 40
const MAX_BAND = 120
/** Room above and below the drawing for the 2px focus outline. */
const PAD = 4
const REVOKED_GAP = 28
const REVOKED_LABEL = 24
const COLUMN_GAP = 12

/** Two columns need room for both, the account, and the two bands of edges. */
export function twoColumns(width: number): boolean {
  return width >= 2 * MIN_NODE_W + CENTER_W_WIDE + 2 * EDGE_BAND
}

export function layoutAgents(width: number, active: readonly string[], revoked: readonly string[]): AgentsLayout {
  const w = Math.max(280, Math.floor(width))
  const wide = twoColumns(w)
  const centerW = wide ? CENTER_W_WIDE : CENTER_W_NARROW
  const nodeW = wide
    ? Math.min(MAX_NODE_W, Math.floor((w - centerW - 2 * EDGE_BAND) / 2))
    : w - centerW - EDGE_BAND_NARROW
  // Right column first, so one agent sits to the right of the account.
  const rightCount = wide ? Math.ceil(active.length / 2) : active.length
  const columns: readonly { readonly side: "left" | "right"; readonly ids: readonly string[] }[] = [
    { side: "right", ids: active.slice(0, rightCount) },
    { side: "left", ids: active.slice(rightCount) },
  ]
  const rows = Math.max(rightCount, active.length - rightCount)
  const graphH = Math.max(CENTER_H, rows * PITCH - ROW_GAP)
  // A wide drawing keeps the edges short: the bands stop growing at MAX_BAND and the group is centred.
  const band = wide ? Math.min(MAX_BAND, Math.floor((w - centerW - 2 * nodeW) / 2)) : EDGE_BAND_NARROW
  // With nothing on the left (no agent or one), the account and its one column are centred together instead.
  const oneSided = wide && active.length - rightCount === 0
  const left = !wide ? 0 : oneSided
    ? Math.round((w - centerW - band - (active.length > 0 ? nodeW : -band)) / 2) - nodeW - band
    : Math.round((w - centerW - 2 * nodeW - 2 * band) / 2)
  const center: Box = { x: wide ? left + nodeW + band : 0, y: PAD + Math.round((graphH - CENTER_H) / 2), w: centerW, h: CENTER_H }

  const agents: PlacedAgent[] = []
  const edges: Edge[] = []
  for (const { side, ids } of columns) {
    const top = PAD + Math.round((graphH - (ids.length * PITCH - ROW_GAP)) / 2)
    const x = side === "right" ? center.x + centerW + band : left
    ids.forEach((id, row) => {
      const box: PlacedAgent = { id, side, x, y: top + row * PITCH, w: nodeW, h: NODE_H }
      agents.push(box)
      const port = center.y + Math.round((CENTER_H * (row + 1)) / (ids.length + 1))
      edges.push(!wide
        ? { id, x1: center.x + center.w + band / 2, y1: box.y + NODE_H / 2, x2: box.x, y2: box.y + NODE_H / 2 }
        : side === "right"
        ? { id, x1: center.x + center.w, y1: port, x2: box.x, y2: box.y + NODE_H / 2 }
        : { id, x1: center.x, y1: port, x2: box.x + box.w, y2: box.y + NODE_H / 2 })
    })
  }

  let height = PAD + graphH + PAD
  let revokedRule: AgentsLayout["revokedRule"]
  if (revoked.length > 0) {
    const ruleY = PAD + graphH + REVOKED_GAP
    revokedRule = { y: ruleY, labelY: ruleY + 16 }
    const cellW = Math.min(MAX_NODE_W, w)
    const perRow = Math.max(1, Math.floor((w + COLUMN_GAP) / (cellW + COLUMN_GAP)))
    const top = ruleY + REVOKED_LABEL
    revoked.forEach((id, index) => {
      agents.push({ id, side: "revoked", x: (index % perRow) * (cellW + COLUMN_GAP), y: top + Math.floor(index / perRow) * PITCH, w: cellW, h: NODE_H })
    })
    height = top + Math.ceil(revoked.length / perRow) * PITCH - ROW_GAP + PAD
  }
  const mids = edges.map((edge) => edge.y1)
  const centerMid = center.y + CENTER_H / 2
  const bus = !wide && edges.length > 0
    ? { x: center.x + center.w + band / 2, y1: Math.min(centerMid, ...mids), y2: Math.max(centerMid, ...mids), from: center.x + center.w, y: centerMid }
    : undefined
  return { width: w, height, center, agents, edges, ...(bus === undefined ? {} : { bus }), ...(revokedRule === undefined ? {} : { revokedRule }) }
}

const WIDE_CHAR = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/u
const cells = (char: string) => (WIDE_CHAR.test(char) ? 2 : 1)

/** The width of `text` in the monospace label font at `size` pixels. */
export function textWidth(text: string, size: number): number {
  return [...text].reduce((sum, char) => sum + cells(char), 0) * size * 0.6
}

/**
 * Cuts `text` to what fits in `room` pixels of the monospace label font at `size` pixels, ending in "…". A Latin glyph
 * of Geist Mono is 0.6em wide; CJK and other wide characters take two cells.
 */
export function fitText(text: string, room: number, size: number): string {
  const cell = size * 0.6
  const chars = [...text]
  const total = chars.reduce((sum, char) => sum + cells(char), 0)
  if (total * cell <= room) return text
  let used = 1
  let out = ""
  for (const char of chars) {
    if ((used + cells(char)) * cell > room) break
    used += cells(char)
    out += char
  }
  return `${out.trimEnd()}…`
}
