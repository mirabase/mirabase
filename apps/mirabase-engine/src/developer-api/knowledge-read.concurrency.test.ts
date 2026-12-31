import type { Db } from "@mirabase/database"
import { expect, test, vi } from "vitest"

import type { FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { openSharedSchema } from "../testing/concurrency.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders } from "./api-key-test-support.js"
import { FILE_ENV, fileClient } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

const env = {
  ...FILE_ENV, MIRABASE_KNOWLEDGE_MAP: "on", MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0", MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}
const lead = "The launch has been scheduled."
const march = "The launch is on March 3."
type ListedFact = { id: string; memory_id: string; text: string; quote: string }
type Item = ListedFact & {
  evidence_ref: string; truncated: boolean
  evidence: { evidence_id: string; version_id: string; quote: string; stale: boolean }[]
}

test.each(["date", "wording", "second quote", "filtered date"])("one knowledge read stays consistent when extraction replaces the %s", async (change) => {
  const reschedule = change === "date" || change === "filtered date"
  const next = reschedule ? "The launch is on April 8." : "The launch will occur on March 3."
  const distiller: FactExtractor = {
    configured: true,
    async extractFacts(prompt) {
      const event = promptEvent(prompt)
      const changed = event.text.includes(next)
      const statement = changed && reschedule ? next : march
      const quotes = change === "second quote" ? [lead, changed ? next : march] : changed ? [next] : [march, lead]
      const sources = quotes.map((quote) => ({ rawEventId: event.id, quote }))
      const memoryFacts = [{ id: "launch", kind: "decision", statement, sources }]
      return { kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) }
    },
  }
  const schema = await openSharedSchema()
  let db: Db | undefined
  const reader = await createApiKeyFixture({
    dataDir: schema.dataDir, engineEnv: env, onEngine: (engine) => { db = engine.db },
  })
  const writer = await createApiKeyFixture({
    dataDir: schema.dataDir, provision: false, engineEnv: env, engineOverrides: { distiller },
    parsers: textParsers(), classifier: scriptedClassifier(),
    searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  try {
    await reader.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
    const { token } = await reader.seedKey({ principalId: "principal-alice" })
    const files = fileClient(writer.appWithEnv(env), () => token)
    const app = reader.appWithEnv(env)
    const get = async <T>(url: string) => {
      const response = await app.request(url, { headers: keyHeaders(token) })
      expect(response.status, await response.clone().text()).toBe(200)
      return await response.json() as T
    }
    const first = await files.write("/launch.md", lead + "\n" + march)
    await processUntilIdle(writer.engine)
    const [fact] = (await get<{ data: ListedFact[] }>(`/v2/spaces/${TREE_SPACE}/knowledge/items`)).data
    if (!fact) throw new Error("missing launch decision")
    const read = () => get<Item>(`/v2/knowledge/items/${encodeURIComponent(fact.id)}?view=evidence&window=0`)
    const before = await read()
    expect(before.text).toBe(march)
    expect(before.evidence).toContainEqual(expect.objectContaining({ quote: march, version_id: first.version_id }))

    // A worker can replace the same fact id after either the literal filter or the evidence query.
    const listing = change === "filtered date"
    const filter = async (q: string) => (await get<{ data: ListedFact[] }>(
      `/v2/spaces/${TREE_SPACE}/knowledge/items?type=fact&q=${encodeURIComponent(q)}`,
    )).data
    const filtered = listing ? await filter("March 3") : undefined
    if (listing) {
      expect(filtered).toMatchObject([{ memory_id: fact.memory_id, text: march }])
      expect([march, lead]).toContain(filtered?.[0]?.quote)
    }
    const marker = listing ? "/* knowledge-facts */" : "/* knowledge-evidence */"
    if (!db) throw new Error("missing request database")
    const transaction = db.transaction.bind(db)
    const paused = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const spy = vi.spyOn(db, "transaction").mockImplementation((work) => transaction((tx) => work({
      ...tx,
      async query<T>(sql: string, params?: readonly unknown[]) {
        const result = await tx.query<T>(sql, params)
        if (sql.includes(marker)) {
          paused.resolve()
          await resume.promise
        }
        return result
      },
    })))
    const pending = listing ? filter("March 3") : read()
    let revision: string
    try {
      await Promise.race([paused.promise, pending.then(() => { throw new Error("knowledge read did not pause") })])
      revision = (await files.write("/launch.md", lead + "\n" + next)).version_id
      await processUntilIdle(writer.engine)
    } finally {
      spy.mockRestore()
      resume.resolve()
    }
    const during = await pending
    const after = await read()
    expect(after.memory_id).toBe(fact.memory_id)
    expect(after.evidence).toContainEqual(expect.objectContaining({ quote: next, version_id: revision, stale: false }))
    expect(after.text).toBe(reschedule ? next : march)
    if (Array.isArray(during)) {
      expect(during).toEqual(filtered)
      expect(await filter("March 3")).toEqual([])
      expect(await filter("April 8")).toMatchObject([{ memory_id: fact.memory_id, text: next, quote: next }])
      return
    }
    expect(during.truncated).toBe(false)
    expect(during.evidence.map((row) => row.evidence_id)).toContain(during.evidence_ref)
    expect(during).toEqual(before)
  } finally {
    await Promise.allSettled([reader.close(), writer.close()])
    await schema.dispose()
  }
})
