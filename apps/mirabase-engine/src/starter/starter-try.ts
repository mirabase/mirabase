import { type Json, jsonRequest as json, starterCall, type StarterCall, StarterHttpError } from "./starter-api.js"
import type { StarterCredentials } from "./starter-state.js"

/**
 * The starter's `try`: one question to a file of the person's own. It saves the file in the default Space, waits until
 * it is indexed, and prints a cited answer. Without an answer model it prints the closest passages of that file, which
 * need no model and no key, and says that they are passages.
 */

/** The largest file one `PUT` takes (docs/api.md); a larger one goes through an upload, which the CLI does. */
export const TRY_MAX_BYTES = 16 * 1024 * 1024
const PASSAGES = 3
const PASSAGE_CHARS = 320
const PASSAGE_LINES = 6

export type TryRequest = { readonly name: string; readonly question: string }

export type TryOptions = TryRequest & {
  readonly bytes: Uint8Array
  readonly credentials: StarterCredentials
  readonly localUrl: string
  readonly write: (line: string) => void
  readonly modelConfigured: boolean
  /** Whether the answers come from the stand-in, which is not a language model. */
  readonly standIn?: boolean
  readonly form?: "compose" | "all-in-one"
  /** How long to wait for a file to be indexed (default 10 minutes: embeddings run on this machine's CPU). */
  readonly indexTimeoutMs?: number
  readonly pollMs?: number
  readonly fetch?: typeof fetch
}

/** `[--name NAME] QUESTION`; a string is what is wrong with the arguments. */
export function parseTryArgs(args: readonly string[]): TryRequest | string {
  let name = "try.txt"
  const words: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg !== "--name") {
      words.push(arg)
      continue
    }
    index += 1
    name = args[index]?.split("/").at(-1)?.trim() ?? ""
    if (name === "") return "--name needs a file name"
  }
  const question = words.join(" ").trim()
  return question === "" ? "the question is missing" : { name, question }
}

const TYPES: Readonly<Record<string, string>> = {
  md: "text/markdown", markdown: "text/markdown", txt: "text/plain", csv: "text/csv", html: "text/html", json: "application/json", pdf: "application/pdf",
}

/** Returns the exit code: 0 when the file gave an answer or passages. */
export async function runStarterTry(options: TryOptions): Promise<number> {
  const out = options.write
  const call = starterCall(options)
  const path = `/${options.name}`
  if (options.bytes.byteLength === 0) {
    out(`${options.name} is empty.`)
    return 1
  }
  if (options.bytes.byteLength > TRY_MAX_BYTES) {
    out(`${options.name} is over the 16 MiB limit of this command. For larger files: docs/sdks.md (mirabase sync).`)
    return 1
  }

  const space = options.credentials.space_id
  const q = `?path=${encodeURIComponent(path)}`
  const type = TYPES[options.name.split(".").at(-1)!.toLowerCase()] ?? "application/octet-stream"
  const written = await call("PUT", `/v2/spaces/${space}/files${q}`, { body: options.bytes, headers: { "content-type": type } })
  const versionId = String(written.body["version_id"])
  const entryId = String((written.body["entry"] as Json | undefined)?.["id"] ?? "")
  // A file of that name can be there already, from an import or a sync; the same bytes again make no version.
  out(written.body["version_created"] === true && written.body["previous_version_id"] !== undefined
    ? `Saved ${path} in the default Space as a new version (${versionId}). The previous version stays in history.`
    : `Saved ${path} in the default Space (${versionId})`)

  const status = await waitUntilRead(call, space, q, versionId, options)
  if (status === "failed") {
    const knowledge = ((await call("GET", `/v2/entries/${encodeURIComponent(entryId)}`)).body["knowledge"] ?? {}) as Json
    const failure = (knowledge["error"] ?? {}) as Json
    out(`Mirabase kept the file but could not read it: ${String(failure["message"] ?? "processing failed")}${failure["code"] === undefined ? "" : ` (${String(failure["code"])})`}`)
    return 1
  }
  if (status === "no_recallable_content") {
    out("No text found in the file. Images and scanned PDFs need a vision model: docs/configuration.md#models")
    return 1
  }
  if (status !== "published") {
    out("Still indexing. Run the same command again in a few minutes.")
    return 1
  }

  out("")
  out(`Question: ${options.question}`)
  if (options.modelConfigured && await answered(call, space, options)) return 0

  const found = (await call("POST", "/v2/retrieval/search", json({ query: options.question, space_ids: [space], path, limit: PASSAGES }))).body["data"] as Json[] | undefined
  const hits = (found ?? []).filter((hit) => hit["version_id"] === versionId)
  if (hits.length === 0) {
    out(`No matching passages in ${path}. Try words from the file.`)
    return 1
  }
  out(`Closest passages in ${path}:`)
  for (const hit of hits) {
    out("")
    for (const line of passageLines(String(hit["text"] ?? ""), options.question)) out(`  ${line}`)
  }
  out("")
  out(`Source: ${path} @ ${versionId}`)
  if (!options.modelConfigured) {
    out("")
    if (options.form === "all-in-one") {
      out("For a written answer, ask from Claude Code or Codex (docs/mcp.md), or recreate the container with the same data")
      out("volume and a model (LLM_BASE_URL, LLM_MODEL and LLM_API_KEY).")
    } else {
      out("For a written answer, ask from your own agent or connect a model:")
      out("  ./scripts/self-host.sh agent --starter    # Claude Code, Codex and other MCP clients")
      out("  ./scripts/setup-models.sh                 # a provider key, or a model on this machine")
    }
  }
  return 0
}

/** Prints the model's cited answer; false when there is none and the passages should follow. */
async function answered(call: StarterCall, space: string, options: TryOptions): Promise<boolean> {
  const out = options.write
  try {
    const { body } = await call("POST", "/v2/retrieval/answer", json({ question: options.question, space_ids: [space] }))
    if (body["status"] === "abstained") {
      // A local model can need longer than the answer deadline: that says nothing about the files.
      out(body["reason"] === "deadline_exceeded"
        ? "The model did not finish its answer in time. See docs/local-models.md#waits to give a slow model more time."
        : "The model found no answer in your files.")
      return false
    }
    out(options.standIn === true ? "Answer (a sentence quoted by the stand-in, no language model):" : "Answer:")
    for (const line of clean(String(body["answer"] ?? "")).trim().split("\n")) out(`  ${line}`)
    out("")
    const citations = (body["citations"] as Json[] | undefined) ?? []
    for (const citation of citations) {
      out(`[${String(citation["citation_id"])}] ${String(citation["path"] ?? citation["url"] ?? citation["entry_id"])} @ ${String(citation["version_id"])}`)
    }
    // An answer cannot be narrowed to one file, so in a Space with other files it can come from those.
    if (!citations.some((citation) => citation["path"] === `/${options.name}`)) out(`This answer does not cite /${options.name}. The model answers from all files in the default Space.`)
    return true
  } catch (error) {
    if (!(error instanceof StarterHttpError) || error.status < 500) throw error
    out(`The model did not answer: ${error.detail} Check it: ${options.form === "all-in-one" ? "docker logs mirabase" : "./scripts/self-host.sh doctor --starter"}`)
    return false
  }
}

/** The status of the version once it is final, or the last one seen when the time is up. */
async function waitUntilRead(call: StarterCall, space: string, q: string, versionId: string, options: TryOptions): Promise<string> {
  const started = Date.now()
  let nextNote = 3_000
  for (;;) {
    const versions = (await call("GET", `/v2/spaces/${space}/files/versions${q}`)).body["data"] as Json[] | undefined
    const status = String(versions?.find((version) => version["id"] === versionId)?.["status"] ?? "accepted")
    if (status !== "accepted" && status !== "processing") return status
    const elapsed = Date.now() - started
    if (elapsed >= (options.indexTimeoutMs ?? 600_000)) return status
    if (elapsed >= nextNote) {
      options.write(nextNote === 3_000 ? "Indexing on this machine. Long files take minutes." : `  still indexing (${Math.round(elapsed / 1000)} s)`)
      nextNote += nextNote === 3_000 ? 12_000 : 15_000
    }
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 500))
  }
}

/** Without control characters other than line breaks: a file can hold terminal escape sequences. */
function clean(text: string): string {
  return text.replace(/\r\n?/gu, "\n").replace(/\t/gu, "  ").replace(/[\p{Cc}\p{Cf}]/gu, (char) => char === "\n" ? char : "")
}

/** The words of a question; Chinese, Japanese and Korean, written without spaces, as pairs of characters. */
function questionTerms(question: string): readonly string[] {
  const terms = new Set<string>()
  for (const [word] of question.toLowerCase().matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[\p{L}\p{N}]+/gu)) {
    if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(word)) {
      for (let index = 0; index + 1 < word.length; index += 1) terms.add(word.slice(index, index + 2))
    } else if (word.length > 2) terms.add(word)
  }
  return [...terms]
}

/** The lines of a passage from the one that shares most with the question, cut to a few lines. */
export function passageLines(passage: string, question: string): readonly string[] {
  const lines = clean(passage).split("\n").map((line) => line.trim()).filter((line) => line !== "")
  const terms = questionTerms(question)
  let best = 0
  let bestScore = 0
  for (const [index, line] of lines.entries()) {
    const lower = line.toLowerCase()
    const matched = terms.reduce((sum, term) => lower.includes(term) ? sum + term.length : sum, 0)
    // A heading and a sentence that match equally well: the sentence says more.
    const score = matched === 0 ? 0 : matched * 2 + (line.startsWith("#") ? 0 : 1)
    if (score > bestScore) [best, bestScore] = [index, score]
  }
  const shown: string[] = []
  let room = PASSAGE_CHARS
  for (const line of lines.slice(best, best + PASSAGE_LINES)) {
    // The next section is about something else.
    if (room <= 0 || (shown.some((earlier) => !earlier.startsWith("#")) && line.startsWith("#"))) break
    shown.push(line.length > room ? around(line, terms, room) : line)
    room -= line.length
  }
  return shown
}

/** `length` characters of a long line, near the first word of the question it holds. */
function around(line: string, terms: readonly string[], length: number): string {
  const lower = line.toLowerCase()
  const at = terms.map((term) => lower.indexOf(term)).filter((index) => index >= 0)
  const start = Math.max(0, Math.min((at.length === 0 ? 0 : Math.min(...at)) - Math.floor(length / 4), line.length - length))
  return `${start > 0 ? "…" : ""}${line.slice(start, start + length).trim()}${start + length < line.length ? "…" : ""}`
}
