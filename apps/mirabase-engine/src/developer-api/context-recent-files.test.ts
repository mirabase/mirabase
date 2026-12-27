import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest"

import { DeveloperContextResponseSchema, type DeveloperContextResponse } from "../cloud-api/resources/developer-retrieval-contract.js"
import { processUntilIdle } from "../ingest.js"
import { PlannerCache } from "../recall/context-router/planner.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { FILE_ENV, fileClient } from "./file-test-support.js"

// Where files saved in the last days stand in a pack. Real routes and a real database; the reranker is a stub that can
// return no scores, as a deployment without a reranker does. The profile keeps few candidates per branch, so the small
// library behaves like a large one: a new file is no candidate of the whole question, only of one of its clauses.

const ENV = { ...FILE_ENV, MIRABASE_RETRIEVAL_PROFILES: JSON.stringify({ profiles: { narrow: { tier: "standard", candidates_per_branch: 4 } } }) }
const LEASE = "Quokka warehouse lease. The Quokka warehouse lease was signed for five years. The total rent amount of the Quokka warehouse lease is 48,200."
const PLACES = ["Aveiro", "Bergen", "Cadiz", "Dover", "Evora", "Faro", "Ghent", "Hamar"] as const
const OLD = Object.fromEntries(PLACES.map((place, index) =>
  [`/leases/${place}.md`, `Quokka warehouse lease annex for ${place}. The lease covers the warehouse yard in ${place} and its gate number ${String(index + 1)}.`]))
// Say how much the rent is, like any lease, and nothing about the lease the question names. Three and the right file fill
// the four places of the clause "what is the total rent amount?", so that clause always finds all of them.
const NEW = Object.fromEntries(["Imola", "Jena", "Kiruna"].map((place, index) =>
  [`/new/${place}.md`, `Total rent amount: ${String(index + 1)}1,000 in ${place}.`]))
const QUESTION = "For the Quokka warehouse lease annex, what is the total rent amount?"

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let token: string
/** What the reranker says about a passage; undefined: it returns no scores. */
let score: ((text: string) => number) | undefined
/** The call for the whole question returns no scores, as when it runs out of time. */
let unscoredWhole = false
/** The source the planner names for each need; undefined: no planner is configured. */
let plannedSource: "knowledge" | "changes" | undefined

beforeAll(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    engineOverrides: {
      contextPlanner: {
        get configured() { return plannedSource !== undefined },
        tiers: new Set(["standard"] as const), timeoutMs: 5_000, model: "context-recent-files", cache: new PlannerCache(0),
        plan: async () => ({
          kind: "generated",
          json: JSON.stringify({ kind: "lookup", needs: ["Quokka warehouse lease annex", "total rent amount"].map((q) => ({ q, src: [plannedSource] })) }),
        }),
      },
      reranker: {
        model: "context-recent-files",
        async rerank(query, candidates) {
          const judge = score
          if (judge === undefined || (unscoredWhole && query === QUESTION)) return candidates.map(({ index }) => ({ index }))
          return candidates.map(({ index, text }) => ({ index, score: judge(text) })).toSorted((left, right) => right.score - left.score)
        },
      },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  token = (await fixture.seedKey({ principalId: "principal-alice" })).token
  app = fixture.appWithEnv(ENV)
  const files = fileClient(app, () => token)
  for (const [path, text] of Object.entries({ "/leases/quokka.md": LEASE, ...OLD })) await files.write(path, text)
  while (await processUntilIdle(fixture.engine) > 0) { /* until nothing is left */ }
  await fixture.admin.query("UPDATE space_change_events SET created_at = created_at - interval '30 days'")
  for (const [path, text] of Object.entries(NEW)) await files.write(path, text)
  while (await processUntilIdle(fixture.engine) > 0) { /* until nothing is left */ }
}, 240_000)

afterAll(async () => { await fixture.close() })
beforeEach(() => {
  score = undefined
  unscoredWhole = false
  plannedSource = undefined
})

async function context(task: string, body: Readonly<Record<string, unknown>> = {}): Promise<DeveloperContextResponse> {
  const response = await app.request("/v2/retrieval/context", { method: "POST", headers: keyHeaders(token), body: JSON.stringify({ task, profile: "narrow", ...body }) })
  expect(response.status, await response.clone().text()).toBe(200)
  return DeveloperContextResponseSchema.parse(await response.json())
}
const paths = (result: DeveloperContextResponse): readonly string[] => result.items.flatMap((item) => item.path ?? [])
const isNew = (path: string): boolean => path.startsWith("/new/")

describe("without rerank scores", () => {
  test("a file saved in the last days does not come before what answers the question", async () => {
    const pack = await context(QUESTION)
    expect(paths(pack)[0]).toBe("/leases/quokka.md")
    expect(paths(pack).filter(isNew)).toEqual([])
    // Still reported: the source had candidates, and left them out as unrelated.
    expect(pack.route.sources.find((entry) => entry.source === "changes")).toMatchObject({ picked: 0, why: "below_relevance_floor" })
  })

  test("a new file that the question itself finds keeps its place", async () => {
    const pack = await context("What is the total rent amount in Kiruna?")
    expect(paths(pack)[0]).toBe("/new/Kiruna.md")
  })

  test.each(["What changed recently?", "What's new?", "Which files were added last week?", "最近改了什么？", "新增了哪些文件？",
    "What did Bob change?", "Is there anything new about it?", "添加了哪些文件？", "昨晚写了什么内容？", "變更了什麼內容？"])(
    "a question that also asks %s still gets the new files first", async (asked) => {
      expect(isNew(paths(await context(`${QUESTION} ${asked}`))[0] ?? "")).toBe(true)
    })

  test.each(["How often are software updates released?", "合同更新频率是多少？"])("one that also asks %s does not", async (asked) => {
    expect(paths(await context(`${QUESTION} ${asked}`))[0]).toBe("/leases/quokka.md")
  })

  test("an audit still gets the new files first", async () => {
    expect(isNew(paths(await context(QUESTION, { purpose: "audit" }))[0] ?? "")).toBe(true)
  })
})

describe("without rerank scores, with a planner", () => {
  test("a plan that looks in the documents leaves a new file in its rank", async () => {
    plannedSource = "knowledge"
    const pack = await context(QUESTION)
    expect(pack.route.rules_fired).toContain("purpose:planned:task")
    expect(paths(pack)[0]).toBe("/leases/quokka.md")
  })

  test("a plan that asks for the changed files gets the new files first, in whatever language the task is", async () => {
    plannedSource = "changes"
    expect(isNew(paths(await context(QUESTION))[0] ?? "")).toBe(true)
  })
})

describe("with rerank scores", () => {
  test("a new file the scores support comes in, by its score", async () => {
    score = (passage) => passage.includes("Jena") ? 0.8 : passage.includes("48,200") ? 0.9 : 0.02
    const pack = await context(QUESTION)
    expect(paths(pack).slice(0, 2)).toEqual(["/leases/quokka.md", "/new/Jena.md"])
  })

  test("the whole question unscored and a clause scored: a new file has the clause's score, not a full one", async () => {
    unscoredWhole = true
    score = (passage) => passage.includes("48,200") ? 0.9 : passage.includes("Jena") ? 0.4 : 0.02
    const pack = await context(QUESTION)
    expect(paths(pack).slice(0, 2)).toEqual(["/leases/quokka.md", "/new/Jena.md"])
  })
})
