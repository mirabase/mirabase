import { afterEach, beforeEach, describe, expect, test } from "vitest"

import type { AnswerContext, AnswerProviderOptions } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, type FileClient } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// `Prefer: citations=source` through real routes, a real key and a real database: `f1` a file passage, `m1` a memory.
// Clients released before it send no such header and must notice nothing.

const SEARCH = "/v2/retrieval/search"
const CONTEXT = "/v2/retrieval/context"
const ANSWER = "/v2/retrieval/answer"
const SOURCE = { prefer: "citations=source" }

/** What 0.11.x accepts as an id, and what its clients take out of a reply before they store it. */
const OLD_ID = /^c[1-9][0-9]*$/u
const OLD_MARKS = /(?<![ \t])[ \t]*(?<![\p{L}\p{N}_\]])((?:\[\s*c\d+(?:\s*[,;]\s*c\d+)*\s*\])+)/gu

type Item = { readonly citation_id: string; readonly entry_id: string; readonly source?: string; readonly text: string; readonly path?: string }
type Pack = {
  readonly pack_id: string
  readonly items: readonly Item[]
  readonly tokens_used: number
  readonly rendered?: { readonly text: string; readonly tokens?: number }
  readonly memory_view?: { readonly sections: readonly unknown[] }
}
type AnswerBody = { readonly status: string; readonly answer: string; readonly pack_id: string; readonly citations: readonly Item[]; readonly evidence?: readonly Item[] }

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient
let calls: { readonly contexts: readonly AnswerContext[]; readonly options: AnswerProviderOptions | undefined }[]
let reply: (contexts: readonly AnswerContext[]) => readonly string[]

beforeEach(async () => {
  calls = []
  reply = (contexts) => ["预算是三百万 [", `${contexts[0]?.label ?? "c9"}]。`]
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    answerer: {
      async generateAnswer(_question, contexts, onDelta, _history, _page, _signal, options) {
        calls.push({ contexts, options })
        const pieces = reply(contexts)
        for (const piece of pieces) onDelta?.(piece)
        return { kind: "generated", answer: pieces.join("") }
      },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
  files = fileClient(app, () => admin.token)
  // The second file says `[f1]`, `[k1]` and `[m9]` itself: they are its text, so no item of ours gets one of them.
  await files.write("/notes/budget.md", "预算方案甲：预算是三百万。\n")
  await files.write("/notes/quoted.md", "预算方案乙引用了别处的记号：[f1] 三亿，[k1] 四亿，[m9] 五亿，[c1] 六亿。\n")
  await processUntilIdle(fixture.engine)
}, 120_000)

afterEach(async () => { await fixture.close() })

function post(path: string, body: unknown, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return Promise.resolve(app.request(path, { method: "POST", headers: keyHeaders(admin.token, headers), body: JSON.stringify(body) }))
}

async function ok<T>(response: Promise<Response>): Promise<{ readonly body: T; readonly headers: Headers }> {
  const settled = await response
  expect(settled.status, await settled.clone().text()).toBeLessThan(300)
  return { body: await settled.json() as T, headers: settled.headers }
}

async function remember(text: string): Promise<void> {
  await ok(post("/v2/memories", { scope: "project", space_id: TREE_SPACE, kind: "preference", text }))
  await processUntilIdle(fixture.engine)
}

const pack = (headers: Readonly<Record<string, string>> = {}, body: Readonly<Record<string, unknown>> = {}) =>
  ok<Pack>(post(CONTEXT, { task: "预算方案", tier: "fast", render: "compact", ...body }, headers))

function feedback(packId: string, used: readonly string[]): Promise<Response> {
  return post(`${CONTEXT}/${packId}/feedback`, { used_citation_ids: used })
}

async function reported(packId: string): Promise<readonly string[]> {
  return (await fixture.admin.query<{ readonly used_citation_ids: readonly string[] }>(
    "SELECT used_citation_ids FROM context_pack_feedback WHERE pack_id = $1", [packId])).rows[0]?.used_citation_ids ?? []
}

const ids = (items: readonly Item[]): readonly string[] => items.map((item) => item.citation_id)

describe("a client released before 0.12.0", () => {
  test("gets c1, c2 everywhere, in fields and in text, and is told the form is deprecated", async () => {
    await remember("预算方案按季度汇报")
    const search = await ok<{ readonly data: readonly Item[] }>(post(SEARCH, { query: "预算方案", include: ["memory"] }))
    const context = await pack()
    const answer = await ok<AnswerBody>(post(ANSWER, { question: "预算方案是多少？", tier: "fast", include: ["evidence"] }))
    for (const [name, response, items] of [
      ["search", search, search.body.data], ["context", context, context.body.items], ["answer", answer, answer.body.citations], ["evidence", answer, answer.body.evidence ?? []],
    ] as const) {
      expect(items.length, name).toBeGreaterThan(0)
      for (const id of ids(items)) expect(id, name).toMatch(OLD_ID)
      expect(response.headers.get("deprecation"), name).toMatch(/^@\d+$/u)
      expect(Date.parse(response.headers.get("sunset") ?? ""), name).toBeGreaterThan(0)
      expect(response.headers.get("preference-applied"), name).toBeNull()
    }
    expect(context.body.rendered?.text.split("\n", 1)[0]).toContain("such as [c1].")
    // Its own mark stripper still finds every mark of the answer.
    expect(answer.body.answer.replaceAll(OLD_MARKS, "")).not.toContain("[")
    expect(calls[0]?.options?.citationForm).toBeUndefined()
  })

  test("the same pack in both forms: same items, same order, same size, other labels", async () => {
    await remember("预算方案按季度汇报")
    const old = (await pack()).body
    const named = (await pack(SOURCE)).body
    const bare = (items: readonly Item[]) => items.map(({ citation_id: _id, ...item }) => item)
    expect(bare(named.items)).toEqual(bare(old.items))
    expect(named.tokens_used).toBe(old.tokens_used)
    expect(new Set(ids(named.items)).size).toBe(named.items.length)
    expect(named.rendered?.text).not.toBe(old.rendered?.text)
  })
})

describe("labels by source", () => {
  test("search: a passage is f, a memory is m, each counted in rank order, and the header is confirmed", async () => {
    await remember("预算方案按季度汇报")
    const { body, headers } = await ok<{ readonly data: readonly Item[] }>(post(SEARCH, { query: "预算方案", include: ["memory"] }, SOURCE))
    const [passages, memories] = [body.data.filter((hit) => hit.path?.startsWith("/notes/") === true), body.data.filter((hit) => hit.text.includes("按季度汇报"))]
    expect(ids(passages)).toEqual(["f2", "f3"])
    expect(ids(memories)).toEqual(["m1"])
    expect(headers.get("preference-applied")).toBe("citations=source")
    expect(headers.get("deprecation")).toBeNull()
  })

  test("context: the lines of the memory view are m1 and on, and every label in the text names one thing", async () => {
    await remember("预算方案按季度汇报")
    const { body } = await pack(SOURCE, { purpose: "task" })
    expect(body.memory_view?.sections).toHaveLength(1)
    const files = body.items.filter((item) => item.path?.startsWith("/notes/") === true)
    expect(ids(files)).toEqual(files.map((_, index) => `f${String(index + 2)}`))
    const shown = [...(body.rendered?.text ?? "").matchAll(/^(?:- )?\[([a-z]\d+)\] /gmu)].map((match) => match[1])
    expect(shown).toEqual(["m1", ...ids(body.items)])
    expect(new Set(shown).size).toBe(shown.length)
  })

  test("answer: text copied from a file stays, in parentheses, and is no citation; a label nobody wrote goes", async () => {
    // The model copies the marks of `/notes/quoted.md` into its reply and makes up `[k7]`.
    reply = (contexts) => [`预算是三百万 [${contexts[0]?.label ?? ""}]，`, "也有人写 [f1] 三亿、[k", "1] 四亿、五亿 [m9] 和六亿 [c1][k7]。"]
    const { body, headers } = await ok<AnswerBody>(post(ANSWER, { question: "预算方案是多少？", tier: "fast" }, SOURCE))
    expect(calls[0]?.contexts.map((context) => context.label)).toEqual(calls[0]?.contexts.map((_, index) => `f${String(index + 2)}`))
    expect(calls[0]?.options?.citationForm).toBe("source")
    expect(body.answer).toBe("预算是三百万 [f2]，也有人写 (f1) 三亿、(k1) 四亿、五亿 (m9) 和六亿。")
    expect(ids(body.citations)).toEqual(["f2"])
    expect(headers.get("preference-applied")).toBe("citations=source")
  })

  test("a streamed answer: a label cut in two arrives whole, a stray one never arrives", async () => {
    reply = () => ["预算是三百万 [", "f2", "]，也有人写四亿 [", "k7", "] 和五亿 [m", "9]。"]
    const response = await post(ANSWER, { question: "预算方案是多少？", tier: "fast", stream: true }, SOURCE)
    expect(response.headers.get("preference-applied")).toBe("citations=source")
    const events = (await response.text()).split("\n\n").filter((frame) => frame.includes("event: "))
    const data = (name: string) => events.filter((frame) => frame.includes(`event: ${name}\n`)).map((frame) => JSON.parse(/^data: (.*)$/mu.exec(frame)?.[1] ?? "null") as Record<string, unknown>)
    const deltas = data("delta").map((event) => String(event["text"]))
    expect(deltas.join("")).toBe("预算是三百万 [f2]，也有人写四亿 和五亿 (m9)。")
    expect(deltas.filter((delta) => /\[(?!f2\])/u.test(delta))).toEqual([])
    expect((data("final")[0] as unknown as AnswerBody).answer).toBe(deltas.join(""))
  })

  test("units, keys and file names of the user's own are not lost, whoever said them: the file, the question or an earlier turn", async () => {
    await files.write("/notes/room.md", "机房面积 [m2] 为 45，风量 [m3] 为 9，按 [f5] 刷新，安装 setup[x64].exe。\n")
    await processUntilIdle(fixture.engine)
    reply = (contexts) => {
      const room = contexts.find((context) => context.text.includes("机房面积"))?.label ?? ""
      return [`面积 [m2] 为 45，风量 [m3] 为 9，按 [f5] 刷新，安装 setup[x64].exe，见 [k8] 与 [k9]，[${room}]。`]
    }
    const { body } = await ok<AnswerBody>(post(ANSWER, {
      question: "机房面积是多少？[k8] 是什么？", tier: "fast", history: [{ role: "user", content: "先看 [k9]" }, { role: "assistant", content: "好的 [f1]。" }],
    }, SOURCE))
    const [cited] = body.citations
    expect(cited?.path).toBe("/notes/room.md")
    expect(body.answer).toBe(`面积 (m2) 为 45，风量 (m3) 为 9，按 (f5) 刷新，安装 setup[x64].exe，见 (k8) 与 (k9)，[${cited?.citation_id ?? ""}]。`)
  })

  test("explain: each sentence names the citations it carries, in the ids of the answer", async () => {
    reply = (contexts) => [`预算是三百万。[${contexts[0]?.label ?? ""}] 另有一份写四亿。[${contexts[1]?.label ?? ""}]`]
    const { body } = await ok<AnswerBody & { readonly explain: { readonly sentences: readonly { readonly citation_ids: readonly string[] }[] } }>(
      post(ANSWER, { question: "预算方案是多少？", tier: "fast", explain: true }, SOURCE))
    expect(body.explain.sentences.map((sentence) => sentence.citation_ids)).toEqual([["f2"], ["f3"]])
  })

  test("a repeat with the same Idempotency-Key returns the stored answer, and the headers name the form it has", async () => {
    const key = { "idempotency-key": "same-question" }
    const first = await ok<AnswerBody>(post(ANSWER, { question: "预算方案是多少？", tier: "fast" }, key))
    expect(ids(first.body.citations)).toEqual(["c1"])
    // The client was upgraded in between and asks for the new form.
    const again = await ok<AnswerBody>(post(ANSWER, { question: "预算方案是多少？", tier: "fast" }, { ...key, ...SOURCE }))
    expect(calls).toHaveLength(1)
    expect(again.body.answer).toBe(first.body.answer)
    expect(ids(again.body.citations)).toEqual(["c1"])
    expect(again.headers.get("preference-applied")).toBeNull()
    expect(again.headers.get("deprecation")).not.toBeNull()
  })
})

describe("feedback takes both forms", () => {
  test("a pack by source: its ids, or the c<n> of the position, count one item once; lines of its memory view are accepted", async () => {
    await remember("预算方案按季度汇报")
    const { body } = await pack(SOURCE, { purpose: "task" })
    const [first, second] = body.items
    if (first === undefined || second === undefined) throw new Error("need two items")
    expect((await feedback(body.pack_id, [first.citation_id])).status).toBe(204)
    expect((await feedback(body.pack_id, ["c1", "c2"])).status).toBe(204)
    expect(await reported(body.pack_id)).toEqual([first.citation_id, second.citation_id])
    expect((await feedback(body.pack_id, ["m1"])).status).toBe(204)
    for (const unknown of ["m2", "k1", "x1", "f99", "c99"]) {
      const response = await feedback(body.pack_id, [first.citation_id, unknown])
      expect(response.status, unknown).toBe(422)
      expect(await response.json(), unknown).toMatchObject({ error: { code: "unknown_citation", field: "used_citation_ids[1]" } })
    }
  })

  test("a pack handed out before: its c ids are accepted, and no other letter is", async () => {
    const { body } = await pack()
    expect((await feedback(body.pack_id, ids(body.items))).status).toBe(204)
    expect(await reported(body.pack_id)).toEqual(ids(body.items))
    expect((await feedback(body.pack_id, ["f1"])).status).toBe(422)
    expect((await feedback(body.pack_id, ["m1"])).status).toBe(422)
  })
})
