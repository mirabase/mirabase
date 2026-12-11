import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, test } from "vitest"

import { main } from "../src/cli.js"
import {
  checkPlugin, formatPluginCheckReport, isAsrOutput, isOcrOutput, loadPluginModule,
  type EmbeddingProvider, type McpToolPlugin, type MirabasePlugin,
} from "../src/index.js"

const embedder = (dimensions = 8): EmbeddingProvider => ({
  model: "unit-v1", dimensions,
  embed: async (texts, _kind, signal) => {
    signal?.throwIfAborted()
    return texts.map((text) => {
    const vector = new Array<number>(dimensions).fill(0)
    for (const [index, char] of [...text].entries()) vector[(char.codePointAt(0) ?? 0) % dimensions] = (vector[(char.codePointAt(0) ?? 0) % dimensions] ?? 0) + 1 + index / 1000
    const norm = Math.hypot(...vector) || 1
    return vector.map((value) => value / norm)
    })
  },
})

const tool: McpToolPlugin = {
  name: "unit.echo", title: "Echo", description: "Returns its argument.",
  behavior: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
  requiredCapability: "knowledge:read", lane: "read", inputSchema: { type: "object" },
  run: async (_context, input) => ({ ok: true, body: input }),
}

const good: MirabasePlugin = {
  name: "unit",
  register(api) {
    api.embedding.register("unit-embed", () => embedder())
    api.mcpTool.register(tool)
  },
}

function failed(report: Awaited<ReturnType<typeof checkPlugin>>): readonly string[] {
  return report.checks.filter((check) => !check.ok).map((check) => `${check.name}: ${check.detail ?? ""}`)
}

describe("checkPlugin", () => {
  test("a plugin with a provider and a tool passes, and lists what it registers", async () => {
    const report = await checkPlugin(good)
    expect(failed(report)).toEqual([])
    expect(report).toMatchObject({ plugin: "unit", ok: true, providers: [{ port: "embedding", id: "unit-embed" }], conformance: [] })
    expect(report.mcpTools.map((each) => each.name)).toEqual(["unit.echo"])
    expect(formatPluginCheckReport(report)).toContain("plugin unit: ok")
  })

  test("with conformance, the kit runs on each provider", async () => {
    const report = await checkPlugin(good, { conformance: true })
    expect(report.conformance.map((entry) => [entry.port, entry.ok])).toEqual([["embedding", true]])
    expect(report.ok).toBe(true)
  })

  test("a provider that breaks its contract fails the conformance run, not the registration", async () => {
    const bad: MirabasePlugin = { name: "bad", register: (api) => api.embedding.register("bad-embed", () => ({ ...embedder(), embed: async (texts) => texts.map(() => [1, 2]) })) }
    const report = await checkPlugin(bad, { conformance: true })
    expect(failed(report)).toEqual([])
    expect(report.ok).toBe(false)
    expect(report.conformance[0]?.ok).toBe(false)
    expect(formatPluginCheckReport(report)).toMatch(/conformance embedding .*: failed/u)
  })

  test("a factory that throws is reported with its message; the environment reaches the factory", async () => {
    const plugin: MirabasePlugin = {
      name: "env",
      register: (api) => api.embedding.register("env-embed", ({ env }) => {
        if (env["UNIT_DIM"] === undefined) throw new Error("UNIT_DIM is required")
        return embedder(Number(env["UNIT_DIM"]))
      }),
    }
    expect((await checkPlugin(plugin, { conformance: true })).conformance[0]?.checks[0]).toMatchObject({ ok: false, detail: "Error: UNIT_DIM is required" })
    expect((await checkPlugin(plugin, { conformance: true, env: { UNIT_DIM: "16" } })).ok).toBe(true)
  })

  test.each([
    ["not a plugin", { register() {} }, /export/u],
    ["registers nothing", { name: "empty", register() {} }, /registers nothing/u],
    ["a built-in provider id", { name: "p", register: (api: Parameters<MirabasePlugin["register"]>[0]) => api.embedding.register("openai", () => embedder()) }, /built in/u],
    ["an invalid provider id", { name: "p", register: (api: Parameters<MirabasePlugin["register"]>[0]) => api.rerank.register("Bad Id", () => ({ model: "x", rerank: async () => [] })) }, /a-z/u],
    ["a provider registered twice", { name: "p", register: (api: Parameters<MirabasePlugin["register"]>[0]) => { api.embedding.register("twice", () => embedder()); api.embedding.register("twice", () => embedder()) } }, /registered twice/u],
    ["a tool under a reserved prefix", { name: "p", register: (api: Parameters<MirabasePlugin["register"]>[0]) => api.mcpTool.register({ ...tool, name: "mira.echo" }) }, /reserved/u],
    ["a tool registered twice", { name: "p", register: (api: Parameters<MirabasePlugin["register"]>[0]) => { api.mcpTool.register(tool); api.mcpTool.register(tool) } }, /registered twice/u],
    ["register throws", { name: "p", register: () => { throw new Error("boom") } }, /boom/u],
    ["tools over the total budget", {
      name: "p",
      register: (api: Parameters<MirabasePlugin["register"]>[0]) => {
        for (let index = 0; index < 8; index += 1) api.mcpTool.register({ ...tool, name: `unit.echo_${String(index)}`, inputSchema: { type: "object", description: "x".repeat(1_500) } })
      },
    }, /budget of all plugin tools/u],
  ])("%s fails", async (_label, plugin, problem) => {
    const report = await checkPlugin(plugin)
    expect(report.ok).toBe(false)
    expect(failed(report).join("\n")).toMatch(problem)
  })
})

describe("recognition outputs", () => {
  test("isOcrOutput and isAsrOutput accept the documented shapes only", () => {
    const line = { text: "hello", order: 0, box: { x: 0.1, y: 0.1, width: 0.5, height: 0.1 } }
    expect(isOcrOutput({ lines: [line] })).toBe(true)
    expect(isOcrOutput({ lines: [] })).toBe(true)
    expect(isOcrOutput({ lines: [{ ...line, box: { x: 0.9, y: 0.1, width: 0.5, height: 0.1 } }] })).toBe(false)
    expect(isOcrOutput({ text: "hello" })).toBe(false)
    expect(isOcrOutput(null)).toBe(false)
    const segment = { id: "s1", text: "hello", start_ms: 0, end_ms: 1500, words: [] }
    expect(isAsrOutput({ segments: [segment, { ...segment, id: "s2", start_ms: 1500, end_ms: 2000 }] })).toBe(true)
    expect(isAsrOutput({ segments: [segment, { ...segment, id: "s2", start_ms: 1000, end_ms: 2000 }] })).toBe(false)
    expect(isAsrOutput({ segments: [] })).toBe(false)
    expect(isAsrOutput({})).toBe(false)
  })
})

describe("mirabase-plugin check", () => {
  let directory: string
  const run = async (...argv: string[]): Promise<{ readonly code: number; readonly output: string }> => {
    const lines: string[] = []
    const code = await main(argv, (text) => lines.push(text))
    return { code, output: lines.join("\n") }
  }

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "plugin-api-cli-"))
    await writeFile(join(directory, "good.mjs"), `
      const embed = async (texts, _kind, signal) => { signal?.throwIfAborted(); return texts.map((text) => { const v = new Array(8).fill(0); for (const c of text) v[c.codePointAt(0) % 8] += 1; const n = Math.hypot(...v) || 1; return v.map((x) => x / n) }) }
      export default { name: "file-plugin", register(api) {
        api.embedding.register("file-embed", ({ env }) => ({ model: env.MODEL ?? "file-v1", dimensions: 8, embed }))
      } }`)
    await writeFile(join(directory, "named.mjs"), "export const plugin = { name: \"named\", register(api) { api.webSearch.register(\"named-search\", () => ({ search: async () => [] })) } }")
    await writeFile(join(directory, "bad.mjs"), "export default { name: \"bad\", register(api) { api.embedding.register(\"openai\", () => ({})) } }")
    await writeFile(join(directory, "none.mjs"), "export const other = 1")
  })

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  test("exit 0 and a readable report for a good plugin; --json prints the report object", async () => {
    const text = await run("check", join(directory, "good.mjs"), "--conformance", "--env", "MODEL=custom-v2")
    expect(text.code, text.output).toBe(0)
    expect(text.output).toContain("plugin file-plugin: ok")
    expect(text.output).toContain("conformance embedding")
    const json = await run("check", join(directory, "good.mjs"), "--json")
    expect(json.code).toBe(0)
    expect(JSON.parse(json.output)).toMatchObject({ plugin: "file-plugin", ok: true, providers: [{ port: "embedding", id: "file-embed" }] })
  })

  test("the export named plugin is accepted", async () => {
    expect(await loadPluginModule(join(directory, "named.mjs"))).toMatchObject({ name: "named" })
    expect((await run("check", join(directory, "named.mjs"))).code).toBe(0)
  })

  test("exit 1 for a failing plugin, a file without a plugin and a file that cannot be loaded", async () => {
    const bad = await run("check", join(directory, "bad.mjs"))
    expect(bad.code).toBe(1)
    expect(bad.output).toContain("built in")
    expect((await run("check", join(directory, "none.mjs"))).code).toBe(1)
    const missing = await run("check", join(directory, "missing.mjs"))
    expect(missing.code).toBe(1)
    expect(missing.output).toContain("Cannot load")
  })

  test("exit 2 for usage errors, 0 for help", async () => {
    expect((await run()).code).toBe(2)
    expect((await run("publish")).code).toBe(2)
    expect((await run("check")).code).toBe(2)
    expect((await run("check", "a.mjs", "b.mjs")).code).toBe(2)
    expect((await run("check", "a.mjs", "--frobnicate")).code).toBe(2)
    expect((await run("check", "a.mjs", "--env", "NOVALUE")).code).toBe(2)
    const help = await run("--help")
    expect(help.code).toBe(0)
    expect(help.output).toContain("Usage: mirabase-plugin check")
  })
})
