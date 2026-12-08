import { resolveRecallPolicy } from "@mirabase/retrieval-policy"
import { afterEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { processUntilIdle } from "../ingest.js"
import { clearReferenceCentersForTests } from "../recall/applicable-memory-read.js"
import { clearQueryEmbeddingCache, queryEmbedWaitMs } from "../recall/query-embedding-cache.js"
import { collectCloudCandidates } from "../recall/retrieval-candidates.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// A slow query embedding (`MIRABASE_QUERY_EMBED_WAIT_MS`): an embedder busy with an import, or a model on the CPU, may
// take longer than the whole retrieval deadline to embed one question. With the wait set, retrieval goes on with the
// lexical branch and says so (`partial: true`) instead of answering 504; unset, nothing changes. Separately, a search
// that does pass its deadline stops its work, so the caller's slot is not held until the embedder answers.

const QUESTION = "蓝莓协议什么时候发布"

let fixture: ApiKeyFixture | undefined
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
/** Query embeddings the retrieval asked for; each stays pending until released or aborted. */
let stalled: { readonly text: string; readonly signal: AbortSignal | undefined; readonly release: () => void }[] = []
let stall = false

async function start(env: Readonly<Record<string, string>>): Promise<ApiKeyFixture> {
  clearQueryEmbeddingCache()
  clearReferenceCentersForTests()
  stalled = []
  stall = false
  const hash = createHashEmbedder()
  const engineEnv = { ...FILE_ENV, ...env }
  const created = await createApiKeyFixture({
    engineEnv, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    engineOverrides: {
      embedder: {
        model: hash.model,
        async embed(texts, kind, signal) {
          if (kind === "query" && stall && texts.length === 1) {
            await new Promise<void>((resolve, reject) => {
              stalled.push({ text: texts[0] ?? "", signal, release: resolve })
              signal?.addEventListener("abort", () => reject(signal.reason instanceof Error ? signal.reason : new Error("aborted")), { once: true })
            })
          }
          return hash.embed(texts, kind, signal)
        },
      },
    },
  })
  fixture = created
  await created.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await created.seedKey({ principalId: "principal-alice" })
  app = created.appWithEnv(engineEnv)
  await fileClient(app, () => admin.token).write("/notes/plan.md", "蓝莓协议定在周五发布，负责人是小林。\n")
  await processUntilIdle(created.engine)
  return created
}

afterEach(async () => {
  for (const pending of stalled) pending.release()
  clearQueryEmbeddingCache()
  await fixture?.close()
  fixture = undefined
})

type SearchBody = { readonly data: readonly { readonly text: string }[]; readonly partial: boolean }

async function post(route: string, body: unknown): Promise<Response> {
  return app.request(route, { method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify(body) })
}

test("the setting is an integer from 100 to 120000 milliseconds; anything else is unset", () => {
  expect(queryEmbedWaitMs({})).toBeUndefined()
  expect(queryEmbedWaitMs({ MIRABASE_QUERY_EMBED_WAIT_MS: " 2500 " })).toBe(2500)
  for (const raw of ["", "0", "99", "120001", "1.5", "soon", "-1"]) {
    expect(queryEmbedWaitMs({ MIRABASE_QUERY_EMBED_WAIT_MS: raw }), raw).toBeUndefined()
  }
})

test("search answers from the lexical branch, marked partial, when the embedding takes longer than the wait", async () => {
  await start({ MIRABASE_QUERY_EMBED_WAIT_MS: "150" })
  stall = true
  const startedAt = Date.now()
  const response = await post("/v2/retrieval/search", { query: QUESTION })
  expect(response.status, await response.clone().text()).toBe(200)
  const body = await response.json() as SearchBody
  expect(body.partial).toBe(true)
  expect(body.data.some((hit) => hit.text.includes("蓝莓协议"))).toBe(true)
  // Well inside the 5 s search deadline: the wait, not the deadline, ended it.
  expect(Date.now() - startedAt).toBeLessThan(3000)
  // The embedding request is left to finish: its vector serves the retry from the cache.
  expect(stalled.map((pending) => pending.text)).toEqual([QUESTION])
  expect(stalled[0]?.signal?.aborted ?? false).toBe(false)

  stall = false
  for (const pending of stalled) pending.release()
  await new Promise((resolve) => setTimeout(resolve, 50))
  // Answered from the cache: nothing new was asked of the embedder.
  stall = true
  const retried = await post("/v2/retrieval/search", { query: QUESTION })
  expect(retried.status).toBe(200)
  expect(stalled).toHaveLength(1)
}, 60_000)

test("the candidates are marked degraded only when the embedding was given up on", async () => {
  const { engine } = await start({ MIRABASE_QUERY_EMBED_WAIT_MS: "150" })
  const collect = (query: string) => collectCloudCandidates({
    engine, traceId: "trc_wait", query,
    policy: resolveRecallPolicy({ profile: "knowledge" }, {}),
    filter: { tenant: "tenant-acme", tiers: ["knowledge"], libraries: { ids: [TREE_SPACE], includeUncollected: false } },
    sharedQueryEmbedding: { partition: "tenant-acme" },
  })
  expect((await collect("负责人是谁")).degraded).toBe(false)
  stall = true
  const slow = await collect(QUESTION)
  expect(slow.degraded).toBe(true)
  expect(slow.hits.length).toBeGreaterThan(0)
  expect(slow.vectorCount).toBe(0)
}, 60_000)

test("the context pack is built the same way", async () => {
  await start({ MIRABASE_QUERY_EMBED_WAIT_MS: "150" })
  stall = true
  const response = await post("/v2/retrieval/context", { task: QUESTION })
  expect(response.status, await response.clone().text()).toBe(200)
  const pack = await response.json() as { readonly items: readonly { readonly text: string }[] }
  expect(pack.items.some((item) => item.text.includes("蓝莓协议"))).toBe(true)
}, 60_000)

test("unset, retrieval waits for the embedding as before", async () => {
  await start({})
  stall = true
  let settled = false
  const pending = post("/v2/retrieval/search", { query: QUESTION }).then((response) => { settled = true; return response })
  await new Promise((resolve) => setTimeout(resolve, 600))
  expect(settled).toBe(false)
  stall = false
  for (const waiting of stalled) waiting.release()
  const response = await pending
  expect(response.status, await response.clone().text()).toBe(200)
}, 60_000)

test("a search that passes its deadline stops the embedding it was waiting for", async () => {
  await start({})
  stall = true
  const response = await post("/v2/retrieval/search", { query: QUESTION })
  expect(response.status).toBe(504)
  expect(((await response.json()) as { error: { code: string } }).error.code).toBe("deadline_exceeded")
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(stalled.length).toBeGreaterThan(0)
  expect(stalled.every((pending) => pending.signal?.aborted === true)).toBe(true)
}, 60_000)
