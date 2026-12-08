import { useEffect, useMemo, useState } from "react"

import type { Api } from "../../api.ts"
import type { Board } from "../../board.tsx"
import type { MessageKey, Translate } from "../../i18n.ts"
import { keptRead, keptWrite } from "../../kept.ts"
import { KNOWLEDGE_MAP_FEATURE, knowledgeApi, type KnowledgeMap } from "../../knowledge-api.ts"
import { attentionTotal, mapCount } from "../../knowledge-model.ts"
import type { factsOf } from "../../processing.ts"
import { tallyText, type Tally } from "../../tally.ts"
import type { ChainCell } from "./ChainStrip.tsx"

const WEEK_MS = 7 * 86_400_000

export type ContextRequests =
  | { readonly state: "restricted" | "loading" | "failed" }
  | { readonly state: "ready"; readonly total: Tally; readonly failed: Tally }

/**
 * Context requests made with API keys in the last 7 days, and how many ended in a server error (request logs).
 * `restricted`: this role cannot read request logs, so nothing is asked. `tick` re-reads (the Refresh button).
 */
export function useContextRequests(api: Api, manages: boolean, tick: number): ContextRequests {
  const [found, setFound] = useState<ContextRequests>({ state: manages ? "loading" : "restricted" })
  useEffect(() => {
    if (!manages) {
      setFound({ state: "restricted" })
      return
    }
    let stopped = false
    const since = new Date(Date.now() - WEEK_MS).toISOString()
    const filters = { route: "POST /v2/retrieval/context", auth: "api_key" as const, since }
    Promise.all([api.requestLogs(filters), api.requestLogs({ ...filters, status_class: "5xx" })]).then(([all, failed]) => {
      if (stopped) return
      setFound({
        state: "ready",
        total: { n: all.data.length, exact: all.next_cursor === undefined },
        failed: { n: failed.data.length, exact: failed.next_cursor === undefined },
      })
    }, () => { if (!stopped) setFound({ state: "failed" }) })
    return () => { stopped = true }
  }, [api, manages, tick])
  return found
}

/**
 * The knowledge map of the Space, where the deployment has it and this session may read it. `pending` while it is
 * being read for the first time: the Knowledge cell then waits for its own number instead of showing the searchable
 * count and swapping it for the fact count a moment later. A Space opened before in
 * this tab draws its last map at once.
 */
export type KnowledgeMapState = { readonly map: KnowledgeMap | undefined; readonly pending: boolean }

export function useKnowledgeMap(api: Api, spaceId: string | undefined, features: ReadonlySet<string> | undefined): KnowledgeMapState {
  const client = useMemo(() => knowledgeApi(api), [api])
  const on = features?.has(KNOWLEDGE_MAP_FEATURE) === true
  const keptMap = (id: string | undefined) => (id === undefined ? undefined : keptRead<KnowledgeMap>(`map:${id}`))
  const [state, setState] = useState<{ readonly for: string | undefined; readonly map: KnowledgeMap | undefined; readonly done: boolean }>(
    () => ({ for: spaceId, map: keptMap(spaceId), done: keptMap(spaceId) !== undefined }),
  )
  if (state.for !== spaceId) setState({ for: spaceId, map: keptMap(spaceId), done: keptMap(spaceId) !== undefined })
  useEffect(() => {
    if (!on || spaceId === undefined) return
    let stopped = false
    client.map(spaceId).then((found) => {
      keptWrite(`map:${spaceId}`, found)
      if (!stopped) setState({ for: spaceId, map: found, done: true })
    }, () => {
      if (!stopped) setState((now) => ({ ...now, for: spaceId, done: true }))
    })
    return () => { stopped = true }
  }, [client, spaceId, on])
  // The feature list is read at boot (`prefetchFeatures`), so it is known here; unknown counts as off, as before.
  const pending = on && spaceId !== undefined && !state.done
  return { map: on && state.for === spaceId ? state.map : undefined, pending }
}

/**
 * The four cells of the chain: files, knowledge, memory, context. Each is one number and, where it applies, one count of
 * what needs attention; a number not known yet is pending, one this role cannot read is left out.
 */
export function chainCells({ t, loading, facts, map, mapPending, board, requests }: {
  readonly t: Translate
  readonly loading: boolean
  readonly facts: ReturnType<typeof factsOf>
  readonly map: KnowledgeMap | undefined
  /** The map is being read for the first time: the Knowledge cell waits for it. */
  readonly mapPending: boolean
  readonly board: Pick<Board, "memoryTally" | "candidateTally">
  readonly requests: ContextRequests
}): readonly ChainCell[] {
  const attentionOf = (n: string, key: MessageKey, href: string, alert: boolean) => ({ text: t(key, { n }), href, alert })
  return [
    {
      layer: "files", href: "/files", unit: "chain.unit.files", value: loading ? undefined : tallyText(facts.total), pending: loading,
      attention: loading ? undefined : attentionOf(tallyText(facts.failed), "chain.att.failed", "/files?state=failed", facts.failed.n > 0),
    },
    map === undefined
      ? mapPending
        ? { layer: "knowledge", href: "/knowledge", unit: "chain.unit.facts", value: undefined, pending: true }
        : { layer: "knowledge", href: "/knowledge", unit: "chain.unit.searchable", value: loading ? undefined : tallyText(facts.searchable), pending: loading }
      : {
        layer: "knowledge", href: "/knowledge", unit: "chain.unit.facts", value: mapCount(map, "facts.count", map.facts.count),
        attention: attentionOf(attentionTotal(map).toLocaleString("en-US"), "chain.att.attention", "/knowledge#kn-attention", false),
      },
    {
      layer: "memory", href: "/memory", unit: "chain.unit.memories", value: loading ? undefined : tallyText(board.memoryTally), pending: loading,
      attention: loading ? undefined : attentionOf(tallyText(board.candidateTally), "chain.att.review", "/memory", false),
    },
    {
      layer: "context", href: "/context", unit: "chain.unit.requests", value: requests.state === "ready" ? tallyText(requests.total) : undefined, pending: requests.state === "loading",
      ...(requests.state === "ready" ? { attention: attentionOf(tallyText(requests.failed), "chain.att.failed", "/logs", requests.failed.n > 0) } : {}),
    },
  ]
}
