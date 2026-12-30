import type { QueryResult, Transaction } from "@mirabase/database"
import { expect, test, vi } from "vitest"

import { distilledFactId, entryIdOfDistilledFact } from "../memory-model/distilled-facts.js"
import { type MemoryFactInput, MemoryFactValidFromSchema } from "../memory-model/facts.js"
import { claimContentHash, dualWriteSemanticKernel, semanticQuoteHash, stableClaimId, stableObservationId } from "./semantic-kernel.js"

const tenant = "tenant-a"
const fact: MemoryFactInput = {
  id: distilledFactId("ent_a", "w1:c"), kind: "profile", statement: "I live in Berlin.",
  sources: [{ rawEventId: "ent_a", quote: "Berlin" }],
}

test("distilled fact, claim and observation identities remain compatible with stored rows", () => {
  expect(fact.id).toBe("distill:ent_a:w1:c")
  expect(entryIdOfDistilledFact(fact.id)).toBe("ent_a")
  const hash = claimContentHash(fact)
  expect(stableClaimId(tenant, fact.id, hash, 1)).toBe("claim_d5b7135f70bb5bcf2671c0277bee927f")
  expect(stableObservationId(tenant, "ent_a", semanticQuoteHash("Berlin"))).toBe("obs_024444daf84bd314c3b4c4e65da6854b")
})

function projection(status: "active" | "deleted", bounded?: MemoryFactInput) {
  const tx: Transaction = {
    async query<Row>(): Promise<QueryResult<Row>> { return { rows: [] } },
    async exec() { return [] },
  }
  const query = vi.spyOn(tx, "query").mockImplementation(async (sql) => {
    if (sql.includes("FROM facts")) return { rows: [{ id: fact.id, status }] }
    if (sql.includes("FROM entries")) return { rows: [{ id: "ent_a", created_at: "2026-01-01" }] }
    if (sql.startsWith("SELECT id FROM claims")) return { rows: [{ id: "previous" }, { id: "current" }] }
    if (sql.includes("FROM claims")) {
      return { rows: [{ id: "previous", source_fact_id: fact.id, content_hash: bounded === undefined ? "old" : claimContentHash(bounded), recorded_to: null, valid_to: bounded === undefined ? null : "2020-01-01T00:00:00.123456Z" }] }
    }
    return { rows: [] }
  })
  return { tx, query }
}

test("a new claim revises the previous one in the same transaction and cites the source", async () => {
  const { tx, query } = projection("active")
  await dualWriteSemanticKernel(tx, tenant, [fact])
  const id = stableClaimId(tenant, fact.id, claimContentHash(fact), 0)
  const link = query.mock.calls.find(([sql]) => sql.startsWith("INSERT INTO claim_links"))
  expect(link?.[1]?.slice(1)).toEqual([tenant, "updates", id, "previous", "fact-revision", "1", JSON.stringify({ sourceFactId: fact.id })])
  expect(query.mock.calls.find(([sql]) => sql.startsWith("INSERT INTO claim_evidence"))?.[1]).toEqual([
    id, stableObservationId(tenant, "ent_a", semanticQuoteHash("Berlin")), tenant,
  ])
})

test("a stale backfill closes the existing claim when the locked fact is already deleted", async () => {
  const { tx, query } = projection("deleted")
  await dualWriteSemanticKernel(tx, tenant, [fact])
  expect(query.mock.calls[0]).toEqual([expect.stringContaining("FOR UPDATE"), [tenant, [fact.id]]])
  expect(query.mock.calls.find(([sql]) => sql.startsWith("UPDATE claims"))?.[1]).toEqual(["previous", tenant])
  expect(query.mock.calls.some(([sql]) => sql.startsWith("INSERT INTO"))).toBe(false)
})

test.each([
  ["2019-01-01T00:00:00.0Z", true],
  ["2019-01-01T00:00:00Z", true],
  ["2019-01-01T00:00:00.000000Z", true],
  ["2019-01-01T02:00:00+02:00", true],
  ["2019-01-01T00:00:00.000001Z", false],
  ["2019-01-01T00:00:01Z", false],
] as const)("replaying a bounded claim with start %s reuses it only for the same instant", async (validFrom, same) => {
  expect(MemoryFactValidFromSchema.safeParse(validFrom).success).toBe(true)
  const { tx, query } = projection("active", { ...fact, validFrom: "2019-01-01T00:00:00.000Z" })
  await dualWriteSemanticKernel(tx, tenant, [{ ...fact, validFrom }])
  expect(query.mock.calls.some(([sql]) => sql.startsWith("UPDATE claims"))).toBe(!same)
  expect(query.mock.calls.some(([sql]) => sql.startsWith("INSERT INTO claims"))).toBe(!same)
})

test("a bounded file claim originally written in whole UTC seconds keeps its identity", async () => {
  const bounded = { ...fact, validFrom: "2019-01-01T00:00:00Z" }
  for (const [validFrom, same] of [
    ["2019-01-01T00:00:00.000Z", true],
    ["2018-12-31T19:00:00-05:00", true],
    ["2019-01-01T00:00:00.001Z", false],
  ] as const) {
    const { tx, query } = projection("active", bounded)
    await dualWriteSemanticKernel(tx, tenant, [{ ...fact, validFrom }])
    expect(query.mock.calls.some(([sql]) => sql.startsWith("UPDATE claims"))).toBe(!same)
    expect(query.mock.calls.some(([sql]) => sql.startsWith("INSERT INTO claims"))).toBe(!same)
  }
})

test("a new statement at the same instant gets a new claim", async () => {
  const { tx, query } = projection("active", { ...fact, validFrom: "2019-01-01T00:00:00.000Z" })
  await dualWriteSemanticKernel(tx, tenant, [{ ...fact, statement: "I live in Paris.", validFrom: "2019-01-01T00:00:00Z" }])
  expect(query.mock.calls.some(([sql]) => sql.startsWith("INSERT INTO claims"))).toBe(true)
})

test.each(["2019-01-01T00:00Z", "2019-01-01T00:00:00"])("does not infer an equivalent start from an unsupported timestamp %s", async (validFrom) => {
  expect(MemoryFactValidFromSchema.safeParse(validFrom).success).toBe(false)
  const { tx, query } = projection("active", { ...fact, validFrom: "2019-01-01T00:00:00.000Z" })
  await dualWriteSemanticKernel(tx, tenant, [{ ...fact, validFrom }])
  expect(query.mock.calls.some(([sql]) => sql.startsWith("INSERT INTO claims"))).toBe(true)
})

test("the first typed revision inherits the end only for the same assertion and instant", async () => {
  const bounded = { ...fact, validFrom: "2019-01-01T00:00:00.000Z" }
  const typed: MemoryFactInput = {
    ...bounded, validFrom: "2019-01-01T01:00:00+01:00", predicate: { name: "home", object: "Berlin" },
    modality: "stated", polarity: "positive", explicitness: "explicit",
  }
  const end = "2020-01-01T00:00:00.123456Z"
  for (const [before, after, expected] of [
    [bounded, typed, end],
    [bounded, { ...typed, validFrom: bounded.validFrom }, end],
    [bounded, { ...typed, validFrom: "2019-01-01T00:00:00.000001Z" }, null],
    [bounded, { ...typed, statement: "I live in Paris." }, null],
    [bounded, { ...typed, kind: "event" }, null],
    [{ ...bounded, predicate: { name: "visit" }, modality: "stated", polarity: "positive", explicitness: "explicit" }, typed, null],
  ] as const) {
    const { tx, query } = projection("active", before)
    await dualWriteSemanticKernel(tx, tenant, [after])
    const insert = query.mock.calls.find(([sql]) => sql.startsWith("INSERT INTO claims"))
    expect(insert?.[1]?.[5]).toBe("typed")
    expect(insert?.[1]?.at(-1)).toBe(expected)
    if (expected !== null) expect(insert?.[1]?.[4]).toBe(claimContentHash({ ...typed, validFrom: bounded.validFrom }))
    expect(query.mock.calls.some(([sql]) => sql.startsWith("INSERT INTO claim_links"))).toBe(true)
  }
})
