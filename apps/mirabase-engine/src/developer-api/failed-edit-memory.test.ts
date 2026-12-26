import { afterEach, beforeEach, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { createApiKeyFixture, type ApiKeyFixture } from "./api-key-test-support.js"
import { dreamingFixtureOptions, factIdOf, ok, openDreamWorld, send, writeAndDistill, type DreamWorld } from "./dreams-test-support.js"

// Memories distilled from text that a newer write replaced, whose processing failed (`db/replaced-text-sql.ts`). The
// memories themselves are only replaced once the new text is distilled, so until then no list, search, profile or
// context pack may give them out.

let fixture: ApiKeyFixture
let world: DreamWorld

beforeEach(async () => {
  fixture = await createApiKeyFixture(dreamingFixtureOptions())
  world = await openDreamWorld(fixture)
})
afterEach(async () => { await fixture.close() })

async function exhaust(): Promise<void> {
  for (let round = 0; round < 20; round += 1) {
    await processUntilIdle(fixture.engine)
    const waiting = await fixture.admin.query("UPDATE jobs SET run_after = now() WHERE status = 'queued' AND run_after > now() RETURNING id")
    if (waiting.rows.length === 0) return
  }
  throw new Error("the queue does not settle")
}

const reads = async (): Promise<Readonly<Record<string, string>>> => ({
  list: JSON.stringify(await ok(await send(world, "GET", "/v2/memories?limit=50"))),
  search: JSON.stringify(await ok(await send(world, "GET", `/v2/memories?q=${encodeURIComponent("东京")}`))),
  context: JSON.stringify(await ok(await send(world, "POST", "/v2/retrieval/context", { task: "部署在东京还是大阪", tier: "fast" }))),
})

test("memories of the replaced text are given out nowhere until the new text is processed", async () => {
  const entry = await writeAndDistill(world, "/notes/a.md", "晨会过了一遍进度", "把部署切到东京")
  const fact = await factIdOf(world, entry, "做过：晨会过了一遍进度")
  expect((await reads())["list"]).toContain("东京")
  expect((await reads())["search"]).toContain("东京")

  await world.files.write("/notes/a.md", "晨会改了安排。\n把部署切到大阪。")
  await fixture.admin.exec(`CREATE FUNCTION test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'canceling statement due to statement timeout' USING ERRCODE = '57014'; END $$;
    CREATE TRIGGER test_refuse BEFORE INSERT ON chunks FOR EACH ROW EXECUTE FUNCTION test_refuse()`)
  await exhaust()
  for (const [name, text] of Object.entries(await reads())) expect(text, name).not.toMatch(/把部署切到东京|晨会过了一遍进度/u)
  // By id it is still there: the owner can read, correct or forget it.
  expect((await send(world, "GET", `/v2/memories/${encodeURIComponent(fact)}`)).status).toBe(200)

  await fixture.admin.exec("DROP TRIGGER test_refuse ON chunks; DROP FUNCTION test_refuse()")
  await ok(await send(world, "POST", `/v2/entries/${entry}/reprocess`), 202)
  await exhaust()
  const after = await reads()
  expect(after["list"]).toContain("大阪")
  expect(after["list"]).not.toContain("\"text\":\"要做：把部署切到东京\"")
})
