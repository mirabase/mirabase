/**
 * The rows of the Agents page for a component: the edition's read, or the shared one. Not in `sources.ts`: this file
 * reads the edition, which a pure test cannot load. Activity uses it too, to name the agent of a request.
 */
import { useCallback, useEffect, useRef, useState } from "react"

import { edition } from "#edition"
import type { Api, Session } from "../../api.ts"
import { keptRead, keptWrite } from "../../kept.ts"
import { loadSpaces, spaceState } from "../../space-store.ts"
import type { AgentSourcesRead } from "./contract.ts"

export type AgentSourcesState =
  | { readonly state: "reading" }
  | { readonly state: "ready"; readonly read: AgentSourcesRead }
  | { readonly state: "failed"; readonly error: unknown }

const ROWS_KEY = "agent-rows"

async function readRows(api: Api, session: Session): Promise<AgentSourcesRead> {
  // The page around the list has read the Spaces already, or is about to.
  const spaces = async () => {
    const read = await loadSpaces(api)
    // The members of so many Spaces are read, the first ones: the Space in view is among them.
    const { currentId, more } = spaceState()
    return { spaces: read.toSorted((a, b) => Number(b.id === currentId) - Number(a.id === currentId)), cut: more === true }
  }
  if (edition.agentSources !== undefined) return edition.agentSources({ api, session, spaces })
  const { readAgentSources } = await import("./sources.ts")
  return readAgentSources({ api, session, spaces }, { signIn: true })
}

/**
 * The rows of an earlier visit of this tab are drawn at once and read again behind it.
 * `reload` reads again and keeps what is on screen until the answer is there; it resolves with the new rows
 * (`undefined` when the read failed or a later one replaced it). `enabled: false` reads nothing.
 */
export function useAgentSources(api: Api, session: Session, enabled = true): AgentSourcesState & { readonly reload: () => Promise<AgentSourcesRead | undefined> } {
  const [state, setState] = useState<AgentSourcesState>(() => {
    const read = keptRead<AgentSourcesRead>(ROWS_KEY)
    return read === undefined ? { state: "reading" } : { state: "ready", read }
  })
  const turn = useRef(0)
  const reload = useCallback(async () => {
    const mine = ++turn.current
    try {
      const read = await readRows(api, session)
      if (mine !== turn.current) return undefined
      keptWrite(ROWS_KEY, read)
      setState({ state: "ready", read })
      return read
    } catch (error) {
      if (mine === turn.current) setState((now) => (now.state === "ready" ? now : { state: "failed", error }))
      return undefined
    }
  }, [api, session])
  useEffect(() => {
    if (enabled) void reload()
    return () => { turn.current += 1 }
  }, [enabled, reload])
  return { ...state, reload }
}
