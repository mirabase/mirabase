/**
 * Space 的处理进度：各状态的份数，估得出时加上预计时间。
 *
 * 有在路上的资料时轮询：开始三秒一次，没进展就放慢，最慢半分钟一次；页面藏到后台时停下，回来再接着问；全部做完
 * 就停。来源和汇总规则在 `processing.ts`。
 */
import { useCallback, useEffect, useRef, useState } from "react"

import { ApiError, type Api, type EntryProcessing } from "./api.ts"
import {
  addSample, AWAIT_FIRST_MS, PROGRESS_PAGES, countsEqual, estimateEta, filesOnly, fromEntries, fromSpaceSummary, inFlight, nextDelay, POLL_START_MS, PROBE_LIMIT,
  total, type Counts, type ProcessingSummary, type Sample,
} from "./processing.ts"
import { keptRead, keptWrite } from "./kept.ts"
import type { Entry } from "./space-data.ts"

export type ProcessingState = {
  /** The files (and links and conversations) of the Space; memories written as such are not among them (`filesOnly`). */
  readonly summary: ProcessingSummary
  /** Everything the server counts, those memories included: changes whenever content of any kind arrives or is processed. */
  readonly everything: Counts
  readonly etaSeconds: number | undefined
  /** 第一次向服务端问过了（成功或失败）。之前的数来自看板读到的那一份，可能不全。 */
  readonly checked: boolean
  /** 正在问。手动刷新时按钮用它。 */
  readonly refreshing: boolean
  /** 有东西刚被放回处理队列（重新处理、恢复）：马上问一次，重新开始轮询。 */
  readonly kick: () => void
  /** 手动刷新：马上问一次；还在处理时接着按节奏轮询。 */
  readonly refresh: () => void
}

/** 汇总接口在这个部署上不存在或会话用不了：记住，不再每次都问。 */
function unsupported(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 404 || error.status === 405 || error.code === "api_key_required")
}

async function probeAll(api: Api, entries: readonly Entry[]): Promise<ReadonlyMap<string, EntryProcessing> | undefined> {
  const pending = entries.filter((entry) => entry.knowledge.state === "readable")
  if (pending.length === 0 || pending.length > PROBE_LIMIT) return undefined
  const found = new Map<string, EntryProcessing>()
  // 一次四个，不一口气发出去。
  for (let at = 0; at < pending.length; at += 4) {
    const results = await Promise.allSettled(pending.slice(at, at + 4).map((entry) => api.processing(entry.id)))
    for (const result of results) if (result.status === "fulfilled") found.set(result.value.entry_id, result.value)
  }
  return found
}

/** 轮询要用到的看板的那几样。 */
export type ProcessingSource = {
  readonly space: { readonly id: string } | undefined
  readonly snapshot: { readonly entries: readonly Entry[]; readonly more: { readonly entries?: string } }
  /**
   * 轮询读到的 Entry 交回看板：读到的那几页整段换掉，更早加载、这次没读到的部分不动。`reachedEnd`：这次读到了
   * 列表末尾，看板里多出来的就是已经删掉的。
   */
  readonly mergeEntries: (entries: readonly Entry[], reachedEnd: boolean) => void
}

/**
 * 一进来就问一次服务端（看板读到的只是前 300 个，不能拿它当总数）；之后有在路上的资料就接着问：开始三秒一次，
 * 没进展就放慢，最慢半分钟一次。页面藏到后台时停下，回来再接着问；全部做完就停。
 */
export function useProcessing(api: Api, source: ProcessingSource, options: { readonly awaitingFirst?: boolean; readonly awaitingFirstMs?: number } = {}): ProcessingState {
  const awaitingFirst = options.awaitingFirst === true
  const awaiting = useRef(awaitingFirst)
  awaiting.current = awaitingFirst
  const awaitMs = options.awaitingFirstMs ?? AWAIT_FIRST_MS
  const spaceId = source.space?.id
  const { entries } = source.snapshot
  const partialList = source.snapshot.more.entries !== undefined
  // line and counts filled in late); the read behind it replaces it. Only on opening a Space: a reload of the same
  // Space (after a delete) counts its list again, as before.
  const keptOf = (id: string | undefined) => (id === undefined ? undefined : keptRead<ProcessingSummary>(`processing:${id}`))
  const [summary, setSummary] = useState<ProcessingSummary>(() => keptOf(spaceId) ?? fromEntries(entries, undefined, partialList))
  const [eta, setEta] = useState<number | undefined>(undefined)
  // Both flags name the Space they are about: on a switch the first render already reads "not checked" for the new
  // Space, instead of carrying the last Space's answer for a frame (a page that reveals on it would draw stale numbers).
  const [checkedFor, setCheckedFor] = useState<string | undefined>(undefined)
  const checked = checkedFor !== undefined && checkedFor === spaceId
  const [keptShownFor, setKeptShownFor] = useState<string | undefined>(() => (keptOf(spaceId) === undefined ? undefined : spaceId))
  const keptShown = keptShownFor !== undefined && keptShownFor === spaceId
  const summarizedFor = useRef<string | undefined>(undefined)
  const [refreshing, setRefreshing] = useState(false)
  const [generation, setGeneration] = useState(0)
  const spaceEndpoint = useRef(true)
  const samples = useRef<readonly Sample[]>([])
  const latest = useRef(source.mergeEntries)
  latest.current = source.mergeEntries
  /** 轮询自己交回去之后看板合成的那一份：认得出来，不当成“重新读过”。 */
  const own = useRef<readonly Entry[] | undefined>(undefined)
  /** 看板加载了几页 Entry：轮询就读几页，免得一次读满一千条。 */
  const pages = useRef(1)
  pages.current = Math.max(1, Math.ceil(entries.length / 100))

  // 看板重新读过（换了 Space、删了东西）时先按它算一遍，再重新问服务端。
  useEffect(() => {
    const opened = summarizedFor.current !== spaceId
    // The poll's own list only counts for the Space it was read from: after a switch it says nothing about this one.
    if (!opened && own.current !== undefined && entries.length >= own.current.length && own.current.every((entry, at) => entries[at] === entry)) return
    if (opened) own.current = undefined
    summarizedFor.current = spaceId
    const kept = opened ? keptOf(spaceId) : undefined
    // Only opening a Space decides whether its kept summary stands in for the server's answer; the board's fresh list of
    // the same Space landing before that answer does not take it back (the page would flip to "not checked" and back).
    if (opened) setKeptShownFor(kept === undefined ? undefined : spaceId)
    setSummary(kept ?? fromEntries(entries, undefined, partialList))
    samples.current = []
    setEta(undefined)
  }, [entries, partialList])
  useEffect(() => {
    spaceEndpoint.current = true
  }, [spaceId])

  const busy = inFlight(summary.counts) > 0
  // 还没问过服务端、或者有在路上的，就要问。
  // An empty Space whose first content is expected (the checklist is open) is read too, slowly, so the first write shows
  // without a manual refresh.
  const wanted = !checked || busy || awaitingFirst
  useEffect(() => {
    if (spaceId === undefined || !wanted) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let delay = POLL_START_MS
    let last = summary.counts

    const tick = async () => {
      timer = undefined
      if (stopped) return
      if (document.hidden) return // 回到前台时 `visibilitychange` 再接着问。
      setRefreshing(true)
      let next: ProcessingSummary | undefined
      let fresh: readonly Entry[] | undefined
      let reachedEnd = false
      let reads = 1
      try {
        if (spaceEndpoint.current) {
          try {
            next = fromSpaceSummary(await api.spaceProcessing(spaceId))
          } catch (caught) {
            if (unsupported(caught)) spaceEndpoint.current = false
          }
        }
        // 有汇总接口时，列表只为刷新每一行的状态：数变了才重读，免得每一轮都读几页（免费档每分钟 120 次读）。
        // 没有汇总接口时按列表数：读到的不是全部（看板还有没加载的，或者轮询只读了前几页）就只是下限。
        if (next === undefined || !countsEqual(next.counts, last)) {
          // 没有汇总接口时要靠列表数，就读满十页（一千条）；有汇总接口时只刷新看板已加载的那几页。
          const wanted = next === undefined ? PROGRESS_PAGES : pages.current
          const listed = await api.entries(spaceId, wanted)
          fresh = listed.items
          reachedEnd = !listed.truncated
          reads += Math.ceil(Math.max(1, fresh.length) / 100)
          next ??= fromEntries(fresh, await probeAll(api, fresh), listed.truncated)
        }
      } catch {
        // 网络断了一下：按没进展算，放慢再问。
      }
      if (stopped) return
      setRefreshing(false)
      setCheckedFor(spaceId)
      if (fresh !== undefined) {
        own.current = fresh
        latest.current(fresh, reachedEnd)
      }
      const progressed = next !== undefined && !countsEqual(next.counts, last)
      if (next !== undefined) {
        last = next.counts
        keptWrite(`processing:${spaceId}`, next)
        setSummary(next)
        // 预计时间说的是“其余的什么时候检索得到”：和汇总接口的 `eta_seconds` 一个意思，只看还检索不到的那些。
        const waiting = next.counts.queued + next.counts.processing
        samples.current = addSample(samples.current, { at: Date.now(), settled: total(next.counts) - waiting })
        setEta(next.etaSeconds ?? estimateEta(samples.current, waiting))
        if (inFlight(next.counts) === 0) {
          // Nothing in flight: done, unless the Space is still empty and its first content is awaited.
          if (!awaiting.current || total(next.counts) > 0) return
          timer = setTimeout(() => { void tick() }, awaitMs)
          return
        }
      }
      // 一轮读了几次就至少隔几秒再读：免费档每分钟 120 次读，轮询不能把它用光。
      delay = Math.max(progressed ? POLL_START_MS : nextDelay(delay, false), reads * 1000)
      timer = setTimeout(() => { void tick() }, delay)
    }
    const onVisible = () => {
      if (!document.hidden && timer === undefined && !stopped) {
        delay = POLL_START_MS
        void tick()
      }
    }
    document.addEventListener("visibilitychange", onVisible)
    // 第一次马上问；之后按节奏。
    timer = setTimeout(() => { void tick() }, checked ? delay : 0)
    return () => {
      stopped = true
      clearTimeout(timer)
      setRefreshing(false)
      document.removeEventListener("visibilitychange", onVisible)
    }
    // 只在开始、换 Space、重新踢一下时重排；轮询中的计数变化由 tick 自己处理，`summary` 不进依赖。
  }, [api, spaceId, wanted, generation])

  const kick = useCallback(() => {
    // 重新处理的那一份马上回到“处理中”：先这样显示，下一次轮询以服务端为准。
    setSummary((current) => current.counts.failed === 0 ? current : {
      ...current, counts: { ...current.counts, failed: current.counts.failed - 1, processing: current.counts.processing + 1 },
    })
    setGeneration((value) => value + 1)
  }, [])
  // 手动刷新：当成还没问过，马上问一次。
  const refresh = useCallback(() => {
    setCheckedFor(undefined)
    setGeneration((value) => value + 1)
  }, [])

  // Right after a switch, before the effect above has run for the new Space, `summary` and `keptShownFor` still describe
  // the last one. Answer for the Space being shown instead, so no frame shows one Space's counts under another's name.
  const switching = summarizedFor.current !== spaceId
  const keptNow = switching ? keptOf(spaceId) : undefined
  const shownSummary = switching ? keptNow ?? fromEntries(entries, undefined, partialList) : summary
  return { summary: filesOnly(shownSummary, entries, !partialList), everything: shownSummary.counts, etaSeconds: switching ? undefined : eta, checked: checked || keptShown || keptNow !== undefined, refreshing, kick, refresh }
}
