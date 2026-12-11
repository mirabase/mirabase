import { afterEach, beforeEach, expect, test, vi } from "vitest"

import type { Db } from "@mirabase/database"
import { processUntilIdle } from "../ingest.js"
import { startWorkerPool } from "../jobs/worker-pool.js"
import { openSharedSchema, trackSettled, type SharedSchema } from "../testing/concurrency.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { errorOf, FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// A correction right after a write (acceptance run of 2026-11-30: 0 to 15 seconds after the write the first correction
// answered `space_busy`). The worker committing a processing stage holds the entry row for a moment; the correction
// waits that out on the caller's behalf, and a row held longer gets the documented 409 `space_busy` with
// `Retry-After`, never a 500 and never a half-applied correction. The worker is played by a second connection holding
// the row.

let schema: SharedSchema
let api: ApiKeyFixture
let admin: SeededApiKey
let holder: Db
let poller: Db

beforeEach(async () => {
  schema = await openSharedSchema()
  api = await createApiKeyFixture({ engineEnv: FILE_ENV, dataDir: schema.dataDir })
  admin = await api.seedKey({ principalId: "principal-alice" })
  holder = await schema.openUnscoped()
  poller = await schema.open()
})

afterEach(async () => {
  await api.close()
  await schema.dispose()
})

function send(method: string, path: string, body: unknown): Promise<Response> {
  return Promise.resolve(api.appWithEnv(FILE_ENV).request(path, { method, headers: keyHeaders(admin.token), body: JSON.stringify(body) }))
}

async function remember(text: string): Promise<string> {
  const response = await send("POST", "/v2/memories", { kind: "preference", text, scope: "project", space_id: TREE_SPACE })
  expect(response.status, await response.clone().text()).toBeLessThan(300)
  return (await response.json() as { id: string }).id
}

async function holdEntry(entryId: string): Promise<void> {
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM entries WHERE id = $1 FOR UPDATE", [entryId])
}

async function liveMemoryTexts(): Promise<readonly string[]> {
  const response = await api.appWithEnv(FILE_ENV).request(`/v2/memories?space_id=${TREE_SPACE}&limit=100`, { headers: keyHeaders(admin.token) })
  expect(response.status).toBe(200)
  return (await response.json() as { data: readonly { text: string }[] }).data.map((memory) => memory.text).sort()
}

test("a correction meeting a row held for a moment waits it out and succeeds", async () => {
  const id = await remember("Prefers green tea in the afternoon")
  await holdEntry(id)
  const correction = trackSettled(send("POST", `/v2/memories/${id}/correct`, { text: "Prefers jasmine tea in the afternoon" }))
  await new Promise((resolve) => setTimeout(resolve, 150))
  expect(correction.settled()).toBe(false)
  await holder.exec("COMMIT")
  const response = await correction.promise
  expect(response.status, await response.clone().text()).toBe(200)
  expect(await liveMemoryTexts()).toEqual(["Prefers jasmine tea in the afternoon"])
})

test("a row held longer than the patience: 409 space_busy with Retry-After, and nothing is written", async () => {
  const id = await remember("Reads the news at noon")
  const versionsBefore = (await poller.query("SELECT id FROM versions")).rows.length
  await holdEntry(id)
  const response = await send("POST", `/v2/memories/${id}/correct`, { text: "Reads the news at night" })
  await holder.exec("ROLLBACK")
  expect(response.status, await response.clone().text()).toBe(409)
  expect(response.headers.get("retry-after")).toBe("1")
  expect(await errorOf(response)).toMatchObject({ code: "space_busy", retryable: true, remediation: { action: "wait_and_retry" } })
  expect((await poller.query("SELECT id FROM versions")).rows).toHaveLength(versionsBefore)
  expect(await liveMemoryTexts()).toEqual(["Reads the news at noon"])
  // The retry the header asks for goes through.
  expect((await send("POST", `/v2/memories/${id}/correct`, { text: "Reads the news at night" })).status).toBe(200)
  expect(await liveMemoryTexts()).toEqual(["Reads the news at night"])
})

test("the real processing chain running while each memory is corrected right after its write: never a 500, never half applied", async () => {
  // No held row here: a worker pool processes every write (parse, index, publish and the side stages) while the
  // correction comes in, as in the acceptance. The outcomes are recorded and asserted per kind: 200, or the
  // documented 409 `space_busy` with `Retry-After`; anything else (500, an unmapped database error) fails the test.
  // Written 2026-12-11; on its first run every correction answered 200 and every corrected statement came back after
  // its first publish (`stage-publish.ts` released `superseded_by`), which the deterministic test below pins.
  const pool = startWorkerPool(api.engine, { count: 3, pollMs: 1, maxPollMs: 5 })
  const outcomes: string[] = []
  const rounds = 24
  try {
    for (let round = 0; round < rounds; round += 1) {
      const id = await remember(`Round ${String(round)}: keeps the spare key in the blue drawer`)
      // Corrected at a different moment of the chain each round: at once, then a few milliseconds later.
      if (round % 4 !== 0) await new Promise((resolve) => setTimeout(resolve, (round % 4) * 15))
      const response = await send("POST", `/v2/memories/${id}/correct`, { text: `Round ${String(round)}: keeps the spare key in the red drawer` })
      if (response.status === 200) {
        outcomes.push("200")
        continue
      }
      expect(response.status, await response.clone().text()).toBe(409)
      expect(response.headers.get("retry-after")).toBe("1")
      expect(await errorOf(response)).toMatchObject({ code: "space_busy", retryable: true })
      outcomes.push("409")
    }
    // Let the chain settle, then every round holds exactly one live statement: corrected, or (409) the original.
    await vi.waitFor(async () => {
      const pending = await poller.query("SELECT 1 FROM jobs WHERE status IN ('queued', 'running')")
      expect(pending.rows).toEqual([])
    }, { timeout: 20_000, interval: 50 })
  } finally {
    await pool.stop()
  }
  const texts = await liveMemoryTexts()
  for (let round = 0; round < rounds; round += 1) {
    const mine = texts.filter((text) => text.startsWith(`Round ${String(round)}:`))
    expect(mine, `round ${String(round)}`).toEqual([`Round ${String(round)}: keeps the spare key in the ${outcomes[round] === "200" ? "red" : "blue"} drawer`])
  }
  const counts = { ok: outcomes.filter((outcome) => outcome === "200").length, busy: outcomes.filter((outcome) => outcome === "409").length }
  console.info(`correction outcomes under a live worker pool: ${JSON.stringify(counts)}`)
  // The server-side wait is what makes the first try succeed; most rounds must not need the caller's retry.
  expect(counts.ok).toBeGreaterThanOrEqual(rounds - 2)
}, 120_000)

test("a memory corrected before its first version published stays corrected after the publish", async () => {
  const id = await remember("Parks on level two")
  expect((await poller.query<{ status: string }>("SELECT status FROM versions WHERE entry_id = $1", [id])).rows.map((row) => row.status))
    .not.toContain("published")
  const response = await send("POST", `/v2/memories/${id}/correct`, { text: "Parks on level three" })
  expect(response.status, await response.clone().text()).toBe(200)
  await processUntilIdle(api.engine)
  expect(await liveMemoryTexts()).toEqual(["Parks on level three"])
  expect((await poller.query<{ superseded_by: string | null }>("SELECT superseded_by FROM entries WHERE id = $1", [id])).rows[0]?.superseded_by)
    .toBe((await response.json() as { id: string }).id)
})
