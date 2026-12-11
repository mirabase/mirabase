import { afterEach, describe, expect, test } from "vitest"

import type { ParsedDocument } from "@mirabase/document-parsing"

import { HookFailedError, hookRegistry, IngestRejectedError, type BeforeIngestInput } from "../adapters/registry/hooks.js"
import { PermanentProcessingError } from "../processing-contracts/permanent.js"
import { applyBeforeIngest } from "./before-ingest.js"
import { resolveDocumentTitle } from "./stage-parse.js"
import type { LoadedCapture } from "./capture-source.js"
import type { JobRow } from "./job-row.js"

// What the parse stage does with a parsed document when the deployment has beforeIngest hooks. The stage itself, with
// a database, is in `developer-api/plugin-extensions.test.ts`.

const job = { tenant: "tenant-a", entry_id: "ent-1", version_id: "ver-1" } as JobRow
const capture = { id: "cap-1", kind: "file", meta: { filename: "contacts.csv", mime: "text/csv" }, provenance: {} } as unknown as LoadedCapture
const parsed: ParsedDocument = {
  content: "name,email\nAda,ada@example.com", format: "text", title: "contacts",
  meta: { filename: "contacts.csv", modality: "text", table: { sheets: [] }, page_ranges: [[0, 10]], downgrades: ["decoded as utf-8"] },
  tableGrids: [{ rows: [["name", "email"], ["Ada", "ada@example.com"]] }] as unknown as NonNullable<ParsedDocument["tableGrids"]>,
}

afterEach(() => { hookRegistry.clear() })

describe("beforeIngest in the parse stage", () => {
  test("no hook, a hook that keeps the text, and a document without text all leave the document as it is", async () => {
    expect(await applyBeforeIngest(job, capture, parsed, "contacts")).toBe(parsed)
    let calls = 0
    hookRegistry.register("keeps", { beforeIngest: () => { calls += 1; return undefined } }, "test")
    hookRegistry.register("same", { beforeIngest: ({ text }) => ({ action: "replace", text }) }, "test")
    expect(await applyBeforeIngest(job, capture, parsed, "contacts")).toBe(parsed)
    expect(calls).toBe(1)
    const empty = { ...parsed, content: "", noRecallableContent: "nothing to recall" }
    expect(await applyBeforeIngest(job, capture, empty, null)).toBe(empty)
    expect(calls).toBe(1)
  })

  test("the hook sees the text, where it came from and whose it is", async () => {
    let seen: BeforeIngestInput | undefined
    hookRegistry.register("looks", { beforeIngest: (input) => { seen = input; return undefined } }, "test")
    await applyBeforeIngest(job, capture, parsed, "contacts")
    expect(seen).toEqual({
      tenant: "tenant-a", entry_id: "ent-1", version_id: "ver-1", source: { kind: "file", filename: "contacts.csv", media_type: "text/csv" },
      title: "contacts", text: "name,email\nAda,ada@example.com", format: "text",
    })
    await applyBeforeIngest(job, { ...capture, kind: "content", meta: {} } as unknown as LoadedCapture, parsed, null)
    expect(seen).toMatchObject({ source: { kind: "content" } })
    expect(seen).not.toHaveProperty("title")
  })

  test("a replaced text takes everything bound to the parser's text with it, the table grid included", async () => {
    hookRegistry.register("redacts", { beforeIngest: ({ text }) => ({ action: "replace", text: `${text.replace("ada@example.com", "[email]")}\r\n` }) }, "test")
    const stored = await applyBeforeIngest(job, capture, parsed, "contacts")
    expect(stored).toEqual({
      content: "name,email\nAda,[email]", format: "text", title: "contacts",
      meta: {
        filename: "contacts.csv", modality: "text", ingest_hooks: ["redacts"],
        downgrades: ["decoded as utf-8", "an ingest hook changed the text; position and table structure dropped (they described the text before the hook)"],
      },
    })
    // The grid is a second copy of the cells: stored beside the document, it would keep the address.
    expect(stored.tableGrids).toBeUndefined()
    expect(JSON.stringify(stored)).not.toContain("ada@example.com")
  })

  test("a hook's title becomes the document's title, and metadata the parser copied from the file goes with any change", async () => {
    const mail: ParsedDocument = {
      title: "Call Ada on +1 415 555 0100", content: "Call Ada on +1 415 555 0100\n\nFrom: Ada <ada@example.com>\n\nSee you Friday.", format: "text",
      meta: {
        filename: "call.eml", modality: "email", extractor: "text", date: "2026-11-21T10:00:00Z", language: "en",
        from: "Ada <ada@example.com>", to: ["bob@example.com"], messageId: "<1@example.com>", attachments: [{ filename: "ada-passport.pdf" }],
        parser_meta: { owner: "ada@example.com" }, ebook: { format: "epub", authors: ["Ada"] },
      },
    }
    const redact = (value: string): string => value.replace(/[\w.]+@[\w.]+/gu, "[email]").replace(/\+1 415 555 0100/gu, "[phone]")
    hookRegistry.register("redacts", { beforeIngest: ({ text, title }) => ({ action: "replace", text: redact(text), ...(title === undefined ? {} : { title: redact(title) }) }) }, "test")
    const declared = { title: "Call Ada on +1 415 555 0100" }
    const stored = await applyBeforeIngest(job, capture, mail, resolveDocumentTitle(declared, mail))
    expect(stored).toEqual({
      title: "Call Ada on [phone]", content: "Call Ada on [phone]\n\nFrom: Ada <[email]>\n\nSee you Friday.", format: "text",
      meta: {
        filename: "call.eml", modality: "email", extractor: "text", date: "2026-11-21T10:00:00Z", language: "en", title_source: "ingest_hook", ingest_hooks: ["redacts"],
        downgrades: ["an ingest hook changed the document; metadata copied from the file dropped (it could repeat what the hook removed)"],
      },
    })
    expect(JSON.stringify(stored)).not.toMatch(/example\.com|555 0100|passport/u)
    // The stored title is the hook's, over the one the caller declared and the parser's; a blank one stores none.
    expect(resolveDocumentTitle(declared, stored)).toBe("Call Ada on [phone]")
    expect(resolveDocumentTitle(declared, { ...stored, title: " " })).toBeNull()
    // Without a hook title the rules are the old ones.
    expect(resolveDocumentTitle(declared, mail)).toBe("Call Ada on +1 415 555 0100")
  })

  test("a hook that changes only the title keeps the text's positions and tables, and one that leaves the title out keeps the title", async () => {
    hookRegistry.register("retitles", { beforeIngest: ({ text }) => ({ action: "replace", text, title: "  people\n(internal)  " }) }, "test")
    const stored = await applyBeforeIngest(job, capture, parsed, "contacts")
    expect(stored).toEqual({ ...parsed, title: "people (internal)", meta: { ...parsed.meta, title_source: "ingest_hook", ingest_hooks: ["retitles"] } })
    hookRegistry.clear()
    const seen: (string | undefined)[] = []
    hookRegistry.register("first", { beforeIngest: ({ text, title }) => { seen.push(title); return { action: "replace", text: `${text}!`, title: "" } } }, "test")
    hookRegistry.register("second", { beforeIngest: ({ text, title }) => { seen.push(title); return { action: "replace", text } } }, "test")
    const untitled = await applyBeforeIngest(job, capture, parsed, "contacts")
    // The second hook sees what the first left (no title) and, returning none, changes nothing.
    expect(seen).toEqual(["contacts", undefined])
    expect(untitled.title).toBe("")
    expect(untitled.meta).toMatchObject({ title_source: "ingest_hook", ingest_hooks: ["first"] })
    expect(resolveDocumentTitle({ title: "contacts" }, untitled)).toBeNull()
    hookRegistry.clear()
    hookRegistry.register("bad", { beforeIngest: ({ text }) => ({ action: "replace", text, title: 7 as unknown as string }) }, "test")
    await expect(applyBeforeIngest(job, capture, parsed, "contacts")).rejects.toThrow(/hook_failed: beforeIngest hook "bad" returned a title that is not a string/u)
  })

  test("a rejection is permanent and typed; a failing hook is not permanent, so the job retries and nothing is stored", async () => {
    hookRegistry.register("rejects", { beforeIngest: () => ({ action: "reject", reason: "contains customer data" }) }, "test")
    const rejected = await applyBeforeIngest(job, capture, parsed, null).catch((error: unknown) => error)
    expect(rejected).toBeInstanceOf(IngestRejectedError)
    expect(rejected).toBeInstanceOf(PermanentProcessingError)
    expect((rejected as Error).message).toBe("ingest_rejected: contains customer data")
    hookRegistry.clear()
    hookRegistry.register("broken", { beforeIngest: () => { throw new Error("down") } }, "test")
    const failed = await applyBeforeIngest(job, capture, parsed, null).catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(HookFailedError)
    expect(failed).not.toBeInstanceOf(PermanentProcessingError)
  })
})
