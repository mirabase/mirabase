import { abortReason, throwIfAborted } from "./abort.js"

/**
 * A process-wide limit on requests in flight to one model server, shared by the embedder
 * (`MIRABASE_EMBED_MAX_INFLIGHT`, `createEmbedInflight` in `embedding.ts`) and the language model calls
 * (`LLM_MAX_INFLIGHT`, `llm-inflight.ts`). Work beyond the limit waits in the process instead of in the server's own
 * queue, where a waiting request looks like a hung one to the caller's timeout.
 *
 * The queue is not first-come-first-served between the two kinds of caller. A request someone is waiting on
 * (`interactive`) goes ahead of every queued background request, and with two or more slots one of them is never given
 * to background work. Background work cannot be starved in turn: interactive requests are short and bounded by request
 * limits.
 *
 * A waiter whose signal aborts leaves the queue and rejects with the abort reason; it never takes a slot.
 */
export type InflightCall = {
  /** True for a caller someone is waiting on. Default false (indexing, re-embedding, background work). */
  readonly interactive?: boolean
  readonly signal?: AbortSignal
}

export type InflightLimiter = {
  readonly run: <T>(work: () => Promise<T>, call?: InflightCall) => Promise<T>
  /**
   * Lowers the limit to `limit` when it is below the current one; a higher value changes nothing. Work already running
   * is not interrupted: the lower limit applies as it finishes.
   */
  readonly lower: (limit: number) => void
}

type InflightWaiter = { readonly start: () => void }

export function createInflightLimiter(initialLimit: number): InflightLimiter {
  let limit = initialLimit
  // One slot is kept for interactive callers when there is more than one; a single slot is shared, by priority only.
  const backgroundLimitOf = (): number => (limit >= 2 ? limit - 1 : limit)
  let active = 0
  let activeBackground = 0
  const interactiveQueue: InflightWaiter[] = []
  const backgroundQueue: InflightWaiter[] = []

  const roomFor = (interactive: boolean): boolean =>
    active < limit && (interactive || activeBackground < backgroundLimitOf())

  const admitWaiting = (): void => {
    while (interactiveQueue.length > 0 && roomFor(true)) interactiveQueue.shift()?.start()
    while (backgroundQueue.length > 0 && roomFor(false)) backgroundQueue.shift()?.start()
  }

  const take = (interactive: boolean): void => {
    active += 1
    if (!interactive) activeBackground += 1
  }

  const waitForSlot = (interactive: boolean, signal: AbortSignal | undefined): Promise<void> => {
    throwIfAborted(signal)
    const queue = interactive ? interactiveQueue : backgroundQueue
    // Nobody jumps a queue of their own kind; an interactive caller does jump the background queue.
    if (queue.length === 0 && roomFor(interactive)) {
      take(interactive)
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const leave = (): void => {
        const index = queue.indexOf(waiter)
        if (index >= 0) queue.splice(index, 1)
        if (signal !== undefined) reject(abortReason(signal))
      }
      const waiter: InflightWaiter = {
        start() {
          signal?.removeEventListener("abort", leave)
          take(interactive)
          resolve()
        },
      }
      signal?.addEventListener("abort", leave, { once: true })
      queue.push(waiter)
    })
  }

  return {
    lower(next) {
      if (next < limit) limit = next
    },
    async run(work, call) {
      const interactive = call?.interactive === true
      await waitForSlot(interactive, call?.signal)
      try {
        return await work()
      } finally {
        active -= 1
        if (!interactive) activeBackground -= 1
        admitWaiting()
      }
    },
  }
}
