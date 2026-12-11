/**
 * The Connected agents diagram: the account in the middle, one box per connected agent (`AgentLink`), one edge per active
 * agent. A solid edge can write, a dashed one only reads (read-only connection, no write permission, or MCP writes
 * off for the account); in a narrow drawing the edges hang off one shared line. Revoked connections sit apart below a
 * rule, greyed, without an edge. Geometry is in
 * `agents-graph-layout.ts`; this file only draws it and handles focus and selection. Plain SVG, sized in real pixels.
 */
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react"

import type { McpConnection } from "./api.ts"
import { fitText, layoutAgents, NODE_H, textWidth, type PlacedAgent } from "./agents-graph-layout.ts"
import { useI18n } from "./i18n.ts"

const NAME_SIZE = 12
const META_SIZE = 10.5
const INSET = 10
/** Below this box width the "Unverified" badge shrinks to "!" (the full word stays in the label and the details). */
const FULL_BADGE_MIN_W = 200

/**
 * One agent in the diagram, whatever connects it: an MCP sign-in connection (`linkOfConnection`) or an agent that uses
 * API keys (`pages/AgentKeys.tsx`). The diagram reads nothing else.
 */
export type AgentLink = {
  readonly id: string
  readonly name: string
  /** The client the agent runs in, when it differs from the name: shown in the box's tooltip and label. */
  readonly client?: string
  /** `false` draws the "Unverified" badge; leave it out where verification does not apply. */
  readonly verified?: boolean
  readonly spaces: "all" | readonly string[]
  /** Can it write right now? A solid edge. */
  readonly writes: boolean
  /** Do its writes wait for review? */
  readonly review?: boolean
  readonly status: "active" | "revoked"
  readonly last_used?: string
}

/** Can this connection write right now? */
export function connectionWrites(connection: McpConnection, writesEnabled: boolean): boolean {
  return writesEnabled && connection.status === "active" && !connection.read_only
    && connection.scopes.some((scope) => scope === "mcp:write" || scope === "mcp:memory")
}

/** An MCP sign-in connection as the diagram draws it. */
export function linkOfConnection(connection: McpConnection, writesEnabled: boolean): AgentLink {
  return {
    id: connection.id, name: connection.client.name, verified: connection.client.verified, spaces: connection.spaces,
    writes: connectionWrites(connection, writesEnabled), status: connection.status,
    ...(connection.last_used_at === undefined ? {} : { last_used: connection.last_used_at }),
  }
}

export function AgentsGraph({ agents, account, centerNote, selected, onSelect }: {
  readonly agents: readonly AgentLink[]
  /** The account's name or email, under the "Account" label. */
  readonly account: string
  /** A line under the account when nothing can write (MCP writes off for the account); the box is drawn as off. */
  readonly centerNote?: string | undefined
  readonly selected: string | undefined
  readonly onSelect: (id: string | undefined) => void
}) {
  const { t } = useI18n()
  const host = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(880)
  // Measured before the first paint, so the drawing never jumps from a guessed width.
  useLayoutEffect(() => {
    const element = host.current
    if (element === null) return
    const measure = () => { if (element.clientWidth > 0) setWidth(element.clientWidth) }
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => { observer.disconnect() }
  }, [])

  const active = agents.filter((agent) => agent.status === "active")
  const revoked = agents.filter((agent) => agent.status !== "active")
  const layout = layoutAgents(width, active.map((agent) => agent.id), revoked.map((agent) => agent.id))
  const byId = new Map(agents.map((agent) => [agent.id, agent]))
  const ordered = layout.agents.filter((agent) => byId.has(agent.id))

  const spacesOf = (link: AgentLink) => link.spaces === "all"
    ? t("connections.allSpacesLong")
    : link.spaces.length === 1 ? t("connections.spaceCountOne") : t("connections.spaceCount", { count: link.spaces.length })
  const accessOf = (link: AgentLink) => link.status !== "active"
    ? t("connections.revoked")
    : !link.writes ? t("connections.readOnlyShort") : link.review === true ? t("agentKeys.reviewShort") : t("connections.readWrite")

  const onKey = (event: KeyboardEvent<SVGGElement>, index: number, id: string) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault()
      onSelect(selected === id ? undefined : id)
      return
    }
    if (event.key === "Escape") {
      onSelect(undefined)
      return
    }
    const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0
    if (step === 0) return
    event.preventDefault()
    const nodes = host.current?.querySelectorAll<SVGGElement>(".ag-node")
    nodes?.[(index + step + ordered.length) % ordered.length]?.focus()
  }

  const node = (agent: PlacedAgent, index: number) => {
    const link = byId.get(agent.id)
    if (link === undefined) return null
    const unverified = link.verified === false
    const badge = agent.w >= FULL_BADGE_MIN_W ? t("connections.unverified").toUpperCase() : "!"
    const badgeW = Math.ceil(textWidth(badge, META_SIZE)) + 10
    const nameRoom = agent.w - 2 * INSET - (unverified ? badgeW + 6 : 0)
    const meta = `${accessOf(link)} · ${spacesOf(link)}`
    const classes = ["ag-node", agent.side === "revoked" ? "is-revoked" : "", selected === agent.id ? "is-selected" : ""].filter(Boolean).join(" ")
    const label = t("connections.nodeLabel", { name: link.name, access: accessOf(link), spaces: spacesOf(link) })
      + (unverified ? ` · ${t("connections.unverified")}` : "")
    return (
      <g
        key={agent.id} className={classes} role="button" tabIndex={0} aria-pressed={selected === agent.id} aria-label={label}
        onClick={() => { onSelect(selected === agent.id ? undefined : agent.id) }}
        onKeyDown={(event) => { onKey(event, index, agent.id) }}
      >
        <title>{link.client === undefined || link.client === link.name ? link.name : `${link.name} · ${link.client}`}</title>
        <rect className="ag-box" x={agent.x + 0.5} y={agent.y + 0.5} width={agent.w - 1} height={NODE_H - 1} />
        <text className="ag-name" x={agent.x + INSET} y={agent.y + 20}>{fitText(link.name, nameRoom, NAME_SIZE)}</text>
        {unverified && (
          <g className="ag-badge" aria-hidden="true">
            <rect x={agent.x + agent.w - INSET - badgeW + 0.5} y={agent.y + 8.5} width={badgeW - 1} height={15} />
            <text x={agent.x + agent.w - INSET - badgeW / 2} y={agent.y + 19.5} textAnchor="middle">{badge}</text>
          </g>
        )}
        <text className="ag-meta" x={agent.x + INSET} y={agent.y + 37}>{fitText(meta.toUpperCase(), agent.w - 2 * INSET, META_SIZE)}</text>
      </g>
    )
  }

  const { center } = layout
  return (
    <div className="agents-graph" ref={host}>
      <svg
        className="ag-svg" width={layout.width} height={layout.height} viewBox={`0 0 ${String(layout.width)} ${String(layout.height)}`}
        role="group" aria-label={t("connections.graph")}
      >
        {layout.bus !== undefined && (
          <g className="ag-bus" aria-hidden="true">
            <line x1={layout.bus.from} y1={layout.bus.y} x2={layout.bus.x} y2={layout.bus.y} />
            <line x1={layout.bus.x} y1={layout.bus.y1} x2={layout.bus.x} y2={layout.bus.y2} />
          </g>
        )}
        {layout.edges.map((edge) => {
          const writes = byId.get(edge.id)?.writes === true
          return (
            <g key={edge.id} className={`ag-edge${writes ? "" : " is-read"}${selected === edge.id ? " is-selected" : ""}`} aria-hidden="true">
              <line x1={edge.x1} y1={edge.y1} x2={edge.x2} y2={edge.y2} />
              <rect x={edge.x2 - (edge.x2 > edge.x1 ? 4 : 0)} y={edge.y2 - 2} width={4} height={4} />
            </g>
          )
        })}
        <g className={`ag-center${centerNote === undefined ? "" : " is-off"}`}>
          <rect className="ag-box" x={center.x + 0.5} y={center.y + 0.5} width={center.w - 1} height={center.h - 1} />
          <text className="ag-meta" x={center.x + INSET} y={center.y + 19}>{`/ ${t("connections.account").toUpperCase()}`}</text>
          <text className="ag-name" x={center.x + INSET} y={center.y + 37}>{fitText(account, center.w - 2 * INSET, NAME_SIZE)}</text>
          {centerNote !== undefined && (
            <text className="ag-meta ag-off" x={center.x + INSET} y={center.y + 53}>{fitText(centerNote.toUpperCase(), center.w - 2 * INSET, META_SIZE)}</text>
          )}
        </g>
        {layout.revokedRule !== undefined && (
          <g className="ag-rule" aria-hidden="true">
            <line x1={0} y1={layout.revokedRule.y + 0.5} x2={layout.width} y2={layout.revokedRule.y + 0.5} />
            <text className="ag-meta" x={0} y={layout.revokedRule.labelY}>{`/ ${t("connections.revoked").toUpperCase()}`}</text>
          </g>
        )}
        {ordered.map(node)}
      </svg>
      {active.length + revoked.length > 0 && (
        <ul className="ag-legend" aria-hidden="true">
          <li><i className="ag-swatch" />{t("connections.readWrite")}</li>
          <li><i className="ag-swatch is-read" />{t("connections.readOnlyShort")}</li>
        </ul>
      )}
    </div>
  )
}
