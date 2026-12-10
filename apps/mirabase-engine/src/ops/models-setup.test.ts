import { expect, test } from "vitest"

import {
  contextProbePrompt, envLine, keepOwnSettings, lmStudioChatModels, lmStudioChoice, managedNames, ollamaChatModels, ollamaChoice, ollamaContextVerdict, ollamaEffort, ollamaModelNamed, openAiContextVerdict, openAiReplyReasons, ownLocalSettingNames,
  parsePresets, presetChoice,
  rewriteEnvFile, settingsOf, standInChoice, EARLIER_FILES_NOTE, earlierFilesNote,
} from "./models-setup.js"

// The shape of deploy/models/presets.json, inline: the file lives outside the engine's package.
const PRESETS = parsePresets(JSON.stringify({
  format: "mirabase.model-presets/1",
  checked_at: "2026-12-08",
  presets: [
    { id: "openai", key_env: "OPENAI_API_KEY", alt_key_env: "", base_url: "https://api.openai.com/v1", protocol: "openai", model: "gpt-6-luna",
      settings: "LLM_REASONING_EFFORT=low LLM_JSON_RESPONSE_FORMAT=json_object", ocr: "=", asr: "https://api.openai.com/v1", asr_model: "whisper-1", verified_at: "" },
    { id: "dashscope", key_env: "DASHSCOPE_API_KEY", alt_key_env: "", base_url: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", protocol: "openai",
      model: "qwen3.7-flash", settings: "MIRABASE_SIDE_LLM_ENABLE_THINKING=off", ocr: "dashscope", asr: "dashscope", asr_model: "-", verified_at: "2026-12-20" },
    { id: "openrouter", key_env: "OPENROUTER_API_KEY", alt_key_env: "", base_url: "https://openrouter.ai/api/v1", protocol: "openai", model: "openai/gpt-6-luna",
      settings: 'LLM_EXTRA_BODY={"reasoning":{"effort":"low"}}', ocr: "=", asr: "-", asr_model: "-", verified_at: "" },
    { id: "anthropic", key_env: "ANTHROPIC_API_KEY", alt_key_env: "", base_url: "https://api.anthropic.com", protocol: "anthropic", model: "claude-haiku-4-5",
      settings: "", ocr: "https://api.anthropic.com/v1", asr: "-", asr_model: "-", verified_at: "" },
  ],
}))
const KEY = "sk-test-fixture"
const preset = (id: string) => {
  const found = PRESETS.presets.find((entry) => entry.id === id)
  if (found === undefined) throw new Error(`no preset ${id}`)
  return found
}
const ALL = { ocr: true, asr: true, stack: "starter" } as const

test("a file of another format, or a preset without a field, is refused with the reason", () => {
  expect(() => parsePresets('{"format": "other"}')).toThrow("not a mirabase.model-presets/1 file")
  expect(() => parsePresets('{"format": "mirabase.model-presets/1", "presets": [{"id": "x"}]}')).toThrow("preset 1 has no string field key_env")
})

test("a preset becomes the settings the Bash script writes, in its order", () => {
  const lines = settingsOf(presetChoice(PRESETS, preset("openai"), KEY, ALL)).map(([name, value]) => `${name}=${value}`)
  expect(lines).toEqual([
    "LLM_BASE_URL=https://api.openai.com/v1", "LLM_MODEL=gpt-6-luna", `LLM_API_KEY=${KEY}`,
    "LLM_REASONING_EFFORT=low", "LLM_JSON_RESPONSE_FORMAT=json_object",
    "MIRABASE_OCR_CMD=node /app/dist/recognition/openai-cli.js ocr {input}",
    "MIRABASE_WHISPER_CMD=node /app/dist/recognition/openai-cli.js asr {input}", "MIRABASE_ASR_MODEL=whisper-1",
    "MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS=10", "MIRABASE_AUTO_DISTILL_DELAY_SECONDS=30",
  ])
})

test("DashScope: its own recognition commands and key; anthropic: the protocol and a separate OCR endpoint", () => {
  const dashscope = settingsOf(presetChoice(PRESETS, preset("dashscope"), KEY, { ...ALL, stack: "self-host" }))
  expect(dashscope).toContainEqual(["MIRABASE_OCR_CMD", "node /app/dist/recognition/dashscope-cli.js ocr {input}"])
  expect(dashscope).toContainEqual(["DASHSCOPE_API_KEY", KEY])
  expect(dashscope.map(([name]) => name)).not.toContain("MIRABASE_AUTO_DISTILL_DELAY_SECONDS")
  const anthropic = settingsOf(presetChoice(PRESETS, preset("anthropic"), KEY, { ...ALL, ocr: true, asr: false }))
  expect(anthropic).toContainEqual(["LLM_PROTOCOL", "anthropic"])
  expect(anthropic).toContainEqual(["MIRABASE_OCR_BASE_URL", "https://api.anthropic.com/v1"])
})

test("--ocr off and --transcription off leave the recognition commands out; overrides replace model and URL", () => {
  const choice = presetChoice(PRESETS, preset("dashscope"), KEY,
    { ...ALL, ocr: false, asr: false, baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus" })
  const names = settingsOf(choice).map(([name]) => name)
  expect(names).not.toContain("MIRABASE_OCR_CMD")
  expect(names).not.toContain("MIRABASE_WHISPER_CMD")
  expect(settingsOf(choice).slice(0, 2)).toEqual([["LLM_BASE_URL", "https://dashscope.aliyuncs.com/compatible-mode/v1"], ["LLM_MODEL", "qwen-plus"]])
})

test("values are quoted the way Compose reads them", () => {
  expect(envLine("A", "https://x.example/v1")).toBe("A=https://x.example/v1")
  expect(envLine("A", "node /app/x.js ocr {input}")).toBe("A=node /app/x.js ocr {input}")
  expect(envLine("A", '{"reasoning":{"effort":"low"}}')).toBe(`A='{"reasoning":{"effort":"low"}}'`)
  expect(envLine("A", `it's $HOME "x"`)).toBe('A="it\'s \\$HOME \\"x\\""')
  expect(() => envLine("A", "a\nb")).toThrow("line break")
})

test("the settings file keeps other lines, loses earlier managed ones and every earlier header, and gets one block", () => {
  const deepseekLeftovers = "MIRABASE_PORT=4011\r\n# Models, written by scripts/setup-models.sh (deepseek). Run it again to change them.\nLLM_REASONING_EFFORT=low\n  LLM_MODEL=old\nLLM_TEMPERATURE=0.2\n"
  const choice = presetChoice(PRESETS, preset("openrouter"), KEY, ALL)
  const once = rewriteEnvFile(deepseekLeftovers, managedNames(PRESETS, choice), choice)
  const lines = once.split("\n")
  expect(lines.slice(0, 3)).toEqual(["MIRABASE_PORT=4011\r", "LLM_TEMPERATURE=0.2",
    "# Models, written by scripts/setup-models.sh (openrouter preset: model names checked 2026-12-08; not yet run by the maintainers with a live key). Run it again to change them."])
  expect(lines).toContain(`LLM_EXTRA_BODY='{"reasoning":{"effort":"low"}}'`)
  expect(lines.filter((line) => line.startsWith("LLM_REASONING_EFFORT"))).toEqual([])
  expect(rewriteEnvFile(once, managedNames(PRESETS, choice), choice)).toBe(once)
  expect(rewriteEnvFile("", managedNames(PRESETS, choice), choice).startsWith("# Models, written by")).toBe(true)
})

test("a verified preset says when it was run with a live key", () => {
  const choice = presetChoice(PRESETS, preset("dashscope"), KEY, ALL)
  expect(choice.note).toBe("model names checked 2026-12-08; run with a live key on 2026-12-20")
})

test("Ollama: chat models largest first without embedding models; thinking off for models that think", () => {
  const tags = { models: [
    { name: "llama3.2:3b", details: { parameter_size: "3.2B" } }, { name: "nomic-embed-text:latest", details: { parameter_size: "137M" } },
    { name: "qwen3:8b", details: { parameter_size: "8.2B" } }, { name: "mine:latest", details: {} }, { name: "smollm2:360m", details: { parameter_size: "361.82M" } },
  ] }
  expect(ollamaChatModels(tags)).toEqual([
    { name: "qwen3:8b", millions: 8200 }, { name: "llama3.2:3b", millions: 3200 }, { name: "smollm2:360m", millions: 361 }, { name: "mine:latest", millions: 0 },
  ])
  expect(ollamaChatModels("not json")).toEqual([])
  expect(ollamaEffort("qwen3:8b", { capabilities: ["completion", "thinking"] })).toBe("none")
  expect(ollamaEffort("gemma3:12b", { capabilities: ["completion", "vision"] })).toBeUndefined()
  expect(ollamaEffort("gpt-oss:20b", {})).toBe("low")
  expect(settingsOf(ollamaChoice("http://host.docker.internal:11434/v1", "qwen3:8b", "none", "self-host"))).toEqual([
    ["LLM_BASE_URL", "http://host.docker.internal:11434/v1"], ["LLM_MODEL", "qwen3:8b"], ["LLM_API_KEY", "local"],
    ["LLM_REASONING_EFFORT", "none"], ["LLM_JSON_RESPONSE_FORMAT", "json_object"],
    // One request at a time is Ollama's own default; a local server is waited for longer.
    ["LLM_MAX_INFLIGHT", "1"], ["LLM_IDLE_TIMEOUT_SECONDS", "600"], ["MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS", "120000"],
  ])
})

test("LM Studio: chat models without embedders, four requests at once, no JSON mode, thinking off only when asked", () => {
  expect(lmStudioChatModels({ data: [{ id: "qwen/qwen3-8b" }, { id: "text-embedding-bge-m3" }, { id: 7 }, "x"] })).toEqual(["qwen/qwen3-8b"])
  expect(lmStudioChatModels("not json")).toEqual([])
  expect(settingsOf(lmStudioChoice("http://host.docker.internal:1234/v1", "qwen/qwen3-8b", undefined, "self-host"))).toEqual([
    ["LLM_BASE_URL", "http://host.docker.internal:1234/v1"], ["LLM_MODEL", "qwen/qwen3-8b"], ["LLM_API_KEY", "local"],
    ["LLM_MAX_INFLIGHT", "4"], ["LLM_IDLE_TIMEOUT_SECONDS", "600"], ["MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS", "120000"],
  ])
  expect(settingsOf(lmStudioChoice("http://host.docker.internal:1234/v1", "m", "none", "self-host"))).toContainEqual(["LLM_REASONING_EFFORT", "none"])
  const reply = (message: Record<string, string>): unknown => ({ choices: [{ message }] })
  expect(openAiReplyReasons(reply({ content: "\n<think>\nhm\n</think>\nok" }))).toBe(true)
  expect(openAiReplyReasons(reply({ content: "ok", reasoning_content: "hm" }))).toBe(true)
  expect(openAiReplyReasons(reply({ content: "ok", reasoning_content: "" }))).toBe(false)
  expect(openAiReplyReasons(reply({ content: "use a <think> tag" }))).toBe(false)
  expect(openAiReplyReasons({ error: "no" })).toBe(false)
})

test("LM Studio: the context check reads usage.prompt_tokens and an error given as a string or an object", () => {
  expect(openAiContextVerdict(200, { usage: { prompt_tokens: 6312 } })).toEqual({ kind: "kept", counted: 6312 })
  expect(openAiContextVerdict(200, { usage: { prompt_tokens: 4096 } })).toEqual({ kind: "too_small", counted: 4096 })
  expect(openAiContextVerdict(400, { error: { message: "the model is loaded with context length of only 4096 tokens" } })).toEqual({ kind: "too_small", counted: undefined })
  expect(openAiContextVerdict(500, { error: "Failed to load model" })).toEqual({ kind: "refused", reason: "Failed to load model" })
})

test("the lines of a local server are managed: a later hosted preset removes them", () => {
  const names = managedNames({ checked_at: "2026-12-10", presets: [] }, standInChoice())
  for (const name of ["LLM_MAX_INFLIGHT", "LLM_IDLE_TIMEOUT_SECONDS"]) expect(names).toContain(name)
  const hosted = presetChoice(PRESETS, preset("openai"), KEY, ALL)
  const local = ollamaChoice("http://host.docker.internal:11434/v1", "qwen3:8b", "none", "starter")
  const afterLocal = rewriteEnvFile("MIRABASE_PORT=4011\n", managedNames(PRESETS, local), local)
  expect(afterLocal.split("\n")).toContain("MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS=120000")
  // Run again, the block is written once more and nothing is left twice.
  expect(rewriteEnvFile(afterLocal, managedNames(PRESETS, local), local)).toBe(afterLocal)
  expect(rewriteEnvFile(afterLocal, managedNames(PRESETS, hosted), hosted)).not.toMatch(/LLM_MAX_INFLIGHT|LLM_IDLE_TIMEOUT_SECONDS|MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS/u)
})

// Review 2026-12-10: the answer deadline was on the managed list, so `--provider openai` deleted an operator's own value.
test("an answer deadline the operator set themselves is never removed, and a local server's preset does not write over it", () => {
  const OWN = "MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS=45000"
  const hosted = presetChoice(PRESETS, preset("openai"), KEY, ALL)
  const local = lmStudioChoice("http://host.docker.internal:1234/v1", "qwen/qwen3-8b", undefined, "starter")
  const deadlines = (file: string): readonly string[] => file.split("\n").filter((line) => line.includes("ANSWER_DEADLINE_MS"))
  expect(managedNames(PRESETS, hosted)).not.toContain("MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS")
  expect(managedNames(PRESETS, local)).not.toContain("MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS")

  const afterHosted = rewriteEnvFile(`${OWN}\n`, managedNames(PRESETS, hosted), hosted)
  expect(deadlines(afterHosted)).toEqual([OWN])
  // The local server's preset leaves the name out: the operator's value stays the one in effect.
  const afterLocal = rewriteEnvFile(afterHosted, managedNames(PRESETS, local), local)
  expect(deadlines(afterLocal)).toEqual([OWN])
  expect(afterLocal.split("\n")).toContain("LLM_IDLE_TIMEOUT_SECONDS=600")
  expect(settingsOf(keepOwnSettings(local, afterHosted)).map(([name]) => name)).not.toContain("MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS")
  expect(keepOwnSettings(local, "MIRABASE_PORT=4011\n")).toBe(local)
  expect(deadlines(rewriteEnvFile(afterLocal, managedNames(PRESETS, hosted), hosted))).toEqual([OWN])

  // Only the line a local server's block was written with is the script's: another value in the block, the same
  // value outside a block and the same value under a hosted provider's header are the operator's.
  const block = rewriteEnvFile("", managedNames(PRESETS, local), local)
  const edited = block.replace("ANSWER_DEADLINE_MS=120000", "ANSWER_DEADLINE_MS=300000")
  expect(deadlines(rewriteEnvFile(edited, managedNames(PRESETS, hosted), hosted))).toEqual(["MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS=300000"])
  const apart = `${block}\n# mine\nMIRABASE_DEVELOPER_ANSWER_DEADLINE_MS=120000\n`
  expect(ownLocalSettingNames(apart)).toEqual(["MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS"])
  expect(deadlines(rewriteEnvFile(apart, managedNames(PRESETS, hosted), hosted))).toEqual(["MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS=120000"])
  const underHosted = `${afterHosted.replace(`${OWN}\n`, "")}MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS=120000\n`
  expect(deadlines(rewriteEnvFile(underHosted, managedNames(PRESETS, hosted), hosted))).toEqual(["MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS=120000"])
  expect(ownLocalSettingNames(block)).toEqual([])
})

test("Ollama: a name without a tag is the :latest model, as for 'ollama run'", () => {
  const models = [{ name: "qwen2.5:latest", millions: 494 }, { name: "qwen3:8b", millions: 8200 }, { name: "host:5000/team/m:latest", millions: 0 }]
  expect(ollamaModelNamed(models, "qwen2.5")?.name).toBe("qwen2.5:latest")
  expect(ollamaModelNamed(models, "qwen2.5:latest")?.name).toBe("qwen2.5:latest")
  expect(ollamaModelNamed(models, "qwen3")).toBeUndefined()
  expect(ollamaModelNamed(models, "qwen3:8b")?.name).toBe("qwen3:8b")
  expect(ollamaModelNamed(models, "qwen2.5:7b")).toBeUndefined()
  expect(ollamaModelNamed(models, "host:5000/team/m")?.name).toBe("host:5000/team/m:latest")
})

test("the context probe is about 6,000 tokens of plain words after a nonce", () => {
  const prompt = contextProbePrompt("123")
  expect(prompt.startsWith("123 the quick")).toBe(true)
  expect(prompt.split(" ").length).toBeGreaterThan(5500)
})

// The same reading as setup-models.sh's ollama_context_check.
test("the context probe's reply: a count decides; an error about the context is a small context; any other error is a refusal", () => {
  expect(ollamaContextVerdict(200, { prompt_eval_count: 6012 })).toEqual({ kind: "kept", counted: 6012 })
  expect(ollamaContextVerdict(200, { prompt_eval_count: 4096 })).toEqual({ kind: "too_small", counted: 4096 })
  // A model that does not load: raising the context would make it worse, so the reason is Ollama's own.
  const memory = "model requires more system memory (11.2 GiB) than is available (7.6 GiB)"
  expect(ollamaContextVerdict(500, { error: memory })).toEqual({ kind: "refused", reason: memory })
  expect(ollamaContextVerdict(500, { error: "x".repeat(300) })).toEqual({ kind: "refused", reason: "x".repeat(200) })
  expect(ollamaContextVerdict(400, { error: "the input length exceeds the context length" })).toEqual({ kind: "too_small", counted: undefined })
  // An error page that is not JSON names its status.
  expect(ollamaContextVerdict(502, undefined)).toEqual({ kind: "refused", reason: "HTTP 502" })
  expect(ollamaContextVerdict(500, { error: " " })).toEqual({ kind: "refused", reason: "HTTP 500" })
  expect(ollamaContextVerdict(200, {})).toEqual({ kind: "too_small", counted: 0 })
})

test("the note about earlier files is for a starter whose settings name no model or the stand-in, as the last LLM_MODEL line", () => {
  const starter = presetChoice(PRESETS, preset("openai"), KEY, ALL)
  expect(earlierFilesNote("", starter)).toBe(EARLIER_FILES_NOTE)
  expect(earlierFilesNote("MIRABASE_PORT=4011\n", starter)).toBe(EARLIER_FILES_NOTE)
  expect(earlierFilesNote("LLM_MODEL='stub-answer'\r\n", starter)).toBe(EARLIER_FILES_NOTE)
  expect(earlierFilesNote("LLM_MODEL=stub-answer\r\nLLM_MODEL=gpt-6-luna\r\n", starter)).toBeUndefined()
  expect(earlierFilesNote("# LLM_MODEL=gpt-6-luna\nLLM_MODEL=\n", starter)).toBe(EARLIER_FILES_NOTE)
  expect(earlierFilesNote("", { ...starter, stack: "self-host" })).toBeUndefined()
  expect(EARLIER_FILES_NOTE).not.toContain("&&")
})

// `setup-models.sh --provider stand-in`, for a machine without Bash. The export's tests compare the two tools' output.
test("the stand-in: the starter's stub service, a key that is no secret, background steps at once, and no note about earlier files", () => {
  const choice = standInChoice()
  expect(settingsOf(choice)).toEqual([
    ["LLM_BASE_URL", "http://stub-model:4414/v1"], ["LLM_MODEL", "stub-answer"], ["LLM_API_KEY", "stub-not-a-secret"],
    ["MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS", "0"], ["MIRABASE_AUTO_DISTILL_DELAY_SECONDS", "0"],
  ])
  // Coming from a real model, its settings and recognition commands go; other lines stay.
  const real = presetChoice(PRESETS, preset("openai"), KEY, ALL)
  const before = rewriteEnvFile("MIRABASE_PORT=4011\n", managedNames(PRESETS, real), real)
  const after = rewriteEnvFile(before, managedNames(PRESETS, choice), choice).split("\n")
  expect(after[0]).toBe("MIRABASE_PORT=4011")
  expect(after[1]).toBe("# Models, written by scripts/setup-models.sh (stand-in). Run it again to change them.")
  expect(after.filter((line) => /^(LLM_REASONING_EFFORT|MIRABASE_OCR_CMD|MIRABASE_WHISPER_CMD|MIRABASE_ASR_MODEL)=/u.test(line))).toEqual([])
  expect(after.filter((line) => line.startsWith("LLM_API_KEY="))).toEqual(["LLM_API_KEY=stub-not-a-secret"])
  // The stand-in is not a real model: the files stored so far still wait for one.
  expect(earlierFilesNote("", choice)).toBeUndefined()
  expect(earlierFilesNote("LLM_MODEL=stub-answer\n", choice)).toBeUndefined()
  // And a real model after it is the first real one.
  expect(earlierFilesNote(after.join("\n"), real)).toBe(EARLIER_FILES_NOTE)
})
