/**
 * Sets up the starter's models from inside the engine's image, for a machine without Bash (Windows without WSL). It
 * does what `scripts/setup-models.sh` does with the same presets, except restarting the stack (`models-setup.ts`):
 *
 *   docker compose -f compose.quickstart.yml run --rm --no-deps -v "${PWD}:/work" -e DEEPSEEK_API_KEY engine `
 *     node dist/ops/models-setup-cli.js --provider deepseek --env-path /work/.env
 *
 * Options: --provider <preset id, ollama or stand-in> (default: the first preset whose key variable is set, else an
 * Ollama on this machine; the stand-in, which is not a language model, only when named), --env-path (required; not `--env-file`, which Node reads even after the script name and exits on
 * when the file is missing), --presets (default: deploy/models/presets.json next to the env file),
 * --llm-model, --llm-base-url (a gateway that speaks the preset's API), --llm-api-key-env, --ocr off,
 * --transcription off, --stack starter|self-host, --ollama-url (default http://host.docker.internal:11434),
 * --no-check. The key is read from the named variable and never printed. After writing, the new settings are checked
 * with real calls, including a summary and a memory extraction (`models-check.ts`, --deep); the engine uses them after
 * `docker compose -f compose.quickstart.yml up -d --wait`.
 */

import { readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import { safeErrorText } from "../observability/redaction.js"
import { checkModels, formatModelRows } from "./models-check.js"
import {
  contextProbePrompt, managedNames, ollamaChatModels, ollamaChoice, ollamaContextVerdict, ollamaEffort, ollamaModelNamed, parsePresets,
  presetChoice, rewriteEnvFile, settingsOf, earlierFilesNote, standInChoice, STAND_IN_PROVIDER, STAND_IN_SETUP_NOTICE,
  STAND_IN_STARTER_ONLY, type PresetsFile, type SetupChoice,
} from "./models-setup.js"

/** A failure this command explains itself; its text holds no secret and is printed whole. */
class SetupError extends Error {}

const VALUED = new Set(["--provider", "--env-path", "--presets", "--llm-model", "--llm-base-url", "--llm-api-key-env", "--ocr",
  "--transcription", "--stack", "--ollama-url"])

function parseArgs(argv: readonly string[]): { readonly values: ReadonlyMap<string, string>; readonly flags: ReadonlySet<string> } {
  const values = new Map<string, string>()
  const flags = new Set<string>()
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ""
    if (VALUED.has(arg)) {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith("--")) throw new SetupError(`${arg} needs a value`)
      values.set(arg, value)
      index += 1
    } else if (arg === "--no-check") flags.add(arg)
    else throw new SetupError(`unknown option ${arg}`)
  }
  return { values, flags }
}

async function fetchJson(url: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  const body: unknown = await response.json()
  return body
}

/** The reply's JSON, or `undefined` for a body that is not JSON (an error page); the caller then goes by the status. */
async function replyJson(response: Response): Promise<unknown> {
  const text = await response.text()
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** One prompt of about 6,000 tokens: Ollama gives OpenAI-style calls the server's context and drops what exceeds it. */
async function checkOllamaContext(ollamaUrl: string, model: string): Promise<void> {
  console.log(`checking Ollama's context size with one prompt of about 6,000 tokens (loading ${model} can take a few minutes)`)
  const response = await fetch(`${ollamaUrl}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model, stream: false, options: { num_predict: 1 },
      // A new start on every run: Ollama does not count the tokens it still has cached from an earlier call.
      messages: [{ role: "user", content: contextProbePrompt(String(Date.now())) }],
    }),
    signal: AbortSignal.timeout(600_000),
  })
  // An error reply (a model that does not load, say) is not a small context: the advice below would not help it.
  const verdict = ollamaContextVerdict(response.status, await replyJson(response))
  if (verdict.kind === "kept") return
  if (verdict.kind === "refused") throw new SetupError(`Ollama refused the context check: ${verdict.reason}. Nothing was changed`)
  throw new SetupError(`Ollama kept only ${verdict.counted === undefined ? "part" : String(verdict.counted)} of the prompt's ~6,000 \
tokens: its context is too small for a memory extraction. Set the server's context to 16384 or more (the Ollama app: Settings, \
Context length; or OLLAMA_CONTEXT_LENGTH=16384), restart Ollama and run this again. Nothing was changed (docs/configuration.md, "Ollama")`)
}

/**
 * `fallback`: no `--provider` was given and no preset's key reached the container, so Ollama is only the last resort. If
 * it does not answer either, the message names both, since that user may not know Ollama was tried.
 */
async function ollamaSetup(ollamaUrl: string, requested: string | undefined, stack: "starter" | "self-host", fallback: boolean): Promise<SetupChoice> {
  const tags = await fetchJson(`${ollamaUrl}/api/tags`, {}, 3000).catch((error: unknown) => {
    if (!fallback) throw error
    throw new SetupError(`no provider key reached the container and no Ollama answered at ${ollamaUrl} (${safeErrorText(error)}). \
Set a provider's key in your shell and pass it with -e and the variable's name, or start Ollama. Nothing was changed`)
  })
  const models = ollamaChatModels(tags)
  const model = requested ?? models[0]?.name
  if (model === undefined) throw new SetupError("Ollama has no chat model: 'ollama pull qwen3:8b' first")
  const size = ollamaModelNamed(models, model)
  if (size === undefined) throw new SetupError(`Ollama has no model named ${model} (it has: ${models.map((entry) => entry.name).join(", ")})`)
  const named = size.name
  if (size.millions > 0 && size.millions < 7000) console.log(`${named} is smaller than 7B parameters: memories often come back malformed`)
  const show = await fetchJson(`${ollamaUrl}/api/show`, { method: "POST", body: JSON.stringify({ model: named }) }, 10_000).catch(() => ({}))
  await checkOllamaContext(ollamaUrl, named)
  const port = new URL(ollamaUrl).port || "11434"
  return ollamaChoice(`http://host.docker.internal:${port}/v1`, named, ollamaEffort(named, show), stack)
}

function keyOf(env: NodeJS.ProcessEnv, names: readonly string[]): { readonly name: string; readonly key: string } | undefined {
  for (const name of names) {
    const key = name === "" ? "" : env[name]?.trim() ?? ""
    if (key !== "") return { name, key }
  }
  return undefined
}

/** Drops trailing slashes without a regex: `/\/+$/` is quadratic on a long run of slashes. */
function withoutTrailingSlashes(url: string): string {
  let end = url.length
  while (end > 0 && url[end - 1] === "/") end -= 1
  return url.slice(0, end)
}

async function choose(presets: PresetsFile, values: ReadonlyMap<string, string>, stack: "starter" | "self-host"): Promise<SetupChoice> {
  const ollamaUrl = withoutTrailingSlashes(values.get("--ollama-url") ?? "http://host.docker.internal:11434")
  const named = values.get("--provider")
  const keyEnv = values.get("--llm-api-key-env")
  const provider = named
    ?? presets.presets.find((preset) => keyOf(process.env, keyEnv === undefined ? [preset.key_env, preset.alt_key_env] : [keyEnv]) !== undefined)?.id
    ?? "ollama"
  if (provider === "ollama") return await ollamaSetup(ollamaUrl, values.get("--llm-model"), stack, named === undefined)
  if (provider === STAND_IN_PROVIDER) {
    if (stack !== "starter") throw new SetupError(STAND_IN_STARTER_ONLY)
    return standInChoice()
  }
  const preset = presets.presets.find((entry) => entry.id === provider)
  if (preset === undefined) {
    throw new SetupError(`unknown provider ${provider} (one of: ${presets.presets.map((entry) => entry.id).join(", ")}, ollama, ${STAND_IN_PROVIDER})`)
  }
  const found = keyOf(process.env, keyEnv === undefined ? [preset.key_env, preset.alt_key_env] : [keyEnv])
  if (found === undefined) {
    throw new SetupError(`no key for ${provider}: set ${keyEnv ?? preset.key_env} in your shell and pass it with -e ${keyEnv ?? preset.key_env}`)
  }
  const model = values.get("--llm-model")
  const baseUrl = values.get("--llm-base-url")
  return presetChoice(presets, preset, found.key, {
    ...(model === undefined ? {} : { model }), ...(baseUrl === undefined ? {} : { baseUrl }),
    ocr: values.get("--ocr") !== "off", asr: values.get("--transcription") !== "off", stack,
  })
}

async function main(): Promise<number> {
  const { values, flags } = parseArgs(process.argv.slice(2))
  const envFile = values.get("--env-path")
  if (envFile === undefined) throw new SetupError("--env-path is required (the starter's is /work/.env when the checkout is mounted at /work)")
  const stack = values.get("--stack") ?? "starter"
  if (stack !== "starter" && stack !== "self-host") throw new SetupError("--stack must be starter or self-host")
  const presets = parsePresets(await readFile(values.get("--presets") ?? join(dirname(envFile), "deploy/models/presets.json"), "utf8"))
  const choice = await choose(presets, values, stack)
  const managed = managedNames(presets, choice)
  const current = await readFile(envFile, "utf8").catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return ""
    throw error
  })
  // Read from the file as it was: after the write its LLM_MODEL is the new model's.
  const note = earlierFilesNote(current, choice)
  if (note !== undefined) console.log(note)
  const temporary = `${envFile}.${String(process.pid)}.tmp`
  await writeFile(temporary, rewriteEnvFile(current, managed, choice), { mode: 0o600 })
  await rename(temporary, envFile)
  const written = settingsOf(choice)
  console.log(`wrote ${envFile}: ${choice.model} at ${choice.baseUrl} (${choice.provider}${choice.note === "" ? "" : `; ${choice.note}`})`)
  const compose = stack === "starter" ? "docker compose -f compose.quickstart.yml" : "docker compose"
  if (choice.provider === STAND_IN_PROVIDER) {
    // Nothing to call: the stand-in is a process of the starter, and the check does not call it either.
    console.log(`  ${written.map(([name]) => name).join(", ")} (no secret in them)`)
    console.log(`apply them: ${compose} up -d --wait`)
    console.log(STAND_IN_SETUP_NOTICE)
    return 0
  }
  console.log(`  ${written.map(([name]) => name).join(", ")} (the key is in it, keep it out of version control)`)
  if (flags.has("--no-check")) return 0
  // The new settings over this container's environment, which still holds the old file's: a name the run manages and
  // no longer writes must not be checked with its old value.
  const env: Record<string, string | undefined> = { ...process.env }
  for (const name of managed) delete env[name]
  for (const [name, value] of written) env[name] = value
  console.log("checking the new settings: a short call to each model, then a summary and a memory extraction of a sample")
  const rows = (await checkModels(env, {}, { deep: true })).filter((row) => row.slot.startsWith("llm") || row.slot.startsWith("deep"))
  console.log(formatModelRows(rows))
  console.log(`apply them: ${compose} up -d --wait`)
  return rows.some((row) => row.status === "failed") ? 1 : 0
}

try {
  process.exitCode = await main()
} catch (error) {
  console.error("models setup failed:", error instanceof SetupError ? error.message : safeErrorText(error))
  process.exitCode = 1
}
