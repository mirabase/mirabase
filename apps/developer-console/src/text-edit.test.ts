import assert from "node:assert/strict"
import { test } from "node:test"

import {
  NotEditableError, TEXT_EDIT_MAX_BYTES, decodeText, encodeText, isConflict, isEditable, isTextType, newFileType, openText, saveText,
} from "./text-edit.ts"
import type { Transport } from "./upload.ts"

const bytes = (text: string) => new TextEncoder().encode(text)

test("isTextType / isEditable: text, markup and data types up to 1 MiB", () => {
  for (const type of ["text/markdown", "text/plain; charset=utf-8", "application/json", "image/svg+xml", "application/yaml"]) assert.equal(isTextType(type), true, type)
  for (const type of ["application/pdf", "image/png", "application/octet-stream", ""]) assert.equal(isTextType(type), false, type)
  assert.equal(isEditable({ media_type: "text/markdown", size: TEXT_EDIT_MAX_BYTES }), true)
  assert.equal(isEditable({ media_type: "text/markdown", size: TEXT_EDIT_MAX_BYTES + 1 }), false)
  assert.equal(isEditable({ media_type: "application/pdf", size: 10 }), false)
})

test("decodeText keeps line endings and a byte-order mark; encodeText writes them back byte for byte", () => {
  for (const source of ["# a\nb\n", "a\r\nb\r\n", "﻿title\nbody", "no newline", ""]) {
    const decoded = decodeText(bytes(source))
    assert.equal(typeof decoded, "object", JSON.stringify(source))
    if (typeof decoded === "string") continue
    assert.ok(!decoded.text.includes("\r"))
    assert.deepEqual(encodeText(decoded.text, decoded.eol, decoded.bom), bytes(source))
  }
  const crlf = decodeText(bytes("a\r\nb"))
  assert.ok(typeof crlf !== "string")
  assert.deepEqual(encodeText("a\nb\nc", crlf.eol, crlf.bom), bytes("a\r\nb\r\nc"))
})

test("decodeText refuses what it cannot keep intact", () => {
  assert.equal(decodeText(new Uint8Array([0xff, 0xfe, 0x00])), "not_text")
  assert.equal(decodeText(bytes("a\r\nb\nc")), "mixed_line_endings")
  assert.equal(decodeText(bytes("a\rb")), "mixed_line_endings")
})

test("newFileType by name", () => {
  assert.equal(newFileType("a.md"), "text/markdown")
  assert.equal(newFileType("A.JSON"), "application/json")
  assert.equal(newFileType("a.csv"), "text/csv")
  assert.equal(newFileType("a.txt"), "text/plain")
})

type Seen = { readonly method: string; readonly url: string; readonly headers: Record<string, string>; readonly body?: Uint8Array }

function engine(handler: (seen: Seen) => Response): { transport: Transport; seen: Seen[] } {
  const seen: Seen[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value })
    const item = { method: (init?.method ?? "GET").toUpperCase(), url: String(input), headers, ...(init?.body instanceof Uint8Array ? { body: init.body } : {}) }
    seen.push(item)
    return handler(item)
  }
  return { transport: { baseUrl: "https://api.test", fetch: fetchImpl }, seen }
}

test("openText reads the bytes, the ETag and the engine's media type (mirabase web serves text as text/plain)", async () => {
  const { transport, seen } = engine(() => new Response(bytes("# Notes\r\nline\r\n"), {
    headers: { "content-type": "text/plain; charset=utf-8", etag: '"ver_1"', "x-mirabase-upstream-type": "text/markdown" },
  }))
  const opened = await openText(transport, "spc_1", "/notes/a.md")
  assert.equal(seen[0]?.url, "https://api.test/v2/spaces/spc_1/files?path=%2Fnotes%2Fa.md")
  assert.deepEqual({ text: opened.text, eol: opened.eol, etag: opened.etag, mediaType: opened.mediaType }, { text: "# Notes\nline\n", eol: "\r\n", etag: '"ver_1"', mediaType: "text/markdown" })
})

test("openText refuses binary and oversized files", async () => {
  const pdf = engine(() => new Response(new Uint8Array([1, 2]), { headers: { "content-type": "application/pdf" } }))
  await assert.rejects(openText(pdf.transport, "s", "/a.pdf"), (error: unknown) => error instanceof NotEditableError && error.reason === "not_text")
  const big = engine(() => new Response(new Uint8Array(TEXT_EDIT_MAX_BYTES + 1).fill(97), { headers: { "content-type": "text/plain" } }))
  await assert.rejects(openText(big.transport, "s", "/a.txt"), (error: unknown) => error instanceof NotEditableError && error.reason === "too_large")
})

test("saveText replaces with If-Match at the opened ETag, keeping type and line endings; the new ETag comes back", async () => {
  const { transport, seen } = engine(() => new Response(JSON.stringify({ entry: { id: "ent_1" }, version_id: "ver_2", version_created: true }), {
    status: 200, headers: { "content-type": "application/json", etag: '"ver_2"' },
  }))
  const opened = { text: "a\n", eol: "\r\n" as const, bom: false, path: "/a.md", etag: '"ver_1"', mediaType: "text/markdown" }
  const saved = await saveText(transport, "spc_1", "/a.md", "a\nb\n", opened)
  assert.equal(seen[0]?.method, "PUT")
  assert.equal(seen[0]?.headers["if-match"], '"ver_1"')
  assert.equal(seen[0]?.headers["if-none-match"], undefined)
  assert.equal(seen[0]?.headers["content-type"], "text/markdown")
  assert.deepEqual(seen[0]?.body, bytes("a\r\nb\r\n"))
  assert.equal(saved.etag, '"ver_2"')
})

test("saveText creates a new file only where none is (If-None-Match: *); 412 is a conflict", async () => {
  const { transport, seen } = engine(() => new Response(JSON.stringify({ error: { code: "precondition_failed", message: "changed" } }), {
    status: 412, headers: { "content-type": "application/json" },
  }))
  const error = await saveText(transport, "spc_1", "/new.md", "hi", undefined, "text/markdown").catch((caught: unknown) => caught)
  assert.equal(isConflict(error), true)
  assert.equal(seen[0]?.headers["if-none-match"], "*")
  assert.equal(seen[0]?.headers["content-type"], "text/markdown; charset=utf-8")
})
