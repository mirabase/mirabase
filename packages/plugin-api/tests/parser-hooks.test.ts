import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, test } from "vitest"

import { main } from "../src/cli.js"
import {
  afterRetrieveDecisionProblem,
  beforeIngestDecisionProblem,
  checkAfterRetrieveHook,
  checkBeforeIngestHook,
  checkFileParser,
  checkPlugin,
  fileParserOutputProblems,
  fileParserProblems,
  processingHooksProblems,
  type FileParser,
  type MirabasePlugin,
  type PluginRegistrationApi,
  type ProcessingHooks,
} from "../src/index.js"

const ics: FileParser = {
  extensions: [".ics"],
  mediaTypes: ["text/calendar"],
  parse: (file) => {
    const text = new TextDecoder().decode(file.bytes)
    if (!text.startsWith("BEGIN:VCALENDAR")) throw new Error("not a calendar")
    return { content: text.split("\n").filter((line) => line.startsWith("SUMMARY:")).map((line) => line.slice(8)).join("\n"), format: "text", meta: { events: 1 } }
  },
}

const sample = { filename: "invite.ics", mime: "text/calendar", bytes: new TextEncoder().encode("BEGIN:VCALENDAR\nSUMMARY:Launch review\nEND:VCALENDAR\n") }

const redact: ProcessingHooks = {
  beforeIngest: (input) => {
    const text = input.text.replace(/[\w.+-]+@[\w.-]+/gu, "[email]")
    return text === input.text ? undefined : { action: "replace", text, title: input.title ?? "" }
  },
  afterRetrieve: (input) => input.results.filter((result) => result.kind === "passage").map((result) => ({ id: result.id, text: result.text.replace(/[\w.+-]+@[\w.-]+/gu, "[email]") })),
}

const plugin: MirabasePlugin = {
  name: "extensions",
  register(api) {
    api.parser.register("ics", ics)
    api.hooks.register("redact", redact)
  },
}

type Api = PluginRegistrationApi

function failed(report: Awaited<ReturnType<typeof checkPlugin>>): readonly string[] {
  return report.checks.filter((check) => !check.ok).map((check) => `${check.name}: ${check.detail ?? ""}`)
}

describe("checkPlugin with parsers and hooks", () => {
  test("a plugin that registers a parser and hooks passes and lists them", async () => {
    const report = await checkPlugin(plugin)
    expect(failed(report)).toEqual([])
    expect(report).toMatchObject({
      ok: true, providers: [], mcpTools: [],
      parsers: [{ id: "ics", extensions: [".ics"], mediaTypes: ["text/calendar"] }],
      hooks: [{ id: "redact", points: ["beforeIngest", "afterRetrieve"] }],
    })
  })

  test("with conformance, each hook point is run and the parser is reported as needing a sample", async () => {
    const report = await checkPlugin(plugin, { conformance: true })
    expect(report.conformance.map((entry) => [entry.port, entry.provider, entry.ok])).toEqual([
      ["parser", "parser:ics", true], ["hooks", "redact", true], ["hooks", "redact", true],
    ])
    expect(report.ok).toBe(true)
  })

  test("a hook that adds a result fails the conformance run, not the registration", async () => {
    const adds: MirabasePlugin = { name: "adds", register: (api) => api.hooks.register("adds", { afterRetrieve: () => [{ id: "r99" }] }) }
    const report = await checkPlugin(adds, { conformance: true })
    expect(failed(report)).toEqual([])
    expect(report.ok).toBe(false)
    expect(report.conformance[0]?.checks.find((check) => !check.ok)?.detail).toMatch(/not given/u)
  })

  test.each([
    ["an invalid parser id", (api: Api) => api.parser.register("Bad Id", ics), /a-z/u],
    ["a parser registered twice", (api: Api) => { api.parser.register("ics", ics); api.parser.register("ics", ics) }, /registered twice/u],
    ["a parser without parse", (api: Api) => api.parser.register("p", { extensions: [".ics"] } as unknown as FileParser), /parse\(file\)/u],
    ["a parser without claims", (api: Api) => api.parser.register("p", { parse: ics.parse }), /at least one/u],
    ["an uppercase extension", (api: Api) => api.parser.register("p", { extensions: [".ICS"], parse: ics.parse }), /lowercase/u],
    ["a generic media type", (api: Api) => api.parser.register("p", { mediaTypes: ["application/octet-stream"], parse: ics.parse }), /specific/u],
    ["a claim listed twice", (api: Api) => api.parser.register("p", { extensions: [".ics", ".ics"], parse: ics.parse }), /twice/u],
    ["a claim two parsers share", (api: Api) => { api.parser.register("a", ics); api.parser.register("b", { mediaTypes: ["text/calendar"], parse: ics.parse }) }, /already claimed by parser "a"/u],
    ["hooks with an unknown point", (api: Api) => api.hooks.register("h", { beforeSave: () => undefined } as unknown as ProcessingHooks), /no hook point named "beforeSave"/u],
    ["hooks with no point", (api: Api) => api.hooks.register("h", {}), /must define/u],
    ["a hook point that is not a function", (api: Api) => api.hooks.register("h", { beforeIngest: "x" } as unknown as ProcessingHooks), /must be a function/u],
    ["hooks registered twice", (api: Api) => { api.hooks.register("h", redact); api.hooks.register("h", redact) }, /registered twice/u],
  ])("%s fails", async (_label, register, problem) => {
    const report = await checkPlugin({ name: "p", register })
    expect(report.ok).toBe(false)
    expect(failed(report).join("\n")).toMatch(problem)
  })

  test("parser and hooks ids are separate from each other, like in the engine", async () => {
    const report = await checkPlugin({ name: "p", register: (api: Api) => { api.parser.register("x", ics); api.hooks.register("x", redact) } })
    expect(failed(report)).toEqual([])
  })
})

describe("structural rules", () => {
  test("fileParserOutputProblems follows the engine's acceptance of parser output", () => {
    expect(fileParserOutputProblems({ content: "x" })).toEqual([])
    expect(fileParserOutputProblems({ content: "", noRecallableContent: "empty" })).toEqual([])
    expect(fileParserOutputProblems(null)).toEqual(["must return an object { content, … }"])
    expect(fileParserOutputProblems({ content: 1 })).toEqual(["must return content as a string"])
    expect(fileParserOutputProblems({ content: "x", format: "html" })[0]).toMatch(/format/u)
    expect(fileParserOutputProblems({ content: "x", meta: [] })[0]).toMatch(/plain object/u)
    expect(fileParserOutputProblems({ content: "x", meta: { big: "x".repeat(70_000) } })[0]).toMatch(/bytes of meta/u)
    expect(fileParserOutputProblems({ content: "x", meta: { n: 1n } })[0]).toMatch(/JSON data/u)
  })

  test("decision checks follow the engine's hook contract", () => {
    expect(beforeIngestDecisionProblem(undefined)).toBeUndefined()
    expect(beforeIngestDecisionProblem({ action: "accept" })).toBeUndefined()
    expect(beforeIngestDecisionProblem({ action: "reject", reason: "no" })).toBeUndefined()
    expect(beforeIngestDecisionProblem({ action: "replace", text: "ok", title: "t" })).toBeUndefined()
    expect(beforeIngestDecisionProblem({ action: "replace", text: "  " })).toMatch(/blank/u)
    expect(beforeIngestDecisionProblem({ action: "replace" })).toMatch(/text string/u)
    expect(beforeIngestDecisionProblem({ action: "drop" })).toMatch(/action other/u)
    expect(beforeIngestDecisionProblem("x")).toMatch(/decision object/u)
    const given = [{ id: "r1", kind: "passage", text: "a" }] as const
    expect(afterRetrieveDecisionProblem([{ id: "r1", text: "b" }], given)).toBeUndefined()
    expect(afterRetrieveDecisionProblem([], given)).toBeUndefined()
    expect(afterRetrieveDecisionProblem([{ id: "r2" }], given)).toMatch(/not given/u)
    expect(afterRetrieveDecisionProblem([{ id: "r1" }, { id: "r1" }], given)).toMatch(/twice/u)
    expect(afterRetrieveDecisionProblem([{ id: "r1", text: 1 }], given)).toMatch(/not a string/u)
    expect(afterRetrieveDecisionProblem({}, given)).toMatch(/array/u)
    expect(processingHooksProblems(null)).toEqual(["must be an object"])
    expect(fileParserProblems({ extensions: ".ics", parse: ics.parse })).toEqual(["extensions must be an array of strings"])
  })
})

describe("conformance kit for parsers and hooks", () => {
  test("checkFileParser passes a good parser and fails one that is not repeatable or changes its input", async () => {
    expect((await checkFileParser("ics", ics, { sample })).ok).toBe(true)
    let calls = 0
    const drifting: FileParser = { extensions: [".ics"], parse: (file) => { file.bytes.fill(0); calls += 1; return { content: `run ${String(calls)}` } } }
    const report = await checkFileParser("drift", drifting, { sample })
    expect(report.ok).toBe(false)
    expect(report.checks.filter((check) => !check.ok).map((check) => check.name)).toEqual(
      ["output: leaves the input bytes unchanged", "repeatable: the same bytes give the same output"],
    )
    const throwsString: FileParser = { extensions: [".ics"], parse: (file) => { if (file.bytes.length < 40) throw "bad"; return { content: "x" } } }
    expect((await checkFileParser("s", throwsString, { sample })).checks.find((check) => check.name.startsWith("damaged input: empty"))).toMatchObject({ ok: false, detail: "non-error throw" })
  })

  test("checkFileParser takes a refused output on damaged input as an Error, and applies the id and text rules", async () => {
    const refusesEmpty = { extensions: [".ics"], parse: (file: { readonly bytes: Uint8Array }) => (file.bytes.length === 0 ? { content: undefined } : { content: "x" }) } as unknown as FileParser
    const damaged = await checkFileParser("r", refusesEmpty, { sample })
    expect(damaged.ok).toBe(true)
    expect(damaged.checks.find((check) => check.name.startsWith("damaged input: empty"))).toMatchObject({ ok: true, detail: "malformed output" })
    const badId = await checkFileParser("Bad Id", ics, { sample })
    expect(badId.checks.filter((check) => !check.ok).map((check) => check.name)).toEqual(["claims: the id follows the id rules"])
    const nulOnly: FileParser = { extensions: [".ics"], parse: () => ({ content: "\u0000 \r\n\u0000" }) }
    expect((await checkFileParser("n", nulOnly, { sample })).checks.find((check) => !check.ok)?.name).toBe("output: has text")
    expect((await checkBeforeIngestHook("Bad Id", redact)).ok).toBe(false)
    expect((await checkAfterRetrieveHook("Bad Id", redact)).ok).toBe(false)
  })

  test("checkBeforeIngestHook fails a hook that mutates its frozen input or answers outside the contract", async () => {
    expect((await checkBeforeIngestHook("redact", redact)).ok).toBe(true)
    const mutates: ProcessingHooks = { beforeIngest: (input) => { (input as { text: string }).text = ""; return undefined } }
    expect((await checkBeforeIngestHook("m", mutates)).ok).toBe(false)
    const blank: ProcessingHooks = { beforeIngest: () => ({ action: "replace", text: "" }) }
    const report = await checkBeforeIngestHook("b", blank)
    expect(report.ok).toBe(false)
    expect(report.checks.find((check) => !check.ok)?.detail).toMatch(/blank/u)
  })

  test("checkAfterRetrieveHook fails a hook that is not repeatable", async () => {
    expect((await checkAfterRetrieveHook("redact", redact)).ok).toBe(true)
    let flip = false
    const flaky: ProcessingHooks = { afterRetrieve: (input) => { flip = !flip; return flip ? input.results.map((result) => ({ id: result.id })) : [] } }
    expect((await checkAfterRetrieveHook("f", flaky)).ok).toBe(false)
  })
})

describe("mirabase-plugin check with a parser and hooks", () => {
  let directory: string
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "plugin-api-ext-"))
    await writeFile(join(directory, "ext.mjs"), `
      export default { name: "ext", register(api) {
        api.parser.register("ics", { extensions: [".ics"], parse: (file) => ({ content: new TextDecoder().decode(file.bytes) }) })
        api.hooks.register("redact", { beforeIngest: (input) => ({ action: "replace", text: input.text.replace(/@/g, " at ") }) })
      } }`)
    await writeFile(join(directory, "bad.mjs"), "export default { name: \"bad\", register(api) { api.parser.register(\"ics\", { extensions: [\"ics\"], parse() {} }) } }")
  })
  afterAll(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  test("exit 0 for a plugin with a parser and hooks, 1 for a bad claim", async () => {
    const lines: string[] = []
    expect(await main(["check", join(directory, "ext.mjs"), "--conformance", "--json"], (text) => lines.push(text))).toBe(0)
    expect(JSON.parse(lines.join("\n"))).toMatchObject({ ok: true, parsers: [{ id: "ics" }], hooks: [{ id: "redact", points: ["beforeIngest"] }] })
    const bad: string[] = []
    expect(await main(["check", join(directory, "bad.mjs")], (text) => bad.push(text))).toBe(1)
    expect(bad.join("\n")).toContain("leading dot")
  })
})
