import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, test } from "vitest"

import { freshTextOf } from "../../cloud-api/fresh-text.js"
import { developerFailure } from "../../cloud-api/resources/developer-failure.js"
import { HOSTED_SERVICE_ENV } from "../../hosted-seam/service-env.js"
import { builtInFormatOf, classifyFile, classifyFilePayload, isSupportedUpload, MEDIA_TYPE_ALLOWLIST, pluginParserFor } from "../parsers.js"
import { pluginDocument } from "../plugin-parser.js"
import { fileParserRegistry, FileParserRegistry, loadedPluginFiles } from "./file-parsers.js"
import { HookFailedError, hookRegistry, HookRegistry, IngestRejectedError, runAfterRetrieve, runBeforeIngest, type RetrievedResult } from "./hooks.js"
import {
  checkAfterRetrieveHook,
  checkBeforeIngestHook,
  checkFileParser,
  registerProviderPlugin,
  type FileParser,
  type MirabaseProviderPlugin,
  type ProcessingHooks,
} from "./plugin-api.js"
import { forgetLoadedPluginsForTest, loadProviderPlugins } from "./plugins.js"
import { providerRegistries } from "./ports.js"

// The two plugin kinds that are not model providers: file parsers and processing hooks. The example plugins are
// loaded from their files the way a deployment loads them and checked by the conformance kit, so the examples in
// docs/architecture.md and the interface cannot drift apart. What happens to a parsed file in the worker thread is in
// `extraction-isolation.test.ts`; the pipeline end to end is in `developer-api/plugin-extensions.test.ts`.

const ICS = fileURLToPath(new URL("../fixtures/example-ics-parser-plugin.mjs", import.meta.url))
const PII = fileURLToPath(new URL("../fixtures/example-pii-redaction-plugin.mjs", import.meta.url))

const CALENDAR = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "X-WR-CALNAME:Team calendar",
  "BEGIN:VEVENT", "SUMMARY:Design review", "DTSTART;TZID=Europe/Zurich:20261121T140000", "DTEND:20261121T150000",
  "LOCATION:Room 4\\, second floor", "DESCRIPTION:Bring the latest mockups.\\nAgenda: navigation ",
  " and the empty states.", "END:VEVENT",
  "BEGIN:VEVENT", "SUMMARY:Offsite", "DTSTART;VALUE=DATE:20261201", "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n")
// Written in two halves: the repository's secret scan flags the header of a key block wherever it appears whole.
const keyHeader = (kind: string): string => `${"-".repeat(5)}BEGIN ${kind}PRIVATE ${"KEY"}${"-".repeat(5)}`
const calendarFile = { filename: "team.ics", mime: "text/calendar", bytes: Buffer.from(CALENDAR) }

function reset(): void {
  for (const registry of Object.values(providerRegistries)) registry.clear()
  fileParserRegistry.clear()
  hookRegistry.clear()
  forgetLoadedPluginsForTest()
}
afterEach(reset)

const plugin = (register: MirabaseProviderPlugin["register"], name = "test-plugin"): MirabaseProviderPlugin => ({ name, register })
const parse = (): { content: string } => ({ content: "foo" })
const parserOf = (overrides: Partial<FileParser> = {}): FileParser => ({ extensions: [".foo"], parse, ...overrides })
/** A parser that claims media types only. */
const byType = (...mediaTypes: string[]): FileParser => ({ mediaTypes, parse })

describe("file parser plugins", () => {
  test("the example .ics parser loads from its file, claims its format and passes the conformance kit", async () => {
    expect(classifyFile("team.ics", "application/octet-stream")).toBe("text")
    expect(isSupportedUpload("team.ics", "application/octet-stream")).toBe(false)
    expect(await loadProviderPlugins({ MIRABASE_PROVIDER_PLUGINS: ICS })).toEqual(["example-ics"])
    expect(fileParserRegistry.ids()).toEqual(["ics"])
    expect(loadedPluginFiles()).toContain(ICS)
    expect(pluginParserFor("TEAM.ICS", "")?.id).toBe("ics")
    expect(pluginParserFor("download", "Text/Calendar; charset=utf-8")?.id).toBe("ics")
    expect(pluginParserFor("notes.txt", "text/plain")).toBeUndefined()
    // An unknown extension with a generic type was refused at upload before; a claimed one is accepted as text.
    expect(isSupportedUpload("team.ics", "application/octet-stream")).toBe(true)
    expect(isSupportedUpload("team.ics", "application/octet-stream", MEDIA_TYPE_ALLOWLIST.filter((rule) => rule.modality !== "text"))).toBe(false)
    const parser = fileParserRegistry.get("ics")?.parser
    expect(parser).toBeDefined()
    if (parser === undefined) return
    const report = await checkFileParser("ics", parser, { sample: calendarFile })
    expect(report.checks.filter((check) => !check.ok)).toEqual([])
    expect(report).toMatchObject({ port: "parser", provider: "ics", ok: true })
    const document = pluginDocument("ics", calendarFile, await parser.parse(calendarFile))
    expect(document).toMatchObject({ format: "markdown", title: "Team calendar", meta: { filename: "team.ics", modality: "text", parser: "plugin:ics", parser_meta: { events: 2 } } })
    expect(document.content).toContain("## Design review\n- When: 2026-11-21 14:00 to 2026-11-21 15:00\n- Where: Room 4, second floor")
    expect(document.content).toContain("Agenda: navigation and the empty states.")
    expect(document.content).toContain("## Offsite\n- When: 2026-12-01")
  })

  test("a claimed file is not sniffed, and bytes are never read as plain text behind the plugin's back", () => {
    registerProviderPlugin(plugin((api) => { api.parser.register("foo", parserOf()) }))
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(classifyFilePayload({ filename: "a.foo", mime: "application/octet-stream", bytes: png })).toBe("text")
    expect(classifyFilePayload({ filename: "a.unknown", mime: "application/octet-stream", bytes: png })).toBe("image")
    // The fresh-text buffer holds the bytes as written: a claimed file waits for its parser.
    const fresh = { bytes: Buffer.from("hello"), title: "a", env: {} }
    expect(freshTextOf({ ...fresh, fileName: "a.txt", mediaType: "text/plain" })).toBeDefined()
    expect(freshTextOf({ ...fresh, fileName: "a.foo", mediaType: "text/plain" })).toBeUndefined()
  })

  test("a media type claim does not take a file whose name says it is a built-in format", () => {
    registerProviderPlugin(plugin((api) => { api.parser.register("cal", { extensions: [".ics"], mediaTypes: ["text/calendar"], parse }) }))
    const pdf = Buffer.from("%PDF-1.7\n")
    // The declared type is whatever the caller sent: a PDF, an image, a document, an email and a note stay with
    // their parsers, at classification, at the upload check and in the worker call alike.
    const builtIn: readonly [string, string][] = [["scan.pdf", "pdf"], ["a.png", "image"], ["a.docx", "office"], ["a.mp3", "audio"], ["a.eml", "email"], ["a.epub", "ebook"], ["a.csv", "text"], ["notes.txt", "text"], ["page.html", "text"]]
    for (const [name, modality] of builtIn) {
      expect(classifyFile(name, "text/calendar"), name).toBe(modality)
      expect(classifyFile(name, "Text/Calendar; charset=utf-8"), name).toBe(modality)
      expect(pluginParserFor(name, "text/calendar"), name).toBeUndefined()
    }
    expect(classifyFilePayload({ filename: "scan.pdf", mime: "text/calendar", bytes: pdf })).toBe("pdf")
    // Plain text under a built-in name is still served from the fresh-text buffer, as without the plugin.
    expect(freshTextOf({ bytes: Buffer.from("hello"), title: "a", env: {}, fileName: "notes.txt", mediaType: "text/calendar" })).toBeDefined()
    // The type still decides for a name that says nothing, or names no built-in format; the extension claim always does.
    for (const name of ["download", "invite.dat", "invite.json"]) expect(pluginParserFor(name, "text/calendar")?.id, name).toBe("cal")
    expect(pluginParserFor("team.ics", "application/pdf")?.id).toBe("cal")
    expect(classifyFile("team.ics", "application/pdf")).toBe("text")
  })

  test("built-in formats cannot be claimed", () => {
    for (const claim of [".pdf", ".docx", ".doc", ".png", ".mp3", ".mp4", ".epub", ".eml", ".csv", ".tsv", ".srt", ".vtt", ".xmind", ".svg", ".mhtml", ".html", ".txt", ".md",
      "application/pdf", "image/png", "audio/mpeg", "video/mp4", "text/html", "text/csv", "text/plain", "text/markdown", "message/rfc822", "image/svg+xml"]) {
      expect(builtInFormatOf(claim), claim).toBeDefined()
      const taking = claim.startsWith(".") ? parserOf({ extensions: [claim] }) : byType(claim)
      expect(() => { registerProviderPlugin(plugin((api) => { api.parser.register("taken", taking) })) }, claim)
        .toThrow(/is a built-in format, and built-in parsers are not replaceable/u)
    }
    for (const claim of [".ics", ".org", ".dwg", "text/calendar", "application/x-ndjson"]) expect(builtInFormatOf(claim), claim).toBeUndefined()
    expect(fileParserRegistry.empty).toBe(true)
  })

  test("registration refuses malformed and conflicting claims, naming the plugin", () => {
    const registry = new FileParserRegistry()
    registry.register("foo", parserOf({ mediaTypes: ["application/x-foo"] }), "first")
    const bad: readonly [string, FileParser, RegExp][] = [
      ["Bad Id", parserOf(), /parser id "Bad Id" is invalid/u],
      ["foo", parserOf({ extensions: [".bar"] }), /parser id "foo" is already registered by first/u],
      ["bar", parserOf(), /extension "\.foo" is already claimed by parser "foo" of first/u],
      ["bar", parserOf({ extensions: [".bar"], mediaTypes: ["application/x-foo"] }), /media type "application\/x-foo" is already claimed/u],
      ["bar", parserOf({ extensions: ["bar"] }), /extension "bar" is invalid/u],
      ["bar", parserOf({ extensions: [".BAR"] }), /extension "\.BAR" is invalid/u],
      ["bar", parserOf({ extensions: [".tar.gz"] }), /extension "\.tar\.gz" is invalid/u],
      ["bar", parserOf({ extensions: [], mediaTypes: [] }), /must claim at least one extension or media type/u],
      ["bar", byType("application/octet-stream"), /media type "application\/octet-stream" is invalid/u],
      ["bar", byType("text/*"), /media type "text\/\*" is invalid/u],
      ["bar", parserOf({ extensions: [".bar", ".bar"] }), /lists a value twice/u],
      ["bar", { extensions: [".bar"] } as unknown as FileParser, /needs a parse\(file\) function/u],
    ]
    for (const [id, parser, message] of bad) expect(() => { registry.register(id, parser, "second") }, String(message)).toThrow(message)
    expect(registry.ids()).toEqual(["foo"])
    // A refused registration claims nothing.
    expect(registry.byExtension(".bar")).toBeUndefined()
  })

  test("the engine checks what a parser returns and keeps its metadata apart from its own", () => {
    const file = { filename: "a.foo", mime: "", bytes: Buffer.from("x") }
    expect(pluginDocument("foo", file, { content: " line one\r\nline two ", title: "  A   title ", meta: { modality: "image", outcome: "published", n: 1 } })).toEqual({
      content: "line one\nline two", format: "text", title: "A title",
      meta: { filename: "a.foo", modality: "text", parser: "plugin:foo", parser_meta: { modality: "image", outcome: "published", n: 1 } },
    })
    expect(pluginDocument("foo", file, { content: "  \n", noRecallableContent: "no events" })).toMatchObject({
      content: "", noRecallableContent: "no events", meta: { outcome: "no_recallable_content", parser: "plugin:foo" },
    })
    const circular: Record<string, unknown> = {}
    circular["self"] = circular
    for (const [output, message] of [
      [undefined, /must return an object/u], ["text", /must return an object/u], [{ content: 1 }, /content as a string/u],
      [{ content: "x", format: "html" }, /format other than/u], [{ content: "x", title: 3 }, /title that is not a string/u],
      [{ content: "x", meta: [] }, /meta that is not a plain object/u], [{ content: "x", meta: circular }, /meta that is not JSON data/u],
      [{ content: "x", meta: { blob: "y".repeat(70_000) } }, /over the 65536-byte limit/u],
      [{ content: "x".repeat(2_000_001) }, /document_too_large/u],
    ] as const) {
      expect(() => pluginDocument("foo", file, output), String(message)).toThrow(message)
    }
    expect(() => pluginDocument("foo", file, { content: 1 })).toThrow(/^parser_plugin_failed: parser "foo"/u)
  })
})

describe("processing hooks", () => {
  const hooksOf = (hooks: ProcessingHooks, id = "h"): HookRegistry => {
    const registry = new HookRegistry()
    registry.register(id, hooks, "test")
    return registry
  }
  const ingest = { tenant: "t", entry_id: "ent", version_id: "ver", source: { kind: "content" }, text: "hello ada@example.com", format: "text" as const }
  const results: readonly RetrievedResult[] = [
    { id: "r1", kind: "passage", text: "write to ada@example.com", entry_id: "ent_1", version_id: "ver_1" },
    { id: "r2", kind: "memory", text: "prefers tea" },
    { id: "r3", kind: "passage", text: "call +1 415 555 0100", entry_id: "ent_3", version_id: "ver_3" },
  ]
  const retrieve = { tenant: "t", space_ids: ["col_1"], task: "contact", results }

  test("the example redaction hook loads from its file and passes the conformance kit at both points", async () => {
    expect(await loadProviderPlugins({ MIRABASE_PROVIDER_PLUGINS: `${ICS}, ${PII}` })).toEqual(["example-ics", "example-pii-redaction"])
    expect(hookRegistry.ids()).toEqual(["pii-redaction"])
    expect(hookRegistry.has("beforeIngest") && hookRegistry.has("afterRetrieve")).toBe(true)
    const hooks = hookRegistry.at("beforeIngest")[0]?.hooks
    expect(hooks).toBeDefined()
    if (hooks === undefined) return
    const before = await checkBeforeIngestHook("pii-redaction", hooks, { texts: ["nothing personal here", `${keyHeader("RSA ")}\nabc`] })
    expect(before.checks.filter((check) => !check.ok)).toEqual([])
    expect(before).toMatchObject({ port: "hooks", provider: "pii-redaction", ok: true })
    expect(before.checks.filter((check) => check.name.endsWith("within the contract")).map((check) => check.detail)).toEqual(["replaced", "kept", "rejected"])
    const after = await checkAfterRetrieveHook("pii-redaction", hooks)
    expect(after.checks.filter((check) => !check.ok)).toEqual([])
    expect(after.ok).toBe(true)

    expect(await runBeforeIngest({ ...ingest, text: "Ada <ada@example.com>, +1 415 555 0100, on 2026-11-21, build 12345." }))
      .toEqual({ text: "Ada <[email]>, [phone], on 2026-11-21, build 12345.", changedBy: ["pii-redaction"] })
    expect(await runBeforeIngest({ ...ingest, text: "nothing personal" })).toEqual({ text: "nothing personal", changedBy: [] })
    await expect(runBeforeIngest({ ...ingest, text: keyHeader("") })).rejects.toMatchObject({
      message: "ingest_rejected: the content contains a private key", code: "ingest_rejected", hook: "pii-redaction",
    })
    const outcome = await runAfterRetrieve(retrieve)
    expect([...outcome.kept]).toEqual([["r1", "write to [email]"], ["r2", "prefers tea"], ["r3", "call [phone]"]])
    expect(outcome).toMatchObject({ dropped: 0, rewritten: 2 })
    // While a beforeIngest hook is registered, just-written text does not become searchable ahead of it.
    expect(freshTextOf({ bytes: Buffer.from("hello"), fileName: "a.txt", mediaType: "text/plain", title: "a", env: {} })).toBeUndefined()
  })

  test("registration refuses unknown hook points and non-functions", () => {
    const registry = new HookRegistry()
    registry.register("first", { beforeIngest: () => undefined }, "one")
    expect(() => { registry.register("first", { afterRetrieve: () => undefined }, "two") }).toThrow(/hooks id "first" is already registered by one/u)
    expect(() => { registry.register("x", {}, "two") }).toThrow(/must define beforeIngest or afterRetrieve/u)
    expect(() => { registry.register("x", { beforeRetrieve: () => undefined } as unknown as ProcessingHooks, "two") }).toThrow(/has no hook point named "beforeRetrieve"/u)
    expect(() => { registry.register("x", { beforeIngest: "redact" } as unknown as ProcessingHooks, "two") }).toThrow(/beforeIngest must be a function/u)
    expect(() => { registry.register("Bad", { beforeIngest: () => undefined }, "two") }).toThrow(/hooks id "Bad" is invalid/u)
    expect(registry.has("beforeIngest")).toBe(true)
    expect(registry.has("afterRetrieve")).toBe(false)
  })

  test("beforeIngest hooks run in order, each on the text the one before returned", async () => {
    const registry = new HookRegistry()
    registry.register("upper", { beforeIngest: ({ text }) => ({ action: "replace", text: text.toUpperCase() }) }, "test")
    registry.register("accepts", { beforeIngest: () => ({ action: "accept" }) }, "test")
    registry.register("suffix", { beforeIngest: async ({ text }) => ({ action: "replace", text: `${text}!` }) }, "test")
    expect(await runBeforeIngest(ingest, { registry })).toEqual({ text: "HELLO ADA@EXAMPLE.COM!", changedBy: ["upper", "suffix"] })
  })

  test("a rejection is a typed permanent error with a one-line reason", async () => {
    const error = await runBeforeIngest(ingest, { registry: hooksOf({ beforeIngest: () => ({ action: "reject", reason: `line one\nline two ${"x".repeat(400)}` }) }) }).catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(IngestRejectedError)
    const rejected = error as IngestRejectedError
    expect(rejected.reason.startsWith("line one line two xxx")).toBe(true)
    expect(rejected.reason).toHaveLength(200)
    expect(rejected.message).toBe(`ingest_rejected: ${rejected.reason}`)
    await expect(runBeforeIngest(ingest, { registry: hooksOf({ beforeIngest: () => ({ action: "reject", reason: "" }) }) }))
      .rejects.toThrow("ingest_rejected: rejected by an ingest hook of this deployment")
  })

  test("a beforeIngest hook that throws, stalls or answers outside the contract fails closed", async () => {
    const outside: readonly unknown[] = [
      "redacted text", 7, { action: "drop" }, { action: "replace" }, { action: "replace", text: 5 }, { action: "replace", text: "  \n " },
      { action: "replace", text: "x".repeat(2_000_001) }, { text: "no action" },
    ]
    for (const decision of outside) {
      const registry = hooksOf({ beforeIngest: () => decision } as unknown as ProcessingHooks)
      await expect(runBeforeIngest(ingest, { registry }), JSON.stringify(decision).slice(0, 60)).rejects.toBeInstanceOf(HookFailedError)
    }
    // The hook's own message may quote the content, so it is not in the stored error.
    const thrown = await runBeforeIngest(ingest, { registry: hooksOf({ beforeIngest: ({ text }) => { throw new Error(`cannot handle ${text}`) } }) }).catch((error: unknown) => error)
    expect(thrown).toBeInstanceOf(HookFailedError)
    expect((thrown as Error).message).toBe('hook_failed: beforeIngest hook "h" threw an error')
    // The input is frozen: a hook that edits it in place fails instead of half-working.
    await expect(runBeforeIngest(ingest, { registry: hooksOf({ beforeIngest: (input) => { (input as { text: string }).text = "x"; return undefined } }) })).rejects.toBeInstanceOf(HookFailedError)
    // Cancelling the job stops the wait at once.
    const controller = new AbortController()
    const waiting = runBeforeIngest(ingest, { registry: hooksOf({ beforeIngest: () => new Promise(() => undefined) }), signal: controller.signal })
    controller.abort(new Error("job cancelled"))
    await expect(waiting).rejects.toThrow("job cancelled")
    // One job signal serves many hook calls: each call takes its abort listener off again when it ends.
    const job = new AbortController()
    const added: unknown[] = []
    const removed: unknown[] = []
    const add = job.signal.addEventListener.bind(job.signal)
    const remove = job.signal.removeEventListener.bind(job.signal)
    job.signal.addEventListener = (type: string, listener: EventListener, options?: AddEventListenerOptions) => { added.push(listener); add(type, listener, options) }
    job.signal.removeEventListener = (type: string, listener: EventListener) => { removed.push(listener); remove(type, listener) }
    const keeps = hooksOf({ beforeIngest: () => undefined })
    for (let call = 0; call < 3; call += 1) await runBeforeIngest(ingest, { registry: keeps, signal: job.signal })
    await expect(runBeforeIngest(ingest, { registry: hooksOf({ beforeIngest: () => { throw new Error("down") } }), signal: job.signal })).rejects.toBeInstanceOf(HookFailedError)
    expect(added).toHaveLength(4)
    expect(removed).toEqual(added)
  })

  test("afterRetrieve can drop and rewrite, in the engine's order, and nothing else", async () => {
    const registry = new HookRegistry()
    // Answers out of order and with fields of its own: only the id and the text are read.
    registry.register("first", { afterRetrieve: ({ results: given }) => [...given].reverse().filter((result) => result.id !== "r2")
      .map((result) => ({ id: result.id, text: result.text.toUpperCase(), entry_id: "ent_other", kind: "memory" })) }, "test")
    // Sees only what the first one kept, with its rewrites.
    registry.register("second", { afterRetrieve: ({ results: given }) => {
      expect(given.map((result) => [result.id, result.text, result.entry_id])).toEqual([["r1", "WRITE TO ADA@EXAMPLE.COM", "ent_1"], ["r3", "CALL +1 415 555 0100", "ent_3"]])
      return [{ id: "r3" }]
    } }, "test")
    const outcome = await runAfterRetrieve(retrieve, { registry })
    expect([...outcome.kept]).toEqual([["r3", "CALL +1 415 555 0100"]])
    expect(outcome).toMatchObject({ dropped: 2, rewritten: 1 })
    expect(await runAfterRetrieve(retrieve, { registry: hooksOf({ afterRetrieve: () => undefined }) })).toMatchObject({ dropped: 0, rewritten: 0 })
    expect((await runAfterRetrieve(retrieve, { registry: hooksOf({ afterRetrieve: () => [] }) })).kept.size).toBe(0)
  })

  test("an afterRetrieve hook cannot add a result: an id it was not given fails the call", async () => {
    const outside: readonly unknown[] = [
      [{ id: "r4", text: "another tenant's file" }], [{ id: "r1" }, { id: "r1" }], [{ text: "no id" }], [{ id: 1 }], ["r1"], [null],
      [{ id: "r1", text: 5 }], { id: "r1" }, "r1",
      // Dropped by an earlier answer, then named again: it is no longer among what the hook is given.
    ]
    for (const decision of outside) {
      const registry = hooksOf({ afterRetrieve: () => decision } as unknown as ProcessingHooks)
      await expect(runAfterRetrieve(retrieve, { registry }), JSON.stringify(decision)).rejects.toBeInstanceOf(HookFailedError)
    }
    const registry = new HookRegistry()
    registry.register("drops", { afterRetrieve: () => [{ id: "r1" }] }, "test")
    registry.register("revives", { afterRetrieve: () => [{ id: "r1" }, { id: "r2", text: "back again" }] }, "test")
    await expect(runAfterRetrieve(retrieve, { registry })).rejects.toThrow('hook_failed: afterRetrieve hook "revives" returned a result it was not given; a hook may drop or rewrite results, not add them')
    await expect(runAfterRetrieve(retrieve, { registry: hooksOf({ afterRetrieve: () => { throw new Error("boom") } }) })).rejects.toThrow('afterRetrieve hook "h" threw an error')
    await expect(runAfterRetrieve(retrieve, { registry: hooksOf({ afterRetrieve: ({ results: given }) => { (given as RetrievedResult[]).push({ id: "r9", kind: "passage", text: "x" }); return undefined } }) })).rejects.toBeInstanceOf(HookFailedError)
  })

  test("the conformance kit fails a hook that adds results and a parser that returns the wrong shape", async () => {
    const adds = await checkAfterRetrieveHook("adds", { afterRetrieve: ({ results: given }) => [...given.map((result) => ({ id: result.id })), { id: "extra", text: "more" }] })
    expect(adds.ok).toBe(false)
    expect(adds.checks.find((check) => !check.ok)?.detail).toContain("not add them")
    const unstable = await checkBeforeIngestHook("unstable", { beforeIngest: ({ text }) => ({ action: "replace", text: `${text} ${String(Math.random())}` }) })
    expect(unstable.checks.filter((check) => !check.ok).map((check) => check.name)).toContain("decision: text 1: the same answer twice")
    expect((await checkBeforeIngestHook("none", { afterRetrieve: () => undefined })).ok).toBe(false)
    const wrong = await checkFileParser("wrong", { extensions: [".pdf"], parse: () => ({ content: 5 }) } as unknown as FileParser, { sample: { filename: "a.pdf", mime: "", bytes: Buffer.from("x") } })
    expect(wrong.checks.filter((check) => !check.ok).map((check) => check.name)).toEqual(expect.arrayContaining(["claims: no claim is a built-in format", "document"]))
  })
})

describe("plugins and the hosted service", () => {
  test("parsers and hooks are plugins: the hosted service refuses to load them, and with none loaded nothing changes", async () => {
    for (const name of HOSTED_SERVICE_ENV) {
      await expect(loadProviderPlugins({ MIRABASE_PROVIDER_PLUGINS: `${ICS},${PII}`, [name]: "on" })).rejects.toThrow(new RegExp(`cannot be combined with ${name}`, "u"))
    }
    expect(fileParserRegistry.empty).toBe(true)
    expect(hookRegistry.ids()).toEqual([])
    expect(loadedPluginFiles()).not.toContain(PII)
    expect(classifyFile("team.ics", "text/calendar")).toBe("text")
    expect(pluginParserFor("team.ics", "text/calendar")).toBeUndefined()
    const input = { tenant: "t", entry_id: "e", version_id: "v", source: { kind: "content" }, text: "ada@example.com", format: "text" as const }
    expect(await runBeforeIngest(input)).toEqual({ text: "ada@example.com", changedBy: [] })
    expect(freshTextOf({ bytes: Buffer.from("hello"), fileName: "a.txt", mediaType: "text/plain", title: "a", env: {} })).toBeDefined()
  })

  test("the /v2 failure of a rejected or unparsable version is a stable code; a plain reason is shown", () => {
    expect(developerFailure("ingest_rejected", "ingest_rejected: the content contains a private key")).toEqual({
      code: "ingest_rejected", message: "This deployment's ingest policy rejected this content: the content contains a private key.",
    })
    expect(developerFailure("ingest_rejected", "ingest_rejected: see <script>alert(1)</script>").message).toBe("This deployment's ingest policy rejected this content, so it was not processed.")
    expect(developerFailure("parser_plugin_failed", 'parser_plugin_failed: parser "ics" threw: not an iCalendar file').message).toBe("The parser plugin this deployment uses for this file type could not read the file.")
    expect(developerFailure("hook_failed", 'hook_failed: beforeIngest hook "x" threw an error').message).toContain("A processing hook of this deployment failed")
  })
})
