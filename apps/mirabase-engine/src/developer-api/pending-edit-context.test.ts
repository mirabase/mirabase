import { expect, test, vi } from "vitest"

import * as traces from "../cloud-api/resources/retrieval-trace.js"
import { processUntilIdle } from "../ingest.js"
import { createApiKeyFixture } from "./api-key-test-support.js"
import { DREAMING_ENV, dreamingFixtureOptions, factIdOf, ok, openDreamWorld, send, TREE_SPACE, writeAndDistill } from "./dreams-test-support.js"

type Item = {
  readonly entry_id: string
  readonly version_id: string
  readonly flags?: readonly { readonly type: string }[]
}

test("context flags the published passage carrying the old date while a file edit is indexing", async () => {
  const env = { ...DREAMING_ENV, MIRABASE_MEMORY_EVIDENCE: "on" }
  const fixture = await createApiKeyFixture({ ...dreamingFixtureOptions(), engineEnv: env })
  try {
    const world = { ...await openDreamWorld(fixture), app: fixture.appWithEnv(env) }
    const path = "/project/launch.md"
    const entry = await writeAndDistill(world, path, "周五发布", "核对手册")
    const friday = await factIdOf(world, entry, "做过：周五发布")
    await fixture.admin.query("UPDATE facts SET review_state = 'confirmed' WHERE id = $1", [friday])
    type Pack = { readonly items: readonly Item[]; readonly tokens_used: number; readonly budget_tokens: number }
    async function item(task: string, asOf?: string): Promise<Item> {
      const pack = await ok<Pack>(await send(world, "POST", "/v2/retrieval/context", {
        task, tier: "fast", budget_tokens: 1000, space_ids: [TREE_SPACE], ...(asOf === undefined ? {} : { as_of: asOf }),
      }))
      expect(pack.tokens_used).toBeLessThanOrEqual(pack.budget_tokens)
      const hit = pack.items.find((candidate) => candidate.entry_id === entry)
      if (hit === undefined) throw new Error("missing launch passage")
      return hit
    }
    const old = await item("周五发布")
    const carried = { version_id: old.version_id, memory: { id: friday } }
    expect(old).toMatchObject(carried)
    expect(old.flags?.some((flag) => flag.type === "stale")).not.toBe(true)

    // An unaccepted suggestion is invisible to readers of the published file.
    await ok(await send(world, "PUT", `/v2/spaces/${TREE_SPACE}/members/principal-editor`, { role: "editor", write_mode: "proposal" }))
    const proposal = await world.files.put(path, "周六发布。", { prefer: "handling=proposal" }, world.agent.token)
    expect(proposal.status).toBe(202)
    expect(await item("周五发布")).toEqual(old)

    // Too big for the 64 KiB fresh buffer. The old passage stays readable with a warning.
    const moment = new Date().toISOString()
    await world.files.write(path, "周一发布。\n核对手册。\n" + "Nothing else here. ".repeat(5_000))
    const pending = await item("周五发布")
    expect(pending).toMatchObject({ entry_id: entry, version_id: old.version_id })
    expect.soft(pending).not.toHaveProperty("memory")
    expect(pending).not.toHaveProperty("is_current_version")
    expect(pending.flags ?? []).toContainEqual({ type: "stale" })
    const reply = await ok<{ result: { isError: boolean; content: [{ text: string }] } }>(await send(world, "POST", "/mcp", {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: "mira.context", arguments: { task: "周五发布", tier: "fast", space_ids: [TREE_SPACE] },
      },
    }, world.agent.token))
    expect(reply.result.isError).toBe(false)
    expect(reply.result.content[0].text).toMatch(/launch\.md[^\n]*stale/u)
    expect.soft(reply.result.content[0].text).not.toContain("做过：周五发布")
    const historical = await item("周五发布", moment)
    expect(historical).toMatchObject(carried)
    expect(historical).toEqual(old)

    // A small edit can itself be returned before publication. Only the older version deserves a warning.
    const next = await world.files.write(path, "周二发布。\n核对手册。")
    const fresh = await item("周二发布")
    expect(fresh).toMatchObject({ version_id: next.version_id, freshness: "pending_index" })
    expect(fresh.flags?.some((flag) => flag.type === "stale")).not.toBe(true)
    await processUntilIdle(fixture.engine)
    const indexed = await item("周二发布")
    expect(indexed).toMatchObject({ version_id: next.version_id, memory: { text: "做过：周二发布" } })
    expect(indexed.flags?.some((flag) => flag.type === "stale")).not.toBe(true)

    await ok(await send(world, "POST", `/v2/entries/${entry}/reprocess`), 202)
    expect(await item("周二发布")).toEqual(indexed)
    await processUntilIdle(fixture.engine)
    const reprocessed = await item("周二发布")
    expect(reprocessed).toMatchObject({ memory: { text: "做过：周二发布" } })
    expect(reprocessed.version_id).not.toBe(indexed.version_id)
    expect(reprocessed.flags?.some((flag) => flag.type === "stale")).not.toBe(true)
    await world.files.write(path, "周三发布。\n" + "Nothing else here. ".repeat(5_000))
    const pendingAgain = await item("周二发布")
    expect(pendingAgain.version_id).toBe(reprocessed.version_id)
    expect.soft(pendingAgain).not.toHaveProperty("memory")
    expect(pendingAgain.flags ?? []).toContainEqual({ type: "stale" })
  } finally {
    await fixture.close()
  }
})

test("an edit accepted after packing discards the unmarked passage and retries without the old memory", async () => {
  const env = { ...DREAMING_ENV, MIRABASE_MEMORY_EVIDENCE: "on" }
  const fixture = await createApiKeyFixture({ ...dreamingFixtureOptions(), engineEnv: env })
  try {
    const world = { ...await openDreamWorld(fixture), app: fixture.appWithEnv(env) }
    const path = "/project/review.md"
    const entry = await writeAndDistill(world, path, "周五发布", "核对手册")
    const friday = await factIdOf(world, entry, "做过：周五发布")
    await fixture.admin.query("UPDATE facts SET review_state = 'confirmed' WHERE id = $1", [friday])
    const persist = traces.persistContextTrace
    const spy = vi.spyOn(traces, "persistContextTrace").mockImplementationOnce(async (...args) => {
      await persist(...args)
      // The original pack and its trace are complete. No worker publishes this new version.
      await world.files.write(path, "周一发布。\n" + "Nothing else here. ".repeat(5_000))
    })
    try {
      const pack = await ok<{ pack_id: string; items: readonly Item[] }>(await send(world, "POST", "/v2/retrieval/context", {
        task: "周五发布", tier: "fast", budget_tokens: 1000, space_ids: [TREE_SPACE],
      }))
      const item = pack.items.find((hit) => hit.entry_id === entry)
      expect(item).toBeDefined()
      expect.soft(item).not.toHaveProperty("memory")
      expect.soft(item?.flags ?? []).toContainEqual({ type: "stale" })
      expect.soft(spy).toHaveBeenCalledTimes(2)
      expect.soft(pack.pack_id).not.toBe(spy.mock.calls[0]?.[2].traceId)
      const rows = await fixture.admin.query("SELECT id FROM recall_traces WHERE id = ANY($1::text[])", [
        spy.mock.calls.map((call) => call[2].traceId),
      ])
      expect(rows.rows).toEqual([{ id: pack.pack_id }])
    } finally {
      spy.mockRestore()
    }
  } finally {
    await fixture.close()
  }
})
