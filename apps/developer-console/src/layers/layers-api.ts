/**
 * Reads the layer views make beyond `api.ts`, over the console's own transport (session cookie; the demo fetch in demo
 * mode). Shapes are the spec's (`schema/developer/dreaming.tsp`, `memories.tsp`), trimmed to what the views read.
 *
 * Dreaming reads (`/v2/spaces/{id}/memory/settings`, `/memory/dreams`, `/memory/proposals`, `POST /v2/memory/dreams/{id}/undo`)
 * are open to a console session where the deployment runs dreaming, and
 * the handshake then lists `memory_dreaming` (`DREAMING_FEATURE`). The views ask for them only where it does.
 */
import { ApiError, type Api } from "../api.ts"
import type { Memory } from "../space-data.ts"

/** The deployment runs dreaming and a console session may read its settings, runs and proposals, and undo a run. */
export const DREAMING_FEATURE = "memory_dreaming"

export type DreamSettings = {
  readonly space_id: string
  readonly memory_dreaming: "off" | "propose" | "auto"
  readonly dormancy: "report" | "apply"
  readonly d4: "off" | "shadow" | "propose"
}

export type DreamRun = {
  readonly id: string
  readonly status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "undone"
  readonly trigger: "schedule" | "manual"
  readonly created_at: string
  readonly finished_at?: string
  readonly undo_expires_at?: string
  readonly undoable: boolean
  readonly counts: { readonly checked: number; readonly dormant_marked: number; readonly dormancy_candidates?: number; readonly dormant_unused?: number }
  /** `MEMORY.md` before and after the run: memories listed and their tokens. */
  readonly view?: { readonly live_before: number; readonly tokens_before: number; readonly live_after: number; readonly tokens_after: number }
}

export type DreamProposal = {
  readonly id: string
  readonly dream_id: string
  readonly kind: "merge" | "supersede" | "conflict" | "promote"
  readonly member_ids: readonly string[]
  readonly plan?: { readonly keep: string; readonly close: readonly string[] }
  readonly evidence?: readonly { readonly memory_id: string; readonly quote: string }[]
  readonly status: "open" | "approved" | "rejected" | "stale" | "withdrawn"
  readonly reviewed_at?: string
  readonly created_at: string
}

export type DreamingState = { readonly settings: DreamSettings; readonly runs: readonly DreamRun[]; readonly proposals: readonly DreamProposal[] }

async function call<T>(api: Pick<Api, "baseUrl" | "fetch">, path: string, method = "GET"): Promise<T> {
  let response: Response
  try {
    response = await api.fetch(`${api.baseUrl}${path}`, { method, credentials: "include" })
  } catch {
    throw new ApiError(0, "network_error", "could not reach the API")
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: { code?: string; message?: string } }
    throw new ApiError(response.status, body.error?.code ?? "unexpected_response", body.error?.message ?? `unexpected response (${String(response.status)})`)
  }
  return await response.json() as T
}

export function layersApi(api: Pick<Api, "baseUrl" | "fetch">) {
  const space = (id: string) => `/v2/spaces/${encodeURIComponent(id)}`
  return {
    /** `GET /v2/memories?status=forgotten`: needs write and `memory:confirm`, which a team owner's session has. */
    forgotten: (spaceId: string) => call<{ readonly data: readonly Memory[] }>(api, `/v2/memories?space_id=${encodeURIComponent(spaceId)}&status=forgotten&limit=100`),
    dreaming: async (spaceId: string): Promise<DreamingState> => {
      const [settings, runs, proposals] = await Promise.all([
        call<DreamSettings>(api, `${space(spaceId)}/memory/settings`),
        call<{ readonly data: readonly DreamRun[] }>(api, `${space(spaceId)}/memory/dreams?limit=5`),
        call<{ readonly data: readonly DreamProposal[] }>(api, `${space(spaceId)}/memory/proposals?limit=20`),
      ])
      return { settings, runs: runs.data, proposals: proposals.data }
    },
    undoDream: (dreamId: string) => call<DreamRun>(api, `/v2/memory/dreams/${encodeURIComponent(dreamId)}/undo`, "POST"),
  }
}

export type LayersApi = ReturnType<typeof layersApi>
