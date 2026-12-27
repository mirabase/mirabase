import { afterEach, describe, expect, test } from "vitest"

import { runInTenantScope } from "@mirabase/database"

import { processUntilIdle } from "../ingest.js"
import { recentChangeCandidates } from "../recall/context-router/sources.js"
import { FILE_ENV, type Json } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"
import { openWebhookWorld, send, SPACE, type WebhookWorld } from "./webhook-test-support.js"
import { ok } from "./write-root-test-support.js"

// Processing and memory events are recorded by default, several for each file. Readers of what changed in files must
// answer as they do in a Space that has none of them. Every test here runs with the default environment.

const FILTER = { tenant: TREE_TENANT, tiers: ["knowledge"], libraries: { ids: [TREE_SPACE], includeUncollected: false } }

let world: WebhookWorld | undefined

afterEach(async () => {
  await world?.fixture.close()
  world = undefined
})

async function open(): Promise<WebhookWorld> {
  world = await openWebhookWorld({ engineEnv: FILE_ENV })
  return world
}

type Page = { readonly data: readonly { readonly op: string; readonly path?: string }[]; readonly cursor: string; readonly has_more: boolean }

async function opsInFeed(w: WebhookWorld): Promise<readonly string[]> {
  return (await w.fixture.admin.query<{ op: string }>(
    "SELECT op FROM space_change_events WHERE tenant = $1 AND space_id = $2 ORDER BY seq", [TREE_TENANT, TREE_SPACE],
  )).rows.map((row) => row.op)
}

/** Appends `count` background events after the head, as a large import leaves behind when its processing ends. */
async function appendProcessed(w: WebhookWorld, count: number): Promise<void> {
  await w.fixture.admin.query(
    `WITH head AS (SELECT seq FROM space_change_heads WHERE tenant = $1 AND space_id = $2)
     INSERT INTO space_change_events (tenant, space_id, seq, entry_id, op, version_id, created_at, detail)
     SELECT $1, $2, head.seq + n, 'ent_background', 'processed', 'ver_background', now(), '{"state":"processed"}'::jsonb
       FROM head, generate_series(1, $3::int) AS n`,
    [TREE_TENANT, TREE_SPACE, count],
  )
  await w.fixture.admin.query("UPDATE space_change_heads SET seq = seq + $3::int WHERE tenant = $1 AND space_id = $2", [TREE_TENANT, TREE_SPACE, count])
}

describe("readers of file changes with background events in the feed", () => {
  test("a branch's change feed moves past a page that holds only background events", async () => {
    const w = await open()
    const branch = await ok<{ id: string }>(await send(w, "POST", `${SPACE}/branches`, { name: "draft" }), 201)
    const start = (await ok<Page>(await send(w, "GET", `${SPACE}/changes?branch=${branch.id}`))).cursor
    await w.files.write("/notes/a.md", "# A\n\nalpha.\n")
    await processUntilIdle(w.fixture.engine)
    await appendProcessed(w, 5)
    await w.files.write("/notes/b.md", "# B\n\nbeta.\n")

    const seen: string[] = []
    let cursor = start
    let pages = 0
    for (let more = true; more; pages += 1) {
      expect(pages, "the cursor does not advance").toBeLessThan(30)
      const page = await ok<Page>(await send(w, "GET", `${SPACE}/changes?branch=${branch.id}&cursor=${cursor}&limit=2`))
      seen.push(...page.data.map((change) => `${change.op} ${change.path ?? ""}`))
      cursor = page.cursor
      more = page.has_more
    }
    expect(seen).toEqual(["create /notes/a.md", "create /notes/b.md"])

    // A long poll that starts behind the background events returns the change after them, not an empty page.
    const waited = await ok<Page>(await send(w, "GET", `${SPACE}/changes?branch=${branch.id}&cursor=${start}&limit=1&wait=2`))
    expect(waited.data).toHaveLength(1)
    const next = await ok<Page>(await send(w, "GET", `${SPACE}/changes?branch=${branch.id}&cursor=${waited.cursor}&limit=1&wait=2`))
    expect(next.data.map((change) => change.path)).toEqual(["/notes/b.md"])
  })

  test("a branch's main_changed_paths does not count a file that was only processed after the base", async () => {
    const w = await open()
    await w.files.write("/notes/before.md", "# Before\n\nwritten before the branch.\n")
    const branch = await ok<{ id: string }>(await send(w, "POST", `${SPACE}/branches`, { name: "draft" }), 201)
    await processUntilIdle(w.fixture.engine)
    expect(await opsInFeed(w)).toContain("processed")
    expect((await ok<{ main_changed_paths: number }>(await send(w, "GET", `${SPACE}/branches/${branch.id}`))).main_changed_paths).toBe(0)
    await w.files.write("/notes/after.md", "# After\n\nwritten after the branch.\n")
    await processUntilIdle(w.fixture.engine)
    expect((await ok<{ main_changed_paths: number }>(await send(w, "GET", `${SPACE}/branches/${branch.id}`))).main_changed_paths).toBe(1)
  })

  test("activity still counts the changes that lie before a long run of background events", async () => {
    const w = await open()
    await w.files.write("/notes/a.md", "# A\n\nalpha.\n")
    await appendProcessed(w, 1_000)
    await w.files.write("/notes/b.md", "# B\n\nbeta.\n")
    const activity = await ok<{ truncated: boolean; data: readonly { change_count: number; files: readonly Json[] }[] }>(
      await send(w, "GET", `${SPACE}/activity`),
    )
    expect(activity.data.map((actor) => actor.change_count)).toEqual([2])
    expect(activity.data[0]?.files.map((file) => file["path"])).toEqual(["/notes/b.md", "/notes/a.md"])
    expect(activity.truncated).toBe(false)
    // Past the bound on what one request reads, the summary says that it is not complete.
    await appendProcessed(w, 10_000)
    expect(await ok<Json>(await send(w, "GET", `${SPACE}/activity`))).toMatchObject({ truncated: true, data: [] })
  })

  test("recall's recent changes name the change to the file, not its processing, and look equally far back", async () => {
    const w = await open()
    const older = await w.files.write("/notes/older.md", "# Older\n\nalpha.\n")
    const newer = await w.files.write("/notes/newer.md", "# Newer\n\nbeta.\n")
    await processUntilIdle(w.fixture.engine)
    await appendProcessed(w, 200)
    const changes = await runInTenantScope(TREE_TENANT, () =>
      recentChangeCandidates(w.fixture.engine, FILTER, 60))
    expect([...changes.facts].map(([entryId, fact]) => [entryId, fact.op])).toEqual([[newer.entry.id, "create"], [older.entry.id, "create"]])
  })
})
