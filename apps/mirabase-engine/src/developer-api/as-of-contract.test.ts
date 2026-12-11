import { afterEach, beforeEach, describe, expect, test } from "vitest"

import type { AnswerProvider } from "../adapters/llm.js"
import { AS_OF_CONTRACT_ENV, type AsOfContract } from "./as-of-contract-config.js"
import { errorOf, fileUrl, type Json } from "./file-test-support.js"
import { entryIdOf, openReadWorld, send, type ReadWorld } from "./read-root-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"
import { ok } from "./write-root-test-support.js"

// The contract of reads at a moment, route by route against real
// routes, keys and database. `2026-11` is the default: responses are those of before the contract (no coverage header,
// no `coverage` field, the shared window message, `validation_error` where `2026-12` answers `as_of_not_supported`).
// `2026-12` reports what each layer did and refuses reads that have no state at a moment.
//
// The window boundary is checked at 89 and 91 days on every entrance that has it, and by id (no window) at 91 days.

const DAY_MS = 86_400_000
const echoAnswerer: AnswerProvider = {
  async generateAnswer(_question, contexts) {
    return { kind: "generated", answer: contexts.map((context) => `${context.text} [${context.label ?? ""}]`).join("\n") }
  },
}

type Failure = { readonly status: number; readonly code: string; readonly message?: string; readonly remediation?: Json }

let world: ReadWorld

function daysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString()
}

function q(asOf: string): string {
  return encodeURIComponent(asOf)
}

async function fail(response: Response): Promise<Failure> {
  const error = await errorOf(response)
  return {
    status: response.status, code: String(error["code"]),
    ...(typeof error["message"] === "string" ? { message: error["message"] } : {}),
    ...(error["remediation"] === undefined ? {} : { remediation: error["remediation"] as Json }),
  }
}

async function open(contract: AsOfContract | undefined): Promise<ReadWorld> {
  return openReadWorld({
    answerer: echoAnswerer,
    // Originals in the object store, so `content-url` can sign them.
    captureOriginStore: "object",
    env: { MIRABASE_KNOWLEDGE_MAP: "on", ...(contract === undefined ? {} : { [AS_OF_CONTRACT_ENV]: contract }) },
  })
}

afterEach(async () => { await world.fixture.close() })

describe.each([["unset (2026-11)", undefined], ["2026-11", "2026-11"]] as const)("contract %s: responses as before", (_label, contract) => {
  beforeEach(async () => { world = await open(contract) }, 120_000)

  test("no coverage header or field anywhere; the headers that existed stay", async () => {
    const now = new Date().toISOString()
    const byPath = await send(world, "GET", fileUrl("/team/in.md", `&as_of=${q(now)}`))
    expect(byPath.status).toBe(200)
    expect(byPath.headers.get("mirabase-as-of")).toBe(now)
    expect(byPath.headers.get("mirabase-as-of-coverage")).toBeNull()

    const id = await entryIdOf(world, "/team/in.md")
    const byId = await send(world, "GET", `/v2/entries/${id}/content?as_of=${q(now)}`)
    expect(byId.status).toBe(200)
    expect(byId.headers.get("mirabase-as-of-coverage")).toBeNull()

    const tree = await send(world, "GET", `/v2/spaces/${TREE_SPACE}/tree?as_of=${q(now)}`)
    expect(tree.headers.get("mirabase-as-of-coverage")).toBeNull()
    expect(Object.keys((await ok<{ as_of: Json }>(tree)).as_of).sort()).toEqual(["complete", "time", "unresolved_entries"])

    const memories = await send(world, "GET", `/v2/memories?as_of=${q(now)}`)
    expect(memories.headers.get("mirabase-as-of-coverage")).toBeNull()
    expect(memories.headers.get("mirabase-as-of")).toBeNull()

    for (const [path, body] of [
      ["/v2/retrieval/search", { query: "inside" }],
      ["/v2/retrieval/context", { task: "inside", tier: "fast" }],
      ["/v2/retrieval/answer", { question: "inside", tier: "fast" }],
    ] as const) {
      const response = await send(world, "POST", path, { ...body, as_of: now })
      expect(response.status, path).toBe(200)
      expect(response.headers.get("mirabase-as-of-coverage"), path).toBeNull()
      expect(Object.keys((await ok<{ as_of: Json }>(response)).as_of).sort(), path).toEqual(["not_searchable", "time"])
    }
  })

  test("errors keep their codes and messages", async () => {
    const old = daysAgo(91)
    const shared = /^paths and trash state are on record for 90 days; as_of may not be earlier than .* \(versions of an entry can be read by id for any time\)$/u
    for (const response of [
      await send(world, "GET", fileUrl("/team/in.md", `&as_of=${q(old)}`)),
      await send(world, "GET", `/v2/spaces/${TREE_SPACE}/tree?as_of=${q(old)}`),
      await send(world, "GET", `/v2/memories?as_of=${q(old)}`),
      await send(world, "POST", "/v2/retrieval/search", { query: "inside", as_of: old }),
    ]) {
      const failure = await fail(response)
      expect(failure).toMatchObject({ status: 422, code: "as_of_out_of_range" })
      expect(failure.message).toMatch(shared)
    }
    expect(await fail(await send(world, "GET", `/v2/memories?scope=account&as_of=${q(daysAgo(1))}`)))
      .toMatchObject({ status: 422, code: "validation_error", message: "as_of is not available for account memories" })
    // The knowledge layer answers an unknown parameter, as before.
    expect(await fail(await send(world, "GET", `/v2/spaces/${TREE_SPACE}/knowledge?as_of=${q(daysAgo(1))}`)))
      .toMatchObject({ status: 422, code: "validation_error" })
  })
})

describe("contract 2026-12", () => {
  beforeEach(async () => { world = await open("2026-12") }, 120_000)

  test("every response read at a moment carries the moment and what each layer did", async () => {
    const now = new Date().toISOString()
    const byPath = await send(world, "GET", fileUrl("/team/in.md", `&as_of=${q(now)}`))
    expect(byPath.status).toBe(200)
    expect(byPath.headers.get("mirabase-as-of")).toBe(now)
    expect(byPath.headers.get("mirabase-as-of-coverage")).toBe("files=replay")
    expect(byPath.headers.get("mirabase-path")).toBe("/team/in.md")

    const url = await send(world, "GET", `/v2/spaces/${TREE_SPACE}/files/content-url?path=${q("/team/in.md")}&as_of=${q(now)}`)
    expect(url.status).toBe(200)
    expect(url.headers.get("mirabase-as-of-coverage")).toBe("files=replay")

    const id = await entryIdOf(world, "/team/in.md")
    const byId = await send(world, "GET", `/v2/entries/${id}/content?as_of=${q(now)}`)
    expect(byId.headers.get("mirabase-as-of")).toBe(now)
    expect(byId.headers.get("mirabase-as-of-coverage")).toBe("files=version")
    const byIdUrl = await send(world, "GET", `/v2/entries/${id}/content-url?as_of=${q(now)}`)
    expect(byIdUrl.status).toBe(200)
    expect(byIdUrl.headers.get("mirabase-as-of")).toBe(now)
    expect(byIdUrl.headers.get("mirabase-as-of-coverage")).toBe("files=version")

    const tree = await send(world, "GET", `/v2/spaces/${TREE_SPACE}/tree?as_of=${q(now)}`)
    expect(tree.headers.get("mirabase-as-of")).toBe(now)
    expect(tree.headers.get("mirabase-as-of-coverage")).toBe("files=replay")
    expect((await ok<{ as_of: Json }>(tree)).as_of).toMatchObject({ time: now, complete: true, coverage: { files: "replay" } })

    const list = await send(world, "GET", `/v2/memories?as_of=${q(now)}`)
    expect(list.headers.get("mirabase-as-of")).toBe(now)
    expect(list.headers.get("mirabase-as-of-coverage")).toBe("memories=replay")
    // The list keeps `as_of` a string; the coverage is only in the header.
    expect((await ok<{ as_of: Json }>(list)).as_of).toBe(now)

    const search = await send(world, "POST", "/v2/retrieval/search", { query: "inside", as_of: now })
    expect(search.headers.get("mirabase-as-of-coverage")).toBe("memories=filter;passages=filter")
    expect((await ok<{ as_of: Json }>(search)).as_of).toMatchObject({ time: now, coverage: { memories: "filter", passages: "filter" } })

    const context = await send(world, "POST", "/v2/retrieval/context", { task: "inside", tier: "fast", as_of: now })
    const sections = "memories=filter;passages=filter;memory_view=omitted;knowledge=omitted;changes=omitted;standing=omitted;fresh=omitted"
    expect(context.headers.get("mirabase-as-of-coverage")).toBe(sections)
    expect((await ok<{ as_of: { coverage: Json } }>(context)).as_of.coverage).toEqual({
      memories: "filter", passages: "filter", memory_view: "omitted", knowledge: "omitted", changes: "omitted", standing: "omitted", fresh: "omitted",
    })

    const answer = await send(world, "POST", "/v2/retrieval/answer", { question: "inside", tier: "fast", as_of: now })
    expect(answer.headers.get("mirabase-as-of")).toBe(now)
    expect(answer.headers.get("mirabase-as-of-coverage")).toBe("memories=filter;passages=filter")
    expect((await ok<{ as_of: Json }>(answer)).as_of).toMatchObject({ coverage: { memories: "filter", passages: "filter" } })
  })

  test("a read with no state at a moment is 422 as_of_not_supported with omit_as_of", async () => {
    const t = q(daysAgo(1))
    for (const [path, message] of [
      [`/v2/memories?scope=account&as_of=${t}`, "as_of is not available for account memories"],
      [`/v2/memories/mem_0123456789abcdef?as_of=${t}`, "as_of is not available for account memories"],
      [`/v2/memories?status=forgotten&as_of=${t}`, "as_of is not available with status=forgotten"],
      [`/v2/spaces/${TREE_SPACE}/knowledge?as_of=${t}`, undefined],
      [`/v2/spaces/${TREE_SPACE}/knowledge/items?as_of=${t}`, undefined],
      [`/v2/spaces/${TREE_SPACE}/knowledge/entities?as_of=${t}`, undefined],
    ] as const) {
      const failure = await fail(await send(world, "GET", path))
      expect(failure, path).toMatchObject({ status: 422, code: "as_of_not_supported" })
      if (message !== undefined) expect(failure.message, path).toBe(message)
      expect(failure.remediation, path).toMatchObject({ action: "omit_as_of" })
    }
    // Without `as_of` the knowledge layer answers as usual.
    expect((await send(world, "GET", `/v2/spaces/${TREE_SPACE}/knowledge`)).status).toBe(200)
  })

  test("the window: 89 days is read, 91 days names the layer; a version read by id has no window", async () => {
    const inside = daysAgo(89)
    const outside = daysAgo(91)
    // 89 days: before the fixture's files existed, so each read answers what it answers for an empty past.
    expect((await send(world, "GET", fileUrl("/team/in.md", `&as_of=${q(inside)}`))).status).toBe(404)
    expect((await ok<{ data: Json[] }>(await send(world, "GET", `/v2/spaces/${TREE_SPACE}/tree?as_of=${q(inside)}`))).data).toEqual([])
    expect((await send(world, "GET", `/v2/memories?as_of=${q(inside)}`)).status).toBe(200)
    expect((await send(world, "POST", "/v2/retrieval/search", { query: "inside", as_of: inside })).status).toBe(200)
    expect((await send(world, "POST", "/v2/retrieval/context", { task: "inside", tier: "fast", as_of: inside })).status).toBe(200)

    const layered = (layer: string) => new RegExp(`^${layer} history is on record from \\S+Z; as_of may not be earlier \\(versions of an entry can be read by id for any time\\)$`, "u")
    for (const [response, layer] of [
      [await send(world, "GET", fileUrl("/team/in.md", `&as_of=${q(outside)}`)), "paths and trash state"],
      [await send(world, "GET", `/v2/spaces/${TREE_SPACE}/files/content-url?path=${q("/team/in.md")}&as_of=${q(outside)}`), "paths and trash state"],
      [await send(world, "GET", `/v2/spaces/${TREE_SPACE}/tree?as_of=${q(outside)}`), "paths and trash state"],
      [await send(world, "GET", `/v2/memories?as_of=${q(outside)}`), "memory"],
      [await send(world, "POST", "/v2/retrieval/search", { query: "inside", as_of: outside }), "retrieval"],
      [await send(world, "POST", "/v2/retrieval/context", { task: "inside", tier: "fast", as_of: outside }), "retrieval"],
      [await send(world, "POST", "/v2/retrieval/answer", { question: "inside", tier: "fast", as_of: outside }), "retrieval"],
    ] as const) {
      const failure = await fail(response)
      expect(failure).toMatchObject({ status: 422, code: "as_of_out_of_range", remediation: { action: "choose_time_within_history" } })
      expect(failure.message).toMatch(layered(layer))
    }

    // By id: the entry did not exist 91 days ago, so 404, never `as_of_out_of_range`.
    const id = await entryIdOf(world, "/team/in.md")
    expect(await fail(await send(world, "GET", `/v2/entries/${id}/content?as_of=${q(outside)}`))).toMatchObject({ status: 404 })
  })

  test("conflicts and malformed moments are refused as before", async () => {
    const now = q(new Date().toISOString())
    expect(await fail(await send(world, "GET", fileUrl("/team/in.md", `&as_of=${now}&version=x`)))).toMatchObject({ status: 422, code: "validation_error" })
    expect(await fail(await send(world, "GET", "/v2/memories?as_of=last-week"))).toMatchObject({ status: 422, code: "validation_error" })
    expect(await fail(await send(world, "GET", `/v2/memories?as_of=${q(new Date(Date.now() + 3_600_000).toISOString())}`)))
      .toMatchObject({ status: 422, code: "as_of_out_of_range", message: "as_of is in the future; omit it to read the present" })
  })
})
