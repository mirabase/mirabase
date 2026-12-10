/**
 * Sets up the starter's models from inside the engine's image, for a machine without Bash (Windows without WSL). It
 * does what `scripts/setup-models.sh` does with the same presets, except restarting the stack (`models-setup.ts`):
 *
 *   docker compose -f compose.quickstart.yml run --rm --no-deps -v "${PWD}:/work" -e DEEPSEEK_API_KEY engine `
 *     node dist/ops/models-setup-cli.js --provider deepseek --env-path /work/.env
 *
 * Options: --provider <preset id, ollama, lmstudio or stand-in> (default: the first preset whose key variable is set, else an
 * Ollama on this machine; the stand-in, which is not a language model, only when named), --env-path (required; not `--env-file`, which Node reads even after the script name and exits on
 * when the file is missing), --presets (default: deploy/models/presets.json next to the env file),
 * --llm-model, --llm-base-url (a gateway that speaks the preset's API), --llm-api-key-env, --ocr off,
 * --transcription off, --stack starter|self-host, --ollama-url (default http://host.docker.internal:11434),
 * --lmstudio-url (default http://host.docker.internal:1234),
 * --no-check. The key is read from the named variable and never printed. After writing, the new settings are checked
 * with real calls, including a summary and a memory extraction (`models-check.ts`, --deep); the engine uses them after
 * `docker compose -f compose.quickstart.yml up -d --wait`.
 */

import { readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import { safeErrorText } from "../observability/redaction.js"
import { checkModels, formatModelRows } from "./models-check.js"
import {
  contextProbePrompt, keepOwnSettings, lmStudioChatModels, lmStudioChoice, managedNames, ollamaChatModels, ollamaChoice, ollamaContextVerdict,
  ollamaEffort, ollamaModelNamed, openAiContextVerdict, openAiReplyReasons, parsePresets,
  presetChoice, rewriteEnvFile, settingsOf, earlierFilesNote, standInChoice, STAND_IN_PROVIDER, STAND_IN_SETUP_NOTICE,
  STAND_IN_STARTER_ONLY, type PresetsFile, type SetupChoice,
} from "./models-setup.js"

/** A failure this command explains itself; its text holds no secret and is printed whole. */
class SetupError extends Error {}

const VALUED = new Set(["--provider", "--env-path", "--presets", "--llm-model", "--llm-base-url", "--llm-api-key-env", "--ocr",
  "--transcription", "--stack", "--ollama-url", "--lmstudio-url"])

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

/** One chat completion from LM Studio, not streamed. */
async function lmStudioChat(url: string, body: Record<string, unknown>, timeoutMs: number): Promise<Response> {
  return await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ stream: false, ...body }),
    signal: AbortSignal.timeout(timeoutMs),
  })
}

/** `none` when the model reasons before it replies and LM Studio turns that off for `reasoning_effort: "none"`. */
async function lmStudioEffort(url: string, model: string): Promise<string | undefined> {
  const ask = { model, max_tokens: 64, messages: [{ role: "user", content: "Reply with the single word ok." }] }
  const plain = await replyJson(await lmStudioChat(url, ask, 300_000))
  if (!openAiReplyReasons(plain)) return undefined
  const quiet = await lmStudioChat(url, { ...ask, reasoning_effort: "none" }, 300_000)
  const reply = await replyJson(quiet)
  if (quiet.ok && !openAiReplyReasons(reply)) return "none"
  console.log(`${model} reasons before every reply and LM Studio did not turn that off: summaries and memories take longer. \
The engine drops the reasoning from replies. To turn it off, use the model's own switch in LM Studio`)
  return undefined
}

async function lmStudioSetup(url: string, requested: string | undefined, stack: "starter" | "self-host"): Promise<SetupChoice> {
  const listed = await fetchJson(`${url}/v1/models`, {}, 3000).catch((error: unknown) => {
    throw new SetupError(`no LM Studio server answered at ${url} (${safeErrorText(error)}). In LM Studio, download a model and start \
the server (Developer, Start server; or 'lms server start'). Nothing was changed`)
  })
  const models = lmStudioChatModels(listed)
  if (models.length === 0) throw new SetupError("LM Studio has no chat model: download one in LM Studio first")
  const model = requested ?? (models.length === 1 ? models[0] : undefined)
  if (model === undefined) throw new SetupError(`LM Studio has several chat models (${models.join(" ")}): name one with --llm-model`)
  if (!models.includes(model)) throw new SetupError(`LM Studio has no model named ${model} (it has: ${models.join(" ")})`)
  console.log(`checking LM Studio's context size with one prompt of about 6,000 tokens (loading ${model} can take a few minutes)`)
  const probe = await lmStudioChat(url, { model, max_tokens: 1, messages: [{ role: "user", content: contextProbePrompt(String(Date.now())) }] }, 600_000)
  const verdict = openAiContextVerdict(probe.status, await replyJson(probe))
  if (verdict.kind === "refused") throw new SetupError(`LM Studio refused the context check: ${verdict.reason}. Nothing was changed`)
  if (verdict.kind === "too_small") {
    throw new SetupError(`LM Studio kept only ${verdict.counted === undefined ? "part" : String(verdict.counted)} of the prompt's ~6,000 \
tokens: the model is loaded with a context too small for a memory extraction. Load it with a context of 16384 tokens or more \
(LM Studio: My Models, the model's settings, Context Length; or lms load ${model} --context-length 16384) and run this again. \
Nothing was changed (docs/local-models.md)`)
  }
  const port = new URL(url).port || "1234"
  return lmStudioChoice(`http://host.docker.internal:${port}/v1`, model, await lmStudioEffort(url, model), stack)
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
  if (provider === "lmstudio") {
    return await lmStudioSetup(withoutTrailingSlashes(values.get("--lmstudio-url") ?? "http://host.docker.internal:1234"), values.get("--llm-model"), stack)
  }
  if (provider === STAND_IN_PROVIDER) {
    if (stack !== "starter") throw new SetupError(STAND_IN_STARTER_ONLY)
    return standInChoice()
  }
  const preset = presets.presets.find((entry) => entry.id === provider)
  if (preset === undefined) {
    throw new SetupError(`unknown provider ${provider} (one of: ${presets.presets.map((entry) => entry.id).join(", ")}, ollama, lmstudio, ${STAND_IN_PROVIDER})`)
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
  const current = await readFile(envFile, "utf8").catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return ""
    throw error
  })
  // A setting the operator set themselves stays theirs: it is not written, listed or checked with the preset's value.
  const choice = keepOwnSettings(await choose(presets, values, stack), current)
  const managed = managedNames(presets, choice)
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
