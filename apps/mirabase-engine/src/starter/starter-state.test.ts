import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inspect } from "node:util"

import { afterEach, beforeEach, expect, test } from "vitest"

import { resolveApiKeySealRing, resolveWebhookSecretKey } from "../developer-api/config.js"
import { starterApiUrl, starterBanner, starterForm, standInRoles } from "./starter-serve.js"
import { standInNotice } from "./stand-in-notice.js"
import { applySecrets, loadOrCreateSecrets, readCredentials, readSecrets, shellQuote, writeCredentials } from "./starter-state.js"

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mirabase-starter-"))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

test("secrets are generated once, private, and read back unchanged", async () => {
  const first = await loadOrCreateSecrets(join(dir, "starter"))
  expect(first.created).toBe(true)
  expect(first.secrets.objectKeySecret).toMatch(/^[0-9a-f]{64}$/u)
  expect((await stat(join(dir, "starter", "secrets.json"))).mode & 0o777).toBe(0o600)
  const second = await loadOrCreateSecrets(join(dir, "starter"))
  expect(second).toEqual({ secrets: first.secrets, created: false })
})

test("a side command reads the secrets without creating them", async () => {
  expect(await readSecrets(join(dir, "starter"))).toBeUndefined()
  await expect(stat(join(dir, "starter"))).rejects.toThrow()
  const { secrets } = await loadOrCreateSecrets(join(dir, "starter"))
  expect(await readSecrets(join(dir, "starter"))).toEqual(secrets)
})

test("a damaged secrets file stops the start instead of being replaced", async () => {
  await loadOrCreateSecrets(dir)
  await writeFile(join(dir, "secrets.json"), "{\"operatorKey\": \"\"}")
  await expect(loadOrCreateSecrets(dir)).rejects.toThrow(/not a starter secrets file/u)
})

test("a starter file that is not JSON is named, and nothing of its text is repeated", async () => {
  const text = "op-key-0123456789"
  for (const damaged of [text, `[${text}`, `{"operatorKey":"${text}`]) {
    for (const [file, read] of [["secrets.json", readSecrets], ["secrets.json", loadOrCreateSecrets], ["credentials.json", readCredentials]] as const) {
      await writeFile(join(dir, file), damaged)
      const error = await read(dir).then(() => undefined, (reason: unknown) => reason)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toBe(`${join(dir, file)} is not valid JSON`)
      // Node quotes the start of the text in its own error, and `op-key` would be in the stack or the cause too.
      expect(inspect(error)).not.toContain("op-key")
      expect(await readFile(join(dir, file), "utf8")).toBe(damaged)
    }
  }
})

test("a variable the deployment sets wins over the generated secret", async () => {
  const { secrets } = await loadOrCreateSecrets(dir)
  const env: NodeJS.ProcessEnv = { MIRABASE_OBJECT_STORE_KEY_SECRET: "operator-managed", MIRABASE_API_KEY: " " }
  applySecrets(env, secrets)
  expect(env["MIRABASE_OBJECT_STORE_KEY_SECRET"]).toBe("operator-managed")
  expect(env["MIRABASE_API_KEY"]).toBe(secrets.operatorKey)
  expect(env["MIRABASE_ACCOUNT_MEMORY_KEY_SECRET"]).toBe(secrets.memoryKeySecret)
})

test("the seal ring is generated, added to a file written before it, and can be turned off", async () => {
  const { secrets } = await loadOrCreateSecrets(dir)
  expect(secrets.apiKeySealKeys).toMatch(/^k1:[A-Za-z0-9+/]{43}=$/u)
  // A file from an earlier starter: the ring is added, nothing else changes.
  const { apiKeySealKeys: _ring, ...older } = secrets
  await writeFile(join(dir, "secrets.json"), JSON.stringify(older))
  const upgraded = await loadOrCreateSecrets(dir)
  expect(upgraded.created).toBe(false)
  expect(upgraded.secrets).toMatchObject(older)
  expect(upgraded.secrets.apiKeySealKeys).toMatch(/^k1:/u)
  expect((await readSecrets(dir))?.apiKeySealKeys).toBe(upgraded.secrets.apiKeySealKeys)
  const filled: NodeJS.ProcessEnv = {}
  applySecrets(filled, upgraded.secrets)
  expect(filled["MIRABASE_API_KEY_SEAL_KEYS"]).toBe(upgraded.secrets.apiKeySealKeys)
  // Empty is the operator's "off", unlike the other secrets.
  const off: NodeJS.ProcessEnv = { MIRABASE_API_KEY_SEAL_KEYS: "" }
  applySecrets(off, upgraded.secrets)
  expect(off["MIRABASE_API_KEY_SEAL_KEYS"]).toBe("")
})

test("the webhook key is generated, added to an older file beside its other secrets, and can be turned off", async () => {
  const { secrets } = await loadOrCreateSecrets(dir)
  expect(Buffer.from(secrets.webhookSecretKey ?? "", "base64")).toHaveLength(32)
  expect(secrets.apiKeySealKeys).not.toContain(secrets.webhookSecretKey)
  const env: NodeJS.ProcessEnv = { MIRABASE_DEVELOPER_API: "on" }
  applySecrets(env, secrets)
  // The engine takes the generated values as they are.
  expect(resolveWebhookSecretKey(env)?.toString("base64")).toBe(secrets.webhookSecretKey)
  expect(resolveApiKeySealRing(env)).toBeDefined()

  const { webhookSecretKey: _key, ...older } = secrets
  await writeFile(join(dir, "secrets.json"), JSON.stringify(older), { mode: 0o600 })
  const upgraded = await loadOrCreateSecrets(dir)
  expect(upgraded).toMatchObject({ created: false, secrets: older })
  expect(upgraded.secrets.webhookSecretKey).toMatch(/^[A-Za-z0-9+/]{43}=$/u)
  expect((await stat(join(dir, "secrets.json"))).mode & 0o777).toBe(0o600)
  // Kept from then on: a new key could not open the signing secrets of the webhooks made with this one.
  expect((await loadOrCreateSecrets(dir)).secrets).toEqual(upgraded.secrets)

  for (const value of ["", "operator-managed"]) {
    const set: NodeJS.ProcessEnv = { MIRABASE_DEVELOPER_WEBHOOK_SECRET_KEY: value }
    applySecrets(set, upgraded.secrets)
    expect(set["MIRABASE_DEVELOPER_WEBHOOK_SECRET_KEY"]).toBe(value)
  }
})

test("shellQuote keeps spaces, dollars and quotes literal in a POSIX shell", () => {
  expect(shellQuote("plain")).toBe("'plain'")
  expect(shellQuote("two words $HOME")).toBe("'two words $HOME'")
  expect(shellQuote("a'b $HOME")).toBe("'a'\\''b $HOME'")
  expect(shellQuote("it's Bob's")).toBe("'it'\\''s Bob'\\''s'")
  expect(shellQuote("")).toBe("''")
})

test("credentials round-trip and are private", async () => {
  expect(await readCredentials(dir)).toBeUndefined()
  const credentials = { api_url: "http://127.0.0.1:4010", api_key: "mb_live_x", tenant_id: "local", space_id: "col_1", key_id: "key_1" }
  await writeCredentials(dir, credentials)
  expect(await readCredentials(dir)).toEqual(credentials)
  expect((await stat(join(dir, "credentials.json"))).mode & 0o777).toBe(0o600)
  expect(JSON.parse(await readFile(join(dir, "credentials.json"), "utf8"))).toEqual(credentials)
})

test("the banner never prints the whole key: a prefix on the start that created it, and names the model mode", () => {
  const credentials = { api_url: "http://127.0.0.1:4010", api_key: ["mb_live", "secretsecretsecret"].join("_"), tenant_id: "local", space_id: "col_1", key_id: "key_1" }
  const lock = {} as never
  const env = { MIRABASE_PUBLIC_BASE_URL: "http://127.0.0.1:4010/" }
  expect(starterApiUrl(env)).toBe("http://127.0.0.1:4010")
  expect(starterApiUrl({ MIRABASE_PORT: "5000" })).toBe("http://127.0.0.1:5000")
  const first = starterBanner({ credentials, openedTenant: true, lock }, env)
  expect(first).toContain("mb_live_secr…")
  expect(first).not.toContain("mb_live_secretsecretsecret")
  expect(first).toContain("Answers:    no model")
  expect(first).toContain("Embeddings: not configured")
  expect(first).toContain("Not for real data")
  const later = starterBanner({ credentials, openedTenant: false, lock }, { ...env, LLM_BASE_URL: "http://stub:4414/v1", LLM_MODEL: "stub-answer" })
  expect(later).not.toContain("mb_live_secr")
  expect(later).toContain("NOT a language model")
  expect(later).toContain("./scripts/setup-models.sh")
  // The model of the answers is named, not `LLM_MODEL`: here they have an endpoint of their own.
  const own = { LLM_ANSWER_BASE_URL: "https://answers.example/v1", LLM_ANSWER_MODEL: "answerer" }
  const banner = (more: Record<string, string>): string => starterBanner({ credentials, openedTenant: false, lock }, { ...env, ...more })
  expect(banner(own)).toContain("Answers:    answerer")
  expect(banner({ LLM_BASE_URL: "https://api.example/v1" })).toContain("Answers:    incomplete LLM configuration: missing LLM_MODEL")
  const bundled = { MIRABASE_EMBEDDING: "local", MIRABASE_EMBED_URL: "http://embeddings:8080/v1", MIRABASE_EMBED_MODEL: "qwen3-embedding-0.6b" }
  expect(starterBanner({ credentials, openedTenant: false, lock }, { ...env, ...bundled })).toContain("qwen3-embedding-0.6b, running on this machine")
  expect(starterBanner({ credentials, openedTenant: false, lock }, { ...env, MIRABASE_EMBEDDING: "hash" })).toContain("offline (hash)")
})

const STUB = { LLM_BASE_URL: "http://stub:4414/v1", LLM_MODEL: "stub-answer" }
const REAL = { LLM_BASE_URL: "https://api.example/v1", LLM_MODEL: "some-model" }
const REAL_ANSWERS = { LLM_ANSWER_BASE_URL: "https://answers.example/v1", LLM_ANSWER_MODEL: "answerer" }
const REAL_MEMORIES = { LLM_DISTILL_BASE_URL: "https://distill.example/v1", LLM_DISTILL_MODEL: "distiller" }

test("the stand-in is looked for in both roles, and the notice names the one that uses it", () => {
  expect(standInRoles(STUB)).toEqual({ answers: true, memories: true })
  expect(standInRoles({ ...STUB, ...REAL_ANSWERS })).toEqual({ answers: false, memories: true })
  expect(standInRoles({ ...STUB, ...REAL_MEMORIES })).toEqual({ answers: true, memories: false })
  for (const env of [{}, REAL, { LLM_MODEL: "stub-answer" }, { ...STUB, ...REAL_ANSWERS, ...REAL_MEMORIES }]) {
    expect(standInRoles(env)).toEqual({ answers: false, memories: false })
    expect(standInNotice(standInRoles(env))).toEqual([])
  }
  const notice = (env: Record<string, string>): string => standInNotice(standInRoles(env)).join("\n")
  for (const env of [STUB, { ...STUB, ...REAL_ANSWERS }, { ...STUB, ...REAL_MEMORIES }]) {
    expect(notice(env)).toContain("NOT a language model")
    expect(notice(env)).toContain("./scripts/setup-models.sh")
  }
  expect(notice(STUB)).toMatch(/an answer is .* and a memory is/u)
  expect(notice({ ...STUB, ...REAL_ANSWERS })).toMatch(/for memories[^]*each memory is a sentence copied from the file/u)
  expect(notice({ ...STUB, ...REAL_ANSWERS })).not.toContain("answer")
  expect(notice({ ...STUB, ...REAL_MEMORIES })).toMatch(/for answers[^]*each answer is the best-matching sentence/u)
  expect(notice({ ...STUB, ...REAL_MEMORIES })).not.toContain("memory")
})

test("the banner names what makes the memories when it is not what answers", () => {
  const banner = (env: Record<string, string>): string => starterBanner({ credentials: undefined, openedTenant: false, lock: {} as never }, env)
  for (const env of [{}, REAL, STUB]) expect(banner(env)).not.toContain("Memories:")

  const copied = banner({ ...STUB, ...REAL_ANSWERS })
  expect(copied).toContain("Answers:    answerer\n")
  expect(copied).toMatch(/Memories: {3}the stand-in .*NOT a language model: each memory is a sentence copied from the file\.\n.*Choose a real model before you import your own files/u)

  const quoted = banner({ ...STUB, ...REAL_MEMORIES })
  expect(quoted).toMatch(/Answers: {4}the stand-in .*NOT a language model: each answer is a quoted sentence\.\n/u)
  expect(quoted).toContain("Memories:   distiller\n")
  expect(quoted).not.toContain("a memory is")

  const memoriesOnly = banner(REAL_MEMORIES)
  expect(memoriesOnly).toContain("answers return 503")
  expect(memoriesOnly).not.toContain("memories are extracted")
  expect(memoriesOnly).toContain("Memories:   distiller\n")

  expect(banner(REAL_ANSWERS)).toContain("Memories:   no model yet; no memories extracted.\n")
})

test("the banner names the commands of the form the starter runs in", () => {
  const credentials = { api_url: "http://127.0.0.1:4010", api_key: "mb_live_x", tenant_id: "local", space_id: "col_1", key_id: "key_1" }
  const lock = {} as never
  const compose = starterBanner({ credentials, openedTenant: false, lock }, {})
  expect(starterForm({})).toBe("compose")
  expect(compose).toContain("docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env")
  expect(compose).toContain("./scripts/setup-models.sh")
  expect(compose).not.toContain("docker exec <container>")

  const env = { MIRABASE_STARTER_FORM: "all-in-one" }
  expect(starterForm(env)).toBe("all-in-one")
  const allInOne = starterBanner({ credentials, openedTenant: false, lock }, env)
  expect(allInOne).toContain('eval "$(docker exec <container> /opt/mirabase/all-in-one/start.sh env)"')
  expect(allInOne).toContain("set LLM_BASE_URL, LLM_MODEL and LLM_API_KEY on docker run")
  expect(allInOne).not.toContain("compose.quickstart.yml")
  expect(allInOne).not.toContain("setup-models.sh")
  expect(allInOne).toContain("docker exec <container> node /app/dist/starter/main.js demo")
  expect(allInOne).not.toContain("fixed database passwords")
  const standIn = starterBanner({ credentials, openedTenant: false, lock }, { ...env, LLM_BASE_URL: "http://stub:4414/v1", LLM_MODEL: "stub-answer" })
  expect(standIn).toContain("NOT a language model")
  expect(standIn).not.toContain("setup-models.sh")
})
