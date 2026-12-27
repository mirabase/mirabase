import { expect, test } from "vitest"

import { checkSettings, reportSettings, type SettingsWarning } from "./check.js"

const silent: SettingsWarning = () => undefined

test("every value the engine refuses is named at once", () => {
  const env = { MIRABASE_WORKERS: "17", MIRABASE_EMBED_DIM: "4", MIRABASE_DB_POOL_SIZE: "20" }
  expect(() => { reportSettings(env, silent) }).toThrow(
    "2 settings are invalid:\n"
    + "  MIRABASE_WORKERS=17 is invalid; expected an integer from 1 to 16 (default 4)\n"
    + "  MIRABASE_EMBED_DIM=4 is invalid; expected an integer from 8 to 4096 (default 1024)",
  )
  // One mistake reads as it always did.
  expect(() => { reportSettings({ MIRABASE_WORKERS: "17" }, silent) }).toThrow(/^MIRABASE_WORKERS=17 is invalid/u)
})

test("a value that is ignored, or belongs to a feature that may be off, is a warning", () => {
  const report = checkSettings({ LLM_PROTOCOL: "opnai", LLM_TEMPERATURE: "warm", MIRABASE_RERANK_BATCH_LIMIT: "0" })
  expect(report.refused).toEqual([])
  expect(report.invalid.map((problem) => problem.split(" ")[0])).toEqual(["LLM_PROTOCOL=opnai", "LLM_TEMPERATURE=warm", "MIRABASE_RERANK_BATCH_LIMIT=0"])
})

test("an unknown MIRABASE_ name is reported by name, with the closest known one", () => {
  const { unknown } = checkSettings({ MIRABASE_WORKER: "8", MIRABASE_EMBED_DIMENSION_SIZE: "secret-value", MIRABASE_DB_POOLSIZE: "" })
  // An empty value sets nothing.
  expect(unknown).toEqual([{ name: "MIRABASE_WORKER", closest: "MIRABASE_WORKERS" }, { name: "MIRABASE_EMBED_DIMENSION_SIZE" }])
})

test("a name that only a README or an example mentions is unknown, and a correction is always a name the engine reads", () => {
  const { unknown } = checkSettings({
    // The Go SDK's README names the first; the second is one letter from it, the third one letter from a Compose name.
    MIRABASE_WEBHOOK_SECRET: "x", MIRABASE_WEBHOOK_SECRETT: "x", MIRABASE_ENGINE_MEMORYY: "3g",
  })
  expect(unknown).toEqual([{ name: "MIRABASE_WEBHOOK_SECRET" }, { name: "MIRABASE_WEBHOOK_SECRETT" }, { name: "MIRABASE_ENGINE_MEMORYY" }])
})

test("names that belong to other parts of a deployment are known", () => {
  expect(checkSettings({
    // The Compose files read these from the same `.env`; the clients and the MCP server read the next two.
    MIRABASE_IMAGE: "x", MIRABASE_ENGINE_MEMORY: "3g", MIRABASE_API_URL: "http://a", MIRABASE_SPACE: "s",
    // The operator chooses the last part.
    MIRABASE_KNOWLEDGE_REPO_KEY_HANDBOOK: "k",
    // Kubernetes writes these for a Service called `mirabase` or `mirabase-engine`.
    MIRABASE_SERVICE_HOST: "10.0.0.1", MIRABASE_ENGINE_SERVICE_PORT_HTTP: "4010", MIRABASE_ENGINE_PORT: "tcp://10.0.0.1:4010",
    MIRABASE_PORT_4010_TCP_ADDR: "10.0.0.1", MIRABASE_PORT_4010_TCP: "tcp://10.0.0.1:4010",
    // Not ours.
    PATH: "/bin", ACME_WORKER: "1",
  }).unknown).toEqual([])
})

test("unknown names and ignored values are warnings, and an unknown name comes without its value", () => {
  const warnings: unknown[] = []
  reportSettings({ MIRABASE_WORKER: "hunter2", LLM_PROTOCOL: "opnai" }, (event, fields) => { warnings.push({ event, ...fields }) })
  expect(warnings).toEqual([
    { event: "startup.invalid_setting", problem: "LLM_PROTOCOL=opnai is invalid; expected openai, anthropic or gemini (default openai)" },
    {
      event: "startup.unknown_setting", variable: "MIRABASE_WORKER",
      hint: "the engine does not read MIRABASE_WORKER. Did you mean MIRABASE_WORKERS? All variables: docs/environment-variables.md",
    },
  ])
})
