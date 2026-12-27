import { Client } from "pg"
import { afterEach, beforeEach, expect, test } from "vitest"

import { advisoryLockKey } from "../db/advisory-lock.js"
import type { ScratchSchema } from "../testing/pg-scratch-schema.js"
import { createScratchSchema } from "../testing/pg-scratch-schema.js"
import { holdSingleReplicaLock, SECOND_STARTER_MESSAGE, type SingleReplicaLock } from "./single-replica-lock.js"

// Stopping the database made the starter exit on an uncaught exception from this connection. Without
// an `error` listener vitest reports the event as an unhandled error and the whole file fails, so the first test fails
// without the fix.

const KEY = advisoryLockKey(["mirabase", "starter-single-replica"])

let scratch: ScratchSchema
let admin: Client
const opened: SingleReplicaLock[] = []

beforeEach(async () => {
  scratch = await createScratchSchema("starterlock")
  admin = new Client({ connectionString: scratch.config.url })
  await admin.connect()
})

afterEach(async () => {
  for (const lock of opened.splice(0)) await lock.close()
  await admin.end()
  await scratch.drop()
})

async function hold(options: Parameters<typeof holdSingleReplicaLock>[1] = {}): Promise<SingleReplicaLock> {
  const lock = await holdSingleReplicaLock(scratch.config, { retryMs: 100, ...options })
  opened.push(lock)
  return lock
}

/**
 * The backend holding the starter's lock in this database, if any. `pg_locks` lists the whole server: without the
 * database, a starter on another database is found, and the tests below end its connection.
 */
async function holder(): Promise<number | undefined> {
  const result = await admin.query<{ readonly pid: number }>(
    `SELECT l.pid FROM pg_locks l
      WHERE l.locktype = 'advisory' AND l.granted
        AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND ((l.classid::bigint << 32) | l.objid::bigint) = $1::bigint`,
    [KEY],
  )
  return result.rows[0]?.pid
}

async function until<T>(read: () => Promise<T | undefined>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error("timed out")
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

test("a second starter is refused while the first holds the lock", async () => {
  await hold()
  await expect(holdSingleReplicaLock(scratch.config)).rejects.toThrow(SECOND_STARTER_MESSAGE)
})

test("when the server drops the lock's connection the process stays up and the lock is taken back", async () => {
  await hold({ onTaken: () => { throw new Error("must not be called") } })
  const first = await until(holder)
  await admin.query("SELECT pg_terminate_backend($1)", [first])
  const second = await until(async () => {
    const pid = await holder()
    return pid !== undefined && pid !== first ? pid : undefined
  })
  expect(second).not.toBe(first)
  await expect(holdSingleReplicaLock(scratch.config)).rejects.toThrow(SECOND_STARTER_MESSAGE)
})

test("when another session took the lock meanwhile, the process is told to stop", async () => {
  let taken = 0
  await hold({ onTaken: () => { taken += 1 } })
  const first = await until(holder)
  await admin.query("SELECT pg_terminate_backend($1)", [first])
  // Waits until the dropped session has let go, then holds the lock as a second starter would.
  await admin.query("SELECT pg_advisory_lock($1::bigint)", [KEY])
  await until(async () => (taken > 0 ? taken : undefined))
  expect(taken).toBe(1)
  await admin.query("SELECT pg_advisory_unlock($1::bigint)", [KEY])
})

test("close releases the lock and does not take it back", async () => {
  const lock = await hold()
  await until(holder)
  await lock.close()
  await until(async () => ((await holder()) === undefined ? true : undefined))
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(await holder()).toBeUndefined()
})
