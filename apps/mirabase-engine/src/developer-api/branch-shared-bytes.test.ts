import { createHash } from "node:crypto"

import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { createMemoryObjectStore } from "../object-store/index.js"
import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { BRANCHES, branchClient, bytesOf, type BranchClient } from "./branch-test-support.js"
import { errorOf, FILE_ENV, fileUrl, FILES, type Json } from "./file-test-support.js"

// A branch keeps the same bytes once, so files of different media types read one stored object, which carries the type
// of the first write. A merge hands that object to main. Every file must stay readable and be served with its own type.

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let branches: BranchClient

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    objectStore: createMemoryObjectStore(), captureOriginStore: "object", engineEnv: FILE_ENV,
    searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
  branches = branchClient(() => app, () => admin.token)
})

afterEach(async () => { await fixture.close() })

/** The first one is stored; the others share its object. */
const FILES_BY_TYPE = [
  ["/r.txt", "text/markdown"],
  ["/x", "text/plain"],
  ["/a.json", "application/json"],
  ["/page.html", "text/html"],
  ["/raw.bin", "application/octet-stream"],
] as const

const CONTENTS = [["empty", Buffer.alloc(0)], ["non-empty", Buffer.from("[1, 2, 3]\n")]] as const

function request(path: string, query: string, init: { readonly method?: string; readonly range?: string } = {}): Promise<Response> {
  return Promise.resolve(app.request(fileUrl(path, query), {
    method: init.method ?? "GET", headers: keyHeaders(admin.token, init.range === undefined ? {} : { range: init.range }),
  }))
}

async function writeAll(branchId: string, bytes: Uint8Array): Promise<void> {
  for (const [path, type] of FILES_BY_TYPE) await branches.write(branchId, path, bytes, { "content-type": type })
}

/** Distinct stored objects behind the rows of a table. */
async function objectsIn(table: "branch_nodes" | "captures"): Promise<readonly string[]> {
  const rows = await fixture.admin.query<{ readonly object_ref: string }>(`SELECT DISTINCT object_ref FROM ${table} WHERE object_ref IS NOT NULL`)
  return rows.rows.map((row) => row.object_ref)
}

/** Full read, range reads and HEAD of every file; `query` selects the branch, or main when empty. */
async function expectReadable(bytes: Buffer, query: string): Promise<void> {
  for (const [path, type] of FILES_BY_TYPE) {
    const whole = await request(path, query)
    expect(whole.status, `${path} ${await whole.clone().text()}`).toBe(200)
    expect(whole.headers.get("content-type"), path).toBe(type)
    expect(whole.headers.get("x-content-type-options"), path).toBe("nosniff")
    expect(whole.headers.get("content-disposition"), path).toMatch(/^attachment;/u)
    expect(whole.headers.get("content-length"), path).toBe(String(bytes.byteLength))
    expect(await bytesOf(whole), path).toEqual(bytes)

    const head = await request(path, query, { method: "HEAD" })
    expect(head.headers.get("content-type"), path).toBe(type)

    const part = await request(path, query, { range: "bytes=1-3" })
    const tail = await request(path, query, { range: "bytes=-2" })
    if (bytes.byteLength === 0) {
      expect(part.status, path).toBe(416)
      // An empty file has no last bytes: the whole of it is the answer.
      expect(tail.status, path).toBe(200)
      expect(await bytesOf(tail), path).toEqual(bytes)
    } else {
      expect(part.status, `${path} ${await part.clone().text()}`).toBe(206)
      expect(part.headers.get("content-range"), path).toBe(`bytes 1-3/${String(bytes.byteLength)}`)
      expect(part.headers.get("content-type"), path).toBe(type)
      expect(await bytesOf(part), path).toEqual(bytes.subarray(1, 4))
      expect(tail.status, path).toBe(206)
      expect(await bytesOf(tail), path).toEqual(bytes.subarray(-2))
    }
  }
}

describe.each(CONTENTS)("%s files with the same bytes and different media types", (_name, bytes) => {
  test("are all readable on the branch and on main after the merge, each with its own Content-Type", async () => {
    const branch = await branches.create("shared")
    await writeAll(branch.id, bytes)
    // The premise: one object for all of them.
    const stored = await objectsIn("branch_nodes")
    expect(stored).toHaveLength(1)
    await expectReadable(bytes, `&branch=${branch.id}`)

    const merged = await branches.merge(branch.id, { message: "shared bytes" })
    expect(merged.status, await merged.clone().text()).toBe(200)
    expect(await objectsIn("captures")).toEqual(stored)
    await expectReadable(bytes, "")
    // Processing reads the same object and must leave the originals readable.
    await processUntilIdle(fixture.engine)
    await expectReadable(bytes, "")
    for (const [path, type] of FILES_BY_TYPE) {
      const signed = await Promise.resolve(app.request(fileUrl(path, "", `${FILES}/content-url`), { headers: keyHeaders(admin.token) }))
      expect(signed.status, `${path} ${await signed.clone().text()}`).toBe(200)
      expect((await signed.json() as Json)["media_type"], path).toBe(type)
    }
  })
})

test("the text view, an edit and a child branch read the shared object too", async () => {
  const bytes = Buffer.from("[1, 2, 3]\n")
  const branch = await branches.create("shared-views")
  await writeAll(branch.id, bytes)
  const text = await request("/x", `&branch=${branch.id}&view=text`)
  expect(await text.json()).toMatchObject({ text: "[1, 2, 3]\n" })
  const edited = await Promise.resolve(app.request(fileUrl("/x", `&branch=${branch.id}`), {
    method: "PATCH", headers: keyHeaders(admin.token), body: JSON.stringify({ edits: [{ old_text: "2", new_text: "5" }] }),
  }))
  expect(edited.status, await edited.clone().text()).toBe(200)
  const own = await request("/x", `&branch=${branch.id}`)
  expect(own.headers.get("content-type")).toBe("text/plain")
  expect((await bytesOf(own)).toString()).toBe("[1, 5, 3]\n")

  const child = await branches.create("shared-child", { from: branch.id })
  const inherited = await request("/a.json", `&branch=${child.id}`)
  expect(inherited.headers.get("content-type")).toBe("application/json")
  expect(await bytesOf(inherited)).toEqual(bytes)
})

test("a file whose bytes an opaque branch object already holds is readable", async () => {
  const bytes = Buffer.from("already here\n")
  const branch = await branches.create("object-first")
  const stored = await Promise.resolve(app.request(`${BRANCHES}/${branch.id}/objects/${createHash("sha256").update(bytes).digest("hex")}`, {
    method: "PUT", headers: keyHeaders(admin.token, { "content-type": "application/octet-stream" }), body: Uint8Array.from(bytes),
  }))
  expect(stored.status).toBe(201)
  await branches.write(branch.id, "/note.md", bytes)
  const read = await request("/note.md", `&branch=${branch.id}`)
  expect(read.status, await read.clone().text()).toBe(200)
  expect(read.headers.get("content-type")).toBe("text/markdown")
  expect(await bytesOf(read)).toEqual(bytes)
})

test("an object whose length is not the recorded one is still refused, whatever its type", async () => {
  const branch = await branches.create("wrong-length")
  await writeAll(branch.id, Buffer.from("[1, 2, 3]\n"))
  await fixture.admin.query("UPDATE branch_nodes SET size_bytes = size_bytes + 1 WHERE branch_id = $1", [branch.id])
  for (const [path] of FILES_BY_TYPE) {
    for (const range of [undefined, "bytes=1-3"]) {
      const refused = await request(path, `&branch=${branch.id}`, range === undefined ? {} : { range })
      expect(refused.status, path).toBe(503)
      expect(await errorOf(refused)).toMatchObject({ code: "original_unavailable" })
    }
  }
})
