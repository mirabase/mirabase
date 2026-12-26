import { afterEach, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { prepareQdrantCollections } from "../search-projection/qdrant/startup.js"
import { dropTestCollection, requireTestQdrant, TEST_QDRANT_URL, testCollectionName } from "../testing/qdrant-test-config.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// A question that names a file by the name it was given last, asked against a real vector index of each kind. The file's
// own text does not say its name, and many other files answer the rest of the question better.

const TEXT = "双方约定的合同金额为 7,853,479 元，含税。\n"
const COLLECTIONS = { MIRABASE_QDRANT_COLLECTION: testCollectionName("rename"), MIRABASE_QDRANT_CENTROID_COLLECTION: testCollectionName("rename-centroid") }
const STORES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  pg: { MIRABASE_SEARCH_PROJECTION_STORE: "pg", MIRABASE_PG_DENSE_SEARCH: "on" },
  qdrant: { MIRABASE_SEARCH_PROJECTION_STORE: "qdrant", MIRABASE_QDRANT_URL: TEST_QDRANT_URL, ...COLLECTIONS },
}

let fixture: ApiKeyFixture
let cleanUp: () => Promise<void> = async () => {}

afterEach(async () => {
  await fixture.close()
  await cleanUp()
})

test.each(Object.keys(STORES))("a question with the new name finds a renamed or moved file at once, with the %s vector index", async (store) => {
  if (store === "qdrant") {
    const transport = await requireTestQdrant()
    cleanUp = async () => { for (const name of Object.values(COLLECTIONS)) await dropTestCollection(transport, name) }
  }
  const env = { ...FILE_ENV, ...STORES[store], MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY: "off", MIRABASE_EMBEDDING: "hash", MIRABASE_RERANK: "none" }
  fixture = await createApiKeyFixture({ engineEnv: env })
  await prepareQdrantCollections(fixture.engine)
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  const admin = await fixture.seedKey({ principalId: "principal-alice" })
  const app = fixture.appWithEnv(env)
  const files = fileClient(app, () => admin.token)
  const call = async (path: string, body: Json): Promise<Json> => {
    const response = await app.request(path, { method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify(body) })
    const text = await response.text()
    expect(response.ok, text).toBe(true)
    return JSON.parse(text) as Json
  }
  const process = async (): Promise<void> => {
    while (await processUntilIdle(fixture.engine) > 0) { /* Follow-up jobs are queued with a delay of zero. */ }
  }
  const move = (from: string, to: string): Promise<Json> =>
    call(`/v2/spaces/${TREE_SPACE}/tree/operations`, { operations: [{ op: "move", from, to }] })
  /** Place of the file in the context answer to a question that names it, from 1; undefined when it is not there. */
  const place = async (name: string, amount = "7,853,479"): Promise<number | undefined> => {
    const answer = await call("/v2/retrieval/context", { task: `《${name}》里写的合同金额是多少？` })
    const index = (answer["items"] as readonly Json[]).findIndex((item) => String(item["text"]).includes(amount))
    return index < 0 ? undefined : index + 1
  }

  for (let index = 0; index < 40; index += 1) {
    await files.write(`/合同/${index}.md`, `# 第 ${index} 号采购合同\n\n第 ${index} 号采购合同的合同金额为 ${2_000_003 + 7_919 * index} 元，含税。\n`)
  }
  await files.write("/资料/松鼠档案.md", TEXT)
  await process()
  expect(await place("松鼠档案")).toBe(1)
  expect(await place("麒麟手册")).not.toBe(1)

  await move("/资料/松鼠档案.md", "/资料/麒麟手册.md")
  // Before the background job stores the new vectors, and after it.
  expect(await place("麒麟手册")).toBe(1)
  expect(await place("松鼠档案")).not.toBe(1)
  await process()
  expect(await place("麒麟手册")).toBe(1)
  expect(await place("松鼠档案")).not.toBe(1)

  await move("/资料/麒麟手册.md", "/归档/2024/凤凰名册.md")
  expect(await place("凤凰名册")).toBe(1)
  await process()
  expect(await place("凤凰名册")).toBe(1)
  expect(await place("麒麟手册")).not.toBe(1)

  // A folder above it moves: the file keeps its name and is still found by it.
  await move("/归档", "/旧档")
  expect(await place("凤凰名册")).toBe(1)

  // Renamed before its first processing: the name it was written under never comes back. Until then the file comes first
  // for any question that shares words with it, so the old name must do no more than a name it never had.
  await files.write("/资料/海豚清单.md", TEXT.replace("7,853,479", "6,421,357"))
  await move("/资料/海豚清单.md", "/资料/孔雀目录.md")
  expect(await place("孔雀目录", "6,421,357")).toBe(1)
  expect(await place("海豚清单", "6,421,357")).toBe(await place("骆驼笔记", "6,421,357"))
  await process()
  expect(await place("孔雀目录", "6,421,357")).toBe(1)
  expect(await place("海豚清单", "6,421,357")).not.toBe(1)
}, 300_000)
