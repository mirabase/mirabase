import { access, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "vitest"

import { SETTINGS, type SettingDefinition } from "../settings/definitions.js"
import { memoryExtraction, prepareStarter, starterFailureText } from "./starter-serve.js"
import { refuseServerSettings } from "./starter-settings.js"

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mirabase-starter-serve-"))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** No database listens there: a start that gets as far as the lock or the migration fails with a connection error. */
const starter = (more: Record<string, string>): NodeJS.ProcessEnv => ({
  MIRABASE_STORAGE_ROOT: join(dir, "data"),
  MIRABASE_DATABASE_URL: "postgres://runtime@127.0.0.1:1/mirabase",
  MIRABASE_MIGRATION_DATABASE_URL: "postgres://owner@127.0.0.1:1/mirabase",
  // As compose.quickstart.yml sets them: the developer API does not start without them.
  MIRABASE_OBJECT_STORE_DRIVER: "local",
  MIRABASE_OBJECT_STORE_LOCAL_DIR: join(dir, "data", "objects"),
  MIRABASE_PUBLIC_BASE_URL: "http://127.0.0.1:4010",
  MIRABASE_ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS: "3600",
  MIRABASE_ORPHAN_UPLOAD_CLEANUP_BATCH_SIZE: "100",
  MIRABASE_IDEMPOTENCY_SWEEP_BATCH_SIZE: "100",
  ...more,
})

test("the starter names every invalid setting before it touches the database", async () => {
  await expect(prepareStarter(starter({ MIRABASE_WORKERS: "17", MIRABASE_DB_POOL_SIZE: "200" }))).rejects.toThrow(
    /^2 settings are invalid:\n {2}MIRABASE_DB_POOL_SIZE=200 is invalid.*\n {2}MIRABASE_WORKERS=17 is invalid/u,
  )
  await expect(access(join(dir, "data"))).rejects.toThrow()
})

test("a pool too small for the workers stops the starter before the migration", async () => {
  // 8 workers and the starter's pool of 12: each value is valid, the two together are not.
  await expect(prepareStarter(starter({ MIRABASE_WORKERS: "8", MIRABASE_DB_POOL_SIZE: "12" })))
    .rejects.toThrow(/MIRABASE_DB_POOL_SIZE=12 is too small.*at least 14/u)
  // The largest number of workers that fits gets to the database.
  await expect(prepareStarter(starter({ MIRABASE_WORKERS: "6", MIRABASE_DB_POOL_SIZE: "12" })))
    .rejects.toSatisfy((error) => !/too small|invalid/u.test(String(error)))
})

test("the log shows the whole message about the settings, with every one of them", async () => {
  const failure = async (settings: Record<string, string>): Promise<string> =>
    starterFailureText(await prepareStarter(starter({ MIRABASE_DEVELOPER_API: "on", ...settings })).catch((error: unknown) => error))
  const out = await failure({ LLM_BASE_URL: "http://127.0.0.1:1/v1", LLM_API_KEY: "sk-0123456789abcdef", MIRABASE_PORT: "abc" })
  expect(out).toMatch(/^2 settings are invalid:\n {2}MIRABASE_PORT must be a port number.*\n {2}incomplete LLM configuration: missing LLM_MODEL /u)
  expect(out).not.toContain("0123456789abcdef")
  expect(await failure({ MIRABASE_WORKERS: "17", MIRABASE_DB_POOL_SIZE: "200" })).toContain("MIRABASE_WORKERS=17 is invalid")
  // A URL pasted into the wrong setting does not show its password, whichever check refuses it.
  for (const name of ["MIRABASE_WORKERS", "MIRABASE_PORT"]) {
    const pasted = await failure({ [name]: "https://user:hunter2pass@db.example/x" })
    expect(pasted).toContain(name)
    expect(pasted).not.toContain("hunter2pass")
  }
  // Any other failure keeps the rule of the log: only what comes before the first colon.
  expect(starterFailureText(new Error("insert failed: user text"))).not.toContain("user text")
})

test("one mistake is one problem, under the name that is set, next to every other one", async () => {
  const model = { LLM_BASE_URL: "http://127.0.0.1:1/v1", LLM_MODEL: "m" }
  const failure = async (settings: Record<string, string>): Promise<string> =>
    starterFailureText(await prepareStarter(starter({ MIRABASE_DEVELOPER_API: "on", ...settings })).catch((error: unknown) => error))
  expect(await failure({ ...model, LLM_EXTRA_BODY: "[]" })).toBe("LLM_EXTRA_BODY must be a JSON object")
  expect(await failure({ ...model, LLM_PROTOCOL: "anthropic", LLM_JSON_RESPONSE_FORMAT: "json_object" }))
    .toBe("LLM_JSON_RESPONSE_FORMAT is only supported with the openai protocol")
  // A typed setting does not hide the checks after it.
  expect(await failure({ MIRABASE_WORKERS: "17", MIRABASE_PORT: "abc", MIRABASE_RERANK: "tei" }))
    .toMatch(/^3 settings are invalid:\n {2}MIRABASE_WORKERS=17 is invalid.*\n {2}MIRABASE_PORT must be .*\n {2}MIRABASE_RERANK=tei but MIRABASE_RERANK_URL is missing$/u)
})

test("an invalid typed setting is reported once, although later checks read it again", async () => {
  const model = { LLM_BASE_URL: "http://127.0.0.1:1/v1", LLM_MODEL: "m" }
  const typed = Object.entries<SettingDefinition>(SETTINGS).filter(([, setting]) => setting.onInvalid === "stop" && setting.kind !== "text")
  expect(typed.length).toBeGreaterThan(20)
  for (const [name] of typed) {
    const message = await refuseServerSettings(starter({ MIRABASE_DEVELOPER_API: "on", ...model, [name]: "bogus" }))
      .then(() => "accepted", (error: unknown) => String(error))
    expect(message).toContain(`${name}`)
    expect(message, name).not.toContain("settings are invalid")
  }
})

/** Reaches the database: everything before the lock passed. */
const reachesDatabase = (error: unknown): boolean => /ECONNREFUSED/u.test(`${String(error)} ${String((error as { code?: unknown }).code)}`)

test.each<[what: string, settings: Record<string, string>, message: RegExp]>([
  ["a model without a name", { LLM_BASE_URL: "http://127.0.0.1:1/v1" }, /missing LLM_MODEL/u],
  ["a memory model without an address", { LLM_DISTILL_MODEL: "m" }, /missing LLM_DISTILL_BASE_URL/u],
  ["a classification model without an address", { LLM_CLASSIFY_MODEL: "m" }, /missing LLM_CLASSIFY_BASE_URL/u],
  ["a plugin that is not loaded", { MIRABASE_LLM_ANSWER: "nosuch" }, /MIRABASE_LLM_ANSWER=nosuch is not a known answer provider/u],
  ["an embedding server without an address", { MIRABASE_EMBEDDING: "local" }, /MIRABASE_EMBED_URL is missing/u],
  ["a reranker without an address", { MIRABASE_RERANK: "tei" }, /MIRABASE_RERANK_URL is missing/u],
  ["a weak secret", { MIRABASE_API_KEY: "abc" }, /MIRABASE_API_KEY \(shorter than 32 characters\)/u],
  ["a drain time that is no number", { MIRABASE_HTTP_DRAIN_SECONDS: "abc" }, /MIRABASE_HTTP_DRAIN_SECONDS=abc is invalid/u],
  // The switches and limits that compose.quickstart.yml takes from `.env`, and others that only the server's start read.
  ...["KNOWLEDGE_TOPICS", "KNOWLEDGE_MAP", "KNOWLEDGE_ONTOLOGY", "MEMORY_EVIDENCE", "MEMORY_LINKING", "MEMORY_PROFILE", "MEMORY_DREAMING", "EXPERIENCE",
    "DEVELOPER_TENANT_STORAGE_BYTES", "DEVELOPER_SPACE_STORAGE_BYTES", "DEVELOPER_TENANT_WRITES_PER_MONTH", "DEVELOPER_SPACE_WRITES_PER_MONTH",
    "AUTO_DISTILL", "HISTORY_RETENTION_DAYS", "PROCESSING_RETENTION_DAYS", "OCR", "ASR"]
    .map((name): [string, Record<string, string>, RegExp] => [`MIRABASE_${name}=bogus`, { [`MIRABASE_${name}`]: "bogus" }, new RegExp(`MIRABASE_${name}\\b`, "u")]),
  ["a port that is no number", { MIRABASE_PORT: "abc" }, /MIRABASE_PORT must be a port number/u],
])("%s stops the starter before the migration", async (_what, settings, message) => {
  await expect(prepareStarter(starter({ MIRABASE_DEVELOPER_API: "on", ...settings }))).rejects.toThrow(message)
  await expect(access(join(dir, "data"))).rejects.toThrow()
})

test.each<[what: string, settings: Record<string, string>]>([
  ["no model", {}],
  ["one model for everything", { LLM_BASE_URL: "http://127.0.0.1:1/v1", LLM_MODEL: "m" }],
  // Each role with a model of its own or none, and values that a start with that choice does not read.
  ["a model for answers only", { LLM_ANSWER_BASE_URL: "http://127.0.0.1:1/v1", LLM_ANSWER_MODEL: "m" }],
  ["a role turned off", { MIRABASE_LLM_DISTILL: "none", LLM_DISTILL_MODEL: "m" }],
  // The key arrives on standard input, which only the server reads.
  ["keys on standard input", { MIRABASE_SECRETS_STDIN: "1", MIRABASE_EMBEDDING: "dashscope", MIRABASE_RERANK: "dashscope" }],
])("%s gets to the database", async (_what, settings) => {
  await expect(prepareStarter(starter({ MIRABASE_DEVELOPER_API: "on", ...settings }))).rejects.toSatisfy(reachesDatabase)
})

test("with a plugin, only the names that it may register are left to the server", async () => {
  // Only the plugin's file can tell which names it registers, and the starter does not run it before the migration.
  const file = join(dir, "acme.mjs")
  await writeFile(file, "throw new Error('the starter ran the plugin')")
  const start = (settings: Record<string, string>) => prepareStarter(starter({ MIRABASE_DEVELOPER_API: "on", MIRABASE_PROVIDER_PLUGINS: file, ...settings }))
  const rerank = { MIRABASE_RERANK: "tei", MIRABASE_RERANK_URL: "http://127.0.0.1:1/rerank" }

  await expect(start({
    MIRABASE_LLM_ANSWER: "acme", MIRABASE_EMBEDDING: "acme", MIRABASE_RERANK: "acme", MIRABASE_OCR: "acme", MIRABASE_ASR: "acme",
  })).rejects.toSatisfy(reachesDatabase)
  await expect(start({ ...rerank, MIRABASE_RERANK_FALLBACK: "acme" })).rejects.toSatisfy(reachesDatabase)

  await expect(start({ MIRABASE_EMBEDDING: "local" })).rejects.toThrow(/MIRABASE_EMBED_URL is missing/u)
  await expect(start({ MIRABASE_RERANK: "tei" })).rejects.toThrow(/MIRABASE_RERANK_URL is missing/u)
  await expect(start({ MIRABASE_RERANK: "tei", MIRABASE_RERANK_FALLBACK: "acme" })).rejects.toThrow(/MIRABASE_RERANK_URL is missing/u)
  await expect(start({ ...rerank, MIRABASE_RERANK_FALLBACK: "jina" })).rejects.toThrow(/JINA_API_KEY is missing/u)
  await expect(start({ MIRABASE_PROVIDER_PLUGINS: "acme.mjs" })).rejects.toThrow(/"acme.mjs" must be an absolute path/u)
  await expect(start({ MIRABASE_PROVIDER_PLUGINS: `${file},${file}.gone` })).rejects.toThrow(/acme.mjs.gone" is not a file/u)
})

test("the demo learns which settings turn memories off", () => {
  const model = { LLM_BASE_URL: "http://127.0.0.1:1/v1", LLM_MODEL: "m" }
  expect(memoryExtraction(model)).toEqual({ memoriesConfigured: true, memoriesOff: [] })
  expect(memoryExtraction({})).toEqual({ memoriesConfigured: false, memoriesOff: [] })
  expect(memoryExtraction({ ...model, MIRABASE_LLM_DISTILL: "none" })).toEqual({ memoriesConfigured: true, memoriesOff: ["MIRABASE_LLM_DISTILL"] })
  expect(memoryExtraction({ ...model, MIRABASE_AUTO_DISTILL: "off" })).toEqual({ memoriesConfigured: true, memoriesOff: ["MIRABASE_AUTO_DISTILL"] })
  // With the setting removed, no model would be left; and a half-filled group that nothing reads now is no error.
  expect(memoryExtraction({ MIRABASE_LLM_DISTILL: "none" })).toEqual({ memoriesConfigured: false, memoriesOff: ["MIRABASE_LLM_DISTILL"] })
  expect(memoryExtraction({ ...model, MIRABASE_LLM_DISTILL: "none", LLM_DISTILL_MODEL: "m" }).memoriesOff).toEqual(["MIRABASE_LLM_DISTILL"])
})
