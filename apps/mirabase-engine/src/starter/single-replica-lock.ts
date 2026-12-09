import type { Client } from "pg"

import { advisoryLockKey } from "../db/advisory-lock.js"
import type { PgConnectionConfig } from "../db/db-config.js"
import { connectPgClient } from "../db/db-pg.js"
import { log } from "../observability/logger.js"

const LOCK_PARTS = ["mirabase", "starter-single-replica"] as const
const RETRY_FIRST_MS = 2_000
const RETRY_MAX_MS = 30_000

export const SECOND_STARTER_MESSAGE =
  "another starter engine is already running against this database; the starter runs one replica. "
  + "For more than one replica use the production Compose file or the Helm chart (docs/self-hosting.md)"

/** The starter's single-replica lock: a session-level advisory lock held for the life of the process. */
export type SingleReplicaLock = {
  /** Releases the lock and stops taking it back. */
  close(): Promise<void>
}

export type SingleReplicaLockOptions = {
  /** First wait before taking the lock back after its connection was lost; doubles up to 30 seconds. */
  readonly retryMs?: number
  /**
   * Called when the lock could not be taken back because another session holds it: a second starter started while the
   * database connection was down. The default stops this process the way `docker compose stop` does (SIGTERM).
   */
  readonly onTaken?: () => void
}

/**
 * Takes the lock, or throws when another starter holds it.
 *
 * The lock lives on one connection of its own. When the database stops, restarts or drops that connection, node-postgres
 * emits `error` on the client; without a listener Node treats that as an uncaught exception and the whole engine exits
 * (`docker compose stop postgres` turned every request into a reset connection and a restart loop,
 * instead of a retryable error until the database is back). So the connection carries a listener, and once the
 * database answers again the lock is taken back in the background. Requests meanwhile fail like any other request
 * without a database.
 */
export async function holdSingleReplicaLock(
  config: PgConnectionConfig,
  options: SingleReplicaLockOptions = {},
): Promise<SingleReplicaLock> {
  const firstRetryMs = options.retryMs ?? RETRY_FIRST_MS
  const onTaken = options.onTaken ?? (() => process.kill(process.pid, "SIGTERM"))
  const lockConfig = { ...config, applicationName: "mirabase-starter-lock" }
  let client: Client | undefined
  let closed = false
  let timer: NodeJS.Timeout | undefined

  const attach = (held: Client): void => {
    client = held
    let lost = false
    const onLost = (error?: unknown): void => {
      if (lost || closed) return
      lost = true
      client = undefined
      log.error("starter.lock_connection_lost", undefined, error)
      held.end().catch(() => undefined)
      schedule(firstRetryMs)
    }
    held.on("error", (error: unknown) => onLost(error))
    held.on("end", () => onLost())
  }

  const schedule = (waitMs: number): void => {
    if (closed) return
    timer = setTimeout(() => {
      timer = undefined
      void retake(waitMs)
    }, waitMs)
    timer.unref()
  }

  const retake = async (waitMs: number): Promise<void> => {
    if (closed) return
    let held: Client | undefined
    try {
      held = await take(lockConfig)
    } catch {
      // The database is still down: try again later, a little less often each time.
      schedule(Math.min(waitMs * 2, RETRY_MAX_MS))
      return
    }
    if (closed) {
      await held?.end().catch(() => undefined)
      return
    }
    if (held === undefined) {
      log.error("starter.lock_taken_by_another", { message: SECOND_STARTER_MESSAGE })
      onTaken()
      return
    }
    attach(held)
    log.info("starter.lock_reacquired")
  }

  const first = await take(lockConfig)
  if (first === undefined) throw new Error(SECOND_STARTER_MESSAGE)
  attach(first)
  return {
    async close() {
      closed = true
      if (timer !== undefined) clearTimeout(timer)
      await client?.end().catch(() => undefined)
      client = undefined
    },
  }
}

/** One attempt: the connection that holds the lock, or undefined when another session holds it. */
async function take(config: PgConnectionConfig): Promise<Client | undefined> {
  const client = await connectPgClient(config)
  // An error on this connection before `attach` listens rejects the query below instead of ending the process. The
  // no-op listener stays: `attach` adds the one that acts.
  client.on("error", () => undefined)
  try {
    const result = await client.query<{ readonly held: boolean }>("SELECT pg_try_advisory_lock($1::bigint) AS held", [
      advisoryLockKey(LOCK_PARTS),
    ])
    if (result.rows[0]?.held === true) return client
    await client.end()
    return undefined
  } catch (error) {
    await client.end().catch(() => undefined)
    throw error
  }
}
