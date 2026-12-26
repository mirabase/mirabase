/**
 * The knowledge layer's entities: what the Space's facts name, most-named first; choosing one lists
 * its facts with quote and source. Reads `GET /v2/spaces/{id}/knowledge/entities` and `GET /v2/knowledge/entities/{id}`,
 * both session-readable with the knowledge layer on. A deployment without the routes (404) or with no entity shows
 * nothing: today only conversation batches register entities.
 */
import { useEffect, useMemo, useState } from "react"

import { ApiError } from "../api.ts"
import { keptRead, keptWrite } from "../kept.ts"
import type { EntityDetail, EntityPage, KnowledgeApi } from "../knowledge-api.ts"
import { ErrorNote, formatDate, useErrorText } from "../ui.tsx"
import { useLayerText } from "./strings.ts"
import "./layers.css"

const SHOWN = 20

/** What the entity list read gave: still reading, the page (a 404 deployment reads as no entity), or an error. */
export type EntitiesRead = { readonly state: "loading" } | { readonly state: "ready"; readonly page: EntityPage } | { readonly state: "failed"; readonly error: string }

/**
 * Reads the entity list for the page, so the page can draw it together with the rest:
 * the section used to say "Loading" and then, for a Space with no entity, remove itself and pull everything below up.
 * `enabled` false (no knowledge map) reads nothing and counts as an empty list.
 */
export function useEntities(client: KnowledgeApi, spaceId: string | undefined, enabled: boolean): EntitiesRead {
  const errorText = useErrorText()
  const [read, setRead] = useState<{ readonly for: string | undefined; readonly value: EntitiesRead }>({ for: undefined, value: { state: "loading" } })
  // The list of an earlier visit is drawn while it is read again.
  const last = useMemo(() => (spaceId === undefined ? undefined : keptRead<EntityPage>(`entities:${spaceId}`)), [spaceId])
  useEffect(() => {
    if (!enabled || spaceId === undefined) return
    let stopped = false
    client.entities(spaceId, SHOWN).then((page) => { keptWrite(`entities:${spaceId}`, page, { reload: true }); if (!stopped) setRead({ for: spaceId, value: { state: "ready", page } }) }, (caught: unknown) => {
      if (stopped) return
      if (caught instanceof ApiError && caught.status === 404) setRead({ for: spaceId, value: { state: "ready", page: { space_id: spaceId, data: [] } } })
      else setRead({ for: spaceId, value: { state: "failed", error: errorText(caught) } })
    })
    return () => { stopped = true }
  }, [client, spaceId, enabled, errorText])
  if (!enabled || spaceId === undefined) return { state: "ready", page: { space_id: spaceId ?? "", data: [] } }
  if (read.for === spaceId && (read.value.state === "ready" || last === undefined)) return read.value
  return last === undefined ? { state: "loading" } : { state: "ready", page: last }
}

/** The section, drawn once the list is read: nothing at all for a Space with no entity. */
export function KnowledgeEntities({ client, spaceId, read }: { readonly client: KnowledgeApi; readonly spaceId: string; readonly read: EntitiesRead }) {
  const { l, language } = useLayerText()
  const errorText = useErrorText()
  const page = read.state === "ready" ? read.page : undefined
  const [detailError, setDetailError] = useState("")
  const error = read.state === "failed" ? read.error : detailError
  const [open, setOpen] = useState<string | undefined>(undefined)
  const [detail, setDetail] = useState<EntityDetail | undefined>(undefined)
  useEffect(() => {
    let stopped = false
    setDetail(undefined)
    setDetailError("")
    if (open === undefined) return undefined
    client.entity(open, spaceId).then((found) => { if (!stopped) setDetail(found) }, (caught: unknown) => { if (!stopped) setDetailError(errorText(caught)) })
    return () => { stopped = true }
  }, [client, spaceId, open, errorText])
  if (read.state === "loading") return null
  if (page !== undefined && page.data.length === 0 && error === "") return null
  return (
    <section className="kn-section ke" aria-labelledby="ke-title">
      <h2 id="ke-title" className="section-title">{l("ke.title")}{page !== undefined && <span className="kn-count">{page.data.length}</span>}</h2>
      <ErrorNote>{error}</ErrorNote>
      {page !== undefined && (
        <ul className="ke-list">
          {page.data.map((entity) => (
            <li key={entity.id}>
              <button type="button" className="ke-entity" aria-expanded={open === entity.id} onClick={() => { setOpen((current) => (current === entity.id ? undefined : entity.id)) }}>
                <span className="ke-name">{entity.name}</span>
                <span className="small muted num">{l("ke.facts", { n: entity.fact_count })}</span>
                {entity.last_seen_at !== undefined && <span className="small muted">{l("ke.lastSeen", { at: formatDate(entity.last_seen_at, language) })}</span>}
              </button>
              {open === entity.id && detail?.id === entity.id && (
                <ul className="ke-facts">
                  {detail.facts.map((fact) => (
                    <li key={fact.memory_id}>
                      <p>{fact.text}</p>
                      {fact.quote !== undefined && <blockquote className="small">{fact.quote}</blockquote>}
                      <p className="small muted">{l("ke.source")} <span className="kr-path">{fact.source.path ?? fact.source.entry_id}</span></p>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}
      {page?.next_cursor !== undefined && <p className="small muted">{l("ke.more", { shown: page.data.length })}</p>}
    </section>
  )
}
