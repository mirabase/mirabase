/**
 * What the lanes of the Agents page read: the top folders of the Space in view, who changed what in it lately and the
 * newest requests; then the change feed. The folders are chosen once per visit, so that no lane moves while one looks:
 * a page opened again draws the lanes it had, and folders that came since are there on the next visit.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { useAgentRequests } from "../../agent-activity.ts"
import type { Api, SpaceActivity } from "../../api.ts"
import { keptRead, keptWrite } from "../../kept.ts"
import { inList, isFileChange, useLive } from "../../live.ts"
import type { RequestLog } from "../../observe/types.ts"
import type { AgentSource } from "./contract.ts"
import { changesOf, follow, foldersOf, topFolder, type Changes, type Folders } from "./lanes.ts"

/** The list waits this long for its lanes, then it is drawn without them. */
const WAIT_MS = 3000
const NO_LOGS: readonly RequestLog[] = []
const NO_CHANGES: Changes = new Map()

export type Lanes = { readonly spaceId: string; readonly folders: Folders; readonly changes: Changes; readonly logs: readonly RequestLog[] }

const rootsOf = (rows: readonly AgentSource[], spaceId: string): readonly string[] => rows.flatMap((row) =>
  row.access.spaces === "all" ? [] : row.access.spaces.flatMap((space) => (space.id !== spaceId ? [] : [space.writeRoot, space.readRoot].flatMap((root) => {
    const folder = root === undefined ? undefined : topFolder(`${root}/x`)
    return folder === undefined ? [] : [folder]
  }))))

/** `undefined` while they are read; `null` where there are none: no Space, an empty one, or a tree that cannot be read. */
export function useLanes(api: Api, spaceId: string | undefined, rows: readonly AgentSource[] | undefined, options: { readonly enabled: boolean; readonly logs: boolean; readonly cli: boolean }): Lanes | null | undefined {
  const { enabled } = options
  const [read, setRead] = useState<{ readonly spaceId: string; readonly folders: Folders | null; readonly changes: Changes } | undefined>(undefined)
  const last = useMemo(() => (spaceId === undefined ? undefined : keptRead<Lanes>(`lanes:${spaceId}`)), [spaceId])
  const chosen = useRef<Folders | undefined>(undefined)
  const latest = useRef(rows)
  latest.current = rows
  const ready = rows !== undefined
  const requests = useAgentRequests(api, { enabled: enabled && options.logs, since: undefined, cli: options.cli, tick: 0 })
  const [waited, setWaited] = useState(false)
  useEffect(() => {
    if (!enabled) return undefined
    const timer = setTimeout(() => { setWaited(true) }, WAIT_MS)
    return () => { clearTimeout(timer) }
  }, [enabled])

  // The Space is read beside the rows, not after them.
  const asked = useRef<Promise<readonly [Awaited<ReturnType<Api["folder"]>>, SpaceActivity | undefined]> | undefined>(undefined)
  useEffect(() => {
    asked.current = undefined
    if (!enabled || spaceId === undefined) return
    // A console session may not read who changed what: the lanes then show the access alone.
    asked.current = Promise.all([api.folder(spaceId, "/"), api.spaceActivity(spaceId).catch(() => undefined)])
    asked.current.catch(() => undefined)
  }, [api, spaceId, enabled])

  useEffect(() => {
    if (!enabled || spaceId === undefined || !ready || asked.current === undefined) return undefined
    let live = true
    const none = () => { if (live) setRead((now) => (now?.spaceId === spaceId ? now : { spaceId, folders: null, changes: NO_CHANGES })) }
    const timer = setTimeout(() => { none(); live = false }, WAIT_MS)
    asked.current.then(([tree, found]) => {
      if (!live) return
      const now = latest.current ?? []
      const changes = changesOf(found, now)
      const used = [...changes.values()].toSorted((a, b) => b.at.localeCompare(a.at)).flatMap((change) => topFolder(change.path) ?? [])
      const folders = tree.data.length === 0 ? null : foldersOf(tree.data, tree.next_cursor !== undefined, [...used, ...rootsOf(now, spaceId)])
      chosen.current = folders ?? undefined
      setRead({ spaceId, folders: folders === null ? null : last?.folders ?? folders, changes })
    }, none).finally(() => { clearTimeout(timer) })
    return () => { live = false; clearTimeout(timer) }
  }, [api, spaceId, enabled, ready, last])

  const refresh = useCallback(() => {
    if (spaceId === undefined) return
    api.spaceActivity(spaceId).then((found) => {
      setRead((now) => (now?.spaceId === spaceId ? { ...now, changes: changesOf(found, latest.current ?? []) } : now))
    }, () => undefined)
  }, [api, spaceId])
  useLive(enabled ? spaceId : undefined, ({ changes, reset }) => {
    if (reset) { refresh(); return }
    setRead((now) => {
      if (now === undefined || now.spaceId !== spaceId) return now
      const next = follow(now.changes, changes, latest.current ?? [])
      return next === now.changes ? now : { ...now, changes: next }
    })
  }, { wants: isFileChange, hold: inList })

  const logs = requests.state === "ready" ? requests.rows : NO_LOGS
  // The last actions come with the lanes, not after them.
  const reading = options.logs && !waited && requests.state !== "ready" && requests.state !== "failed"
  const lanes = useMemo(() => {
    if (!enabled || spaceId === undefined) return null
    if (read?.spaceId !== spaceId || reading) return last
    return read.folders === null ? null : { spaceId, folders: read.folders, changes: read.changes, logs }
  }, [enabled, spaceId, read, reading, logs, last])
  useEffect(() => {
    if (lanes !== undefined && lanes !== null && lanes !== last && chosen.current !== undefined) keptWrite(`lanes:${lanes.spaceId}`, { ...lanes, folders: chosen.current })
  }, [lanes, last])
  return lanes
}
