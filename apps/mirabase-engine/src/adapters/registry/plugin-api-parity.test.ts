import { fileURLToPath } from "node:url"

import * as sdk from "@mirabase/plugin-api"
import { describe, expect, expectTypeOf, test } from "vitest"

import { CONTENT_MAX_CHARS } from "../../contract.js"
import { META_MAX_BYTES, pluginDocument } from "../plugin-parser.js"
import { FileParserRegistry, GENERIC_MEDIA_TYPES, PARSER_EXTENSION_PATTERN, PARSER_MEDIA_TYPE_PATTERN } from "./file-parsers.js"
import { HookFailedError, HookRegistry, runAfterRetrieve, runBeforeIngest } from "./hooks.js"
import * as engine from "./plugin-api.js"
import * as engineKit from "./conformance.js"

// `@mirabase/plugin-api` is the published copy of the plugin interface. It has no dependencies, so its port types are
// written out there instead of being imported from the engine. This file is what keeps the two from drifting: a port
// type that changes on one side only fails the type check here.

describe("@mirabase/plugin-api matches the engine's plugin interface", () => {
  test("each port type is assignable both ways", () => {
    expectTypeOf<sdk.EmbeddingProvider>().toExtend<engine.EmbeddingProvider>()
    expectTypeOf<engine.EmbeddingProvider>().toExtend<sdk.EmbeddingProvider>()
    expectTypeOf<sdk.RerankProvider>().toExtend<engine.RerankProvider>()
    expectTypeOf<engine.RerankProvider>().toExtend<sdk.RerankProvider>()
    expectTypeOf<sdk.AnswerModelProvider>().toExtend<engine.AnswerModelProvider>()
    expectTypeOf<engine.AnswerModelProvider>().toExtend<sdk.AnswerModelProvider>()
    expectTypeOf<sdk.DistillProvider>().toExtend<engine.DistillProvider>()
    expectTypeOf<engine.DistillProvider>().toExtend<sdk.DistillProvider>()
    expectTypeOf<sdk.ClassifyProvider>().toExtend<engine.ClassifyProvider>()
    expectTypeOf<engine.ClassifyProvider>().toExtend<sdk.ClassifyProvider>()
    expectTypeOf<sdk.OcrProvider>().toExtend<engine.OcrProvider>()
    expectTypeOf<engine.OcrProvider>().toExtend<sdk.OcrProvider>()
    expectTypeOf<sdk.AsrProvider>().toExtend<engine.AsrProvider>()
    expectTypeOf<engine.AsrProvider>().toExtend<sdk.AsrProvider>()
    expectTypeOf<sdk.WebSearchPortProvider>().toExtend<engine.WebSearchPortProvider>()
    expectTypeOf<engine.WebSearchPortProvider>().toExtend<sdk.WebSearchPortProvider>()
    expectTypeOf<sdk.ProviderContext>().toExtend<engine.ProviderContext>()
    expectTypeOf<engine.ProviderContext>().toExtend<sdk.ProviderContext>()
  })

  test("the file parser and processing hook types are assignable both ways", () => {
    expectTypeOf<sdk.FilePayload>().toExtend<engine.FilePayload>()
    expectTypeOf<engine.FilePayload>().toExtend<sdk.FilePayload>()
    expectTypeOf<sdk.FileParser>().toExtend<engine.FileParser>()
    expectTypeOf<engine.FileParser>().toExtend<sdk.FileParser>()
    expectTypeOf<sdk.FileParserOutput>().toExtend<engine.FileParserOutput>()
    expectTypeOf<engine.FileParserOutput>().toExtend<sdk.FileParserOutput>()
    expectTypeOf<sdk.ProcessingHooks>().toExtend<engine.ProcessingHooks>()
    expectTypeOf<engine.ProcessingHooks>().toExtend<sdk.ProcessingHooks>()
    expectTypeOf<sdk.HookContext>().toExtend<engine.HookContext>()
    expectTypeOf<engine.HookContext>().toExtend<sdk.HookContext>()
    expectTypeOf<sdk.BeforeIngestInput>().toExtend<engine.BeforeIngestInput>()
    expectTypeOf<engine.BeforeIngestInput>().toExtend<sdk.BeforeIngestInput>()
    expectTypeOf<sdk.BeforeIngestDecision>().toExtend<engine.BeforeIngestDecision>()
    expectTypeOf<engine.BeforeIngestDecision>().toExtend<sdk.BeforeIngestDecision>()
    expectTypeOf<sdk.AfterRetrieveInput>().toExtend<engine.AfterRetrieveInput>()
    expectTypeOf<engine.AfterRetrieveInput>().toExtend<sdk.AfterRetrieveInput>()
    expectTypeOf<sdk.AfterRetrieveDecision>().toExtend<engine.AfterRetrieveDecision>()
    expectTypeOf<engine.AfterRetrieveDecision>().toExtend<sdk.AfterRetrieveDecision>()
    expectTypeOf<sdk.RetrievedResult>().toExtend<engine.RetrievedResult>()
    expectTypeOf<engine.RetrievedResult>().toExtend<sdk.RetrievedResult>()
    expectTypeOf<sdk.HookPoint>().toEqualTypeOf<engine.HookPoint>()
    expectTypeOf<sdk.ProviderPort>().toEqualTypeOf<engine.ProviderPort>()
    expectTypeOf<engineKit.ConformanceReport>().toEqualTypeOf<sdk.ConformanceReport>()
  })

  test("a plugin written against the package is a plugin of the engine, and the other way round", () => {
    expectTypeOf<engine.ProviderRegistrationApi>().toExtend<sdk.PluginRegistrationApi>()
    expectTypeOf<sdk.PluginRegistrationApi>().toExtend<engine.ProviderRegistrationApi>()
    expectTypeOf<sdk.McpToolPlugin>().toExtend<engine.McpToolPlugin>()
    expectTypeOf<engine.McpToolPlugin>().toExtend<sdk.McpToolPlugin>()
  })

  test("the parser and hook rules are the engine's", () => {
    expect(sdk.HOOK_POINTS).toEqual(engine.HOOK_POINTS)
    expect(sdk.HOOK_TIMEOUT_MS).toEqual(engine.HOOK_TIMEOUT_MS)
    expect(sdk.PARSER_EXTENSION_PATTERN.source).toBe(PARSER_EXTENSION_PATTERN.source)
    expect(sdk.PARSER_MEDIA_TYPE_PATTERN.source).toBe(PARSER_MEDIA_TYPE_PATTERN.source)
    expect([...sdk.PARSER_GENERIC_MEDIA_TYPES].sort()).toEqual([...GENERIC_MEDIA_TYPES].sort())
    expect(sdk.PARSER_META_MAX_BYTES).toBe(META_MAX_BYTES)
    expect(sdk.DOCUMENT_MAX_CHARS).toBe(CONTENT_MAX_CHARS)
  })

  test("the package's structural checks accept and refuse what the engine does", async () => {
    const parse = (): engine.FileParserOutput => ({ content: "x" })
    const parsers: readonly unknown[] = [
      { extensions: [".ics"], parse }, { mediaTypes: ["text/calendar"], parse }, { parse }, { extensions: [".ICS"], parse },
      { extensions: ["ics"], parse }, { extensions: [".ics", ".ics"], parse }, { extensions: ".ics", parse }, { extensions: [1], parse },
      { mediaTypes: ["application/octet-stream"], parse }, { mediaTypes: ["text/*"], parse }, { mediaTypes: ["text/calendar; charset=utf-8"], parse },
      { extensions: [".ics"] }, null, "parser",
    ]
    for (const parser of parsers) {
      let accepted = true
      try { new FileParserRegistry().register("p", parser as engine.FileParser, "parity") } catch { accepted = false }
      expect(sdk.fileParserProblems(parser).length === 0, JSON.stringify(parser)).toBe(accepted)
    }
    const hookSets: readonly unknown[] = [
      { beforeIngest: () => undefined }, { afterRetrieve: () => undefined }, {}, { beforeIngest: "x" }, { beforeSave: () => undefined },
      { beforeIngest: undefined }, null,
    ]
    for (const hooks of hookSets) {
      let accepted = true
      try { new HookRegistry().register("h", hooks as engine.ProcessingHooks, "parity") } catch { accepted = false }
      expect(sdk.processingHooksProblems(hooks).length === 0, JSON.stringify(hooks)).toBe(accepted)
    }
    const file = { filename: "a.ics", mime: "text/calendar", bytes: new Uint8Array(0) }
    const outputs: readonly unknown[] = [
      { content: "x" }, { content: "" }, { content: 1 }, { content: "x", format: "html" }, { content: "x", title: 2 },
      { content: "x", meta: [] }, { content: "x", meta: { big: "x".repeat(70_000) } }, { content: "x", noRecallableContent: 3 }, null,
    ]
    for (const output of outputs) {
      let accepted = true
      try { pluginDocument("p", file, output) } catch { accepted = false }
      expect(sdk.fileParserOutputProblems(output).length === 0, JSON.stringify(output)).toBe(accepted)
    }
    const input: engine.BeforeIngestInput = { tenant: "t", entry_id: "e", version_id: "v", source: { kind: "text" }, text: "hello", format: "text" }
    const decisions: readonly unknown[] = [
      undefined, null, { action: "accept" }, { action: "reject", reason: "no" }, { action: "replace", text: "y" }, { action: "replace", text: " " },
      { action: "replace" }, { action: "replace", text: "y", title: 1 }, { action: "drop" }, "accept",
    ]
    for (const decision of decisions) {
      const registry = new HookRegistry()
      registry.register("h", { beforeIngest: () => decision as engine.BeforeIngestDecision }, "parity")
      const failed = await runBeforeIngest(input, { registry }).then(() => false, (error: unknown) => error instanceof HookFailedError)
      expect(sdk.beforeIngestDecisionProblem(decision) !== undefined, JSON.stringify(decision)).toBe(failed)
    }
    const results: readonly engine.RetrievedResult[] = [{ id: "r1", kind: "passage", text: "a" }, { id: "r2", kind: "memory", text: "b" }]
    const answers: readonly unknown[] = [
      undefined, [], [{ id: "r1" }], [{ id: "r1", text: "c" }], [{ id: "r3" }], [{ id: "r1" }, { id: "r1" }], [{ id: "r1", text: 1 }], [null], {},
    ]
    for (const answer of answers) {
      const registry = new HookRegistry()
      registry.register("h", { afterRetrieve: () => answer as engine.AfterRetrieveDecision }, "parity")
      const failed = await runAfterRetrieve({ tenant: "t", space_ids: ["s"], task: "q", results }, { registry }).then(() => false, (error: unknown) => error instanceof HookFailedError)
      expect(sdk.afterRetrieveDecisionProblem(answer, results) !== undefined, JSON.stringify(answer)).toBe(failed)
    }
  })

  test("the example plugins pass mirabase-plugin check, conformance included", async () => {
    for (const name of ["example-ics-parser-plugin", "example-pii-redaction-plugin", "example-mcp-tool-plugin", "example-embedding-plugin"]) {
      const plugin = await sdk.loadPluginModule(fileURLToPath(new URL(`../fixtures/${name}.mjs`, import.meta.url)))
      const report = await sdk.checkPlugin(plugin, { conformance: true })
      expect(report.ok, sdk.formatPluginCheckReport(report)).toBe(true)
    }
    const ics = await sdk.loadPluginModule(fileURLToPath(new URL("../fixtures/example-ics-parser-plugin.mjs", import.meta.url)))
    if (!sdk.isPlugin(ics)) throw new Error("the example is not a plugin")
    let parser: sdk.FileParser | undefined
    ics.register({ parser: { register: (_id: string, registered: sdk.FileParser) => { parser = registered } } } as unknown as sdk.PluginRegistrationApi)
    if (parser === undefined) throw new Error("the example registers no parser")
    const bytes = new TextEncoder().encode(["BEGIN:VCALENDAR", "BEGIN:VEVENT", "SUMMARY:Launch review", "DTSTART:20261211T090000Z", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n"))
    const report = await sdk.checkFileParser("ics", parser, { sample: { filename: "team.ics", mime: "text/calendar", bytes } })
    expect(report.ok, JSON.stringify(report.checks)).toBe(true)
  })

  test("the package's and the engine's checkFileParser and hook checks pass and fail the same plugins", async () => {
    const sample = { filename: "team.ics", mime: "text/calendar", bytes: new TextEncoder().encode("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n") }
    const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)
    const parsers: readonly [string, string, engine.FileParser][] = [
      ["ok", "ics", { extensions: [".ics"], parse: (file) => ({ content: decode(file.bytes) }) }],
      ["refused output on damaged input", "ics", {
        extensions: [".ics"],
        parse: (file) => (file.bytes.length === 0 ? { content: undefined } : { content: decode(file.bytes) }) as unknown as engine.FileParserOutput,
      }],
      ["non-error throw on damaged input", "ics", {
        extensions: [".ics"],
        parse: (file) => {
          if (file.bytes.length === 0) throw "empty"
          return { content: decode(file.bytes) }
        },
      }],
      ["NUL-only text", "ics", { extensions: [".ics"], parse: () => ({ content: "\u0000\u0000 \r\n" }) }],
      ["Buffer-only method", "ics", { extensions: [".ics"], parse: (file) => ({ content: (file.bytes as Buffer).toString("utf8", 0, (file.bytes as Buffer).readUInt8(0)) }) }],
      ["bad id", "Bad Id", { extensions: [".ics"], parse: (file) => ({ content: decode(file.bytes) }) }],
    ]
    for (const [label, id, parser] of parsers) {
      const fromPackage = await sdk.checkFileParser(id, parser, { sample })
      const fromEngine = await engineKit.checkFileParser(id, parser, { sample })
      expect(fromPackage.ok, `${label}: ${JSON.stringify(fromPackage.checks)}`).toBe(fromEngine.ok)
      expect(fromPackage.ok, label).toBe(label === "ok" || label === "refused output on damaged input")
    }
    const hooks: engine.ProcessingHooks = { beforeIngest: () => undefined, afterRetrieve: () => undefined }
    for (const id of ["redact", "Bad Id"]) {
      expect((await sdk.checkBeforeIngestHook(id, hooks)).ok, id).toBe((await engineKit.checkBeforeIngestHook(id, hooks)).ok)
      expect((await sdk.checkAfterRetrieveHook(id, hooks)).ok, id).toBe((await engineKit.checkAfterRetrieveHook(id, hooks)).ok)
      expect((await sdk.checkBeforeIngestHook(id, hooks)).ok, id).toBe(id === "redact")
    }
  })

  test("the constants are the engine's", () => {
    expect(sdk.PROVIDER_PORTS).toEqual(engine.PROVIDER_PORTS)
    expect(sdk.PROVIDER_ID_PATTERN.source).toBe(engine.PROVIDER_ID_PATTERN.source)
    expect(sdk.PROVIDER_PLUGINS_ENV).toBe(engine.PROVIDER_PLUGINS_ENV)
    for (const port of sdk.PROVIDER_PORTS) {
      expect([...sdk.BUILT_IN_PROVIDER_IDS[port]].sort(), port).toEqual([...engine.BUILT_IN_PROVIDER_IDS[port]].sort())
    }
  })
})
