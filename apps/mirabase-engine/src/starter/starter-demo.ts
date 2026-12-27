import type { StarterCredentials } from "./starter-state.js"
import { type Json, jsonRequest as json, starterCall, type StarterCall, StarterHttpError } from "./starter-api.js"
import { standInNotice, type StandInRoles } from "./stand-in-notice.js"

/**
 * The starter's demo: the core loop over the public REST API, against the engine in the same container.
 *
 * Write, edit, diff and search a file in a dedicated Space. With no chat model, finish with a real context pack
 * for the caller's own agent. With a model, show extracted memories and a cited answer. Label the stand-in both
 * before the first step and on each result it simulates.
 */

export type DemoOptions = {
  readonly credentials: StarterCredentials
  /** Where the engine listens from inside its container; the public URL may be a host port mapping. */
  readonly localUrl: string
  readonly write: (line: string) => void
  /** Whether this engine has a model that answers. Without one the demo ends with a context pack. */
  readonly modelConfigured: boolean
  /** Whether it has a model that extracts memories (default: as `modelConfigured`). Without one no step waits for them. */
  readonly memoriesConfigured?: boolean
  /** The settings that turn memories off, by name. With one of them no step waits for memories either. */
  readonly memoriesOff?: readonly string[]
  readonly form?: "compose" | "all-in-one"
  /**
   * What the starter's stand-in makes (model `stub-answer`). The demo is where users judge the answers, so it says before
   * the first step (`standInNotice`), on the steps concerned and under the answer that these came from no language model,
   * and how to connect one.
   */
  readonly standIn?: StandInRoles
  readonly memoryTimeoutMs?: number
  /** How long steps 4 and 5 each wait for the edited file to be in the results (default 30 s). */
  readonly searchTimeoutMs?: number
  readonly fetch?: typeof fetch
}

const DEMO_SPACE_EXTERNAL_ID = "starter-demo"
const PATH = "/demo/launch.md"
const FIRST = "# Launch plan\n\nWe ship the Quokka release on Friday.\nTina owns the launch checklist.\n"
const OLD_TEXT = "on Friday"
const NEW_TEXT = "on Monday"
const QUESTION = "When do we ship the Quokka release?"

export async function runStarterDemo(options: DemoOptions): Promise<void> {
  const out = options.write
  const call = starterCall(options)

  out("Mirabase demo: the core loop over the REST API, in a Space named \"Starter demo\".")
  out("")
  const memoriesOff = options.memoriesOff ?? []
  const memoriesConfigured = options.memoriesConfigured ?? options.modelConfigured
  const extractsMemories = memoriesConfigured && memoriesOff.length === 0
  const standIn = { answers: options.standIn?.answers ?? false, memories: extractsMemories && (options.standIn?.memories ?? false) }
  const notice = standInNotice(standIn)
  if (notice.length > 0) {
    for (const [index, line] of notice.entries()) out(index === 0 ? `Note: ${line}` : `      ${line}`)
    out("")
  }

  // A Space of its own, found again on a rerun by its external id.
  const found = await call("GET", `/v2/spaces?external_id=${DEMO_SPACE_EXTERNAL_ID}`)
  const existing = (found.body["data"] as Json[] | undefined)?.[0]
  const spaceId = existing !== undefined
    ? String(existing["id"])
    : String((await call("POST", "/v2/spaces", json({ name: "Starter demo", external_id: DEMO_SPACE_EXTERNAL_ID }))).body["id"])
  const files = `/v2/spaces/${spaceId}/files`
  const q = `?path=${encodeURIComponent(PATH)}`

  // 1. Write. A rerun writes the same bytes again, which makes no new version; start from the first text each time.
  const written = await call("PUT", `${files}${q}`, { body: FIRST, headers: { "content-type": "text/markdown" } })
  const v1 = String(written.body["version_id"])
  const entryId = String(written.body["entry_id"] ?? (written.body["entry"] as Json | undefined)?.["id"] ?? "")
  out(`1. Write ${PATH}`)
  out(`   version ${v1}`)

  // 2. Edit with a precondition: the edit applies only to the version we read.
  const edited = await call("PATCH", `${files}${q}`, {
    ...json({ edits: [{ old_text: OLD_TEXT, new_text: NEW_TEXT }] }),
    headers: { "content-type": "application/json", "if-match": `"${v1}"` },
  })
  const v2 = String(edited.body["version_id"])
  out(`2. Edit "${OLD_TEXT}" to "${NEW_TEXT}" with If-Match: "${v1}"`)
  out(`   version ${v2}`)

  // 3. History and diff.
  const versions = (await call("GET", `${files}/versions${q}`)).body["data"] as Json[]
  out(`3. History of ${PATH}: ${versions.length} versions in total, newest first: ${versions.slice(0, 2).map((version) => String(version["id"])).join(", ")}`)
  const diff = await call("GET", `${files}/diff${q}&from=${encodeURIComponent(v1)}`)
  const changed = String(diff.body["unified_diff"] ?? "").split("\n").filter((line) => /^[+-][^+-]/u.test(line))
  for (const line of changed) out(`   ${line}`)

  // 4. Search. No language model takes part: the embedding model and the word index find the passage.
  out(`4. Search: ${QUESTION}`)
  const hit = await waitForHit(call, spaceId, v2, options.searchTimeoutMs ?? 30_000)
  if (hit === undefined) {
    out("   nothing yet; the file may still be indexing. Run the demo again in a few seconds.")
  } else {
    out(`   ${hit.path} @ ${hit.versionId}${hit.versionId === v2 ? " (the edited version)" : ""}`)
    out(`   "${hit.text}"`)
  }

  const outOwnFile = () => {
    out("Now ask a question about one of your files:")
    out(options.form === "all-in-one"
      ? "   docker exec -i mirabase node /app/dist/starter/main.js try --name FILE \"QUESTION\" < FILE"
      : "   ./scripts/self-host.sh try FILE \"QUESTION\"")
  }
  const connect = options.form === "all-in-one"
    ? "Recreate the container with the same data volume and LLM_BASE_URL, LLM_MODEL and LLM_API_KEY set on docker run."
    : "./scripts/setup-models.sh"
  // A context pack works with the default starter, even before the user connects a chat model.
  if (!options.modelConfigured) {
    out("5. Context for your agent (POST /v2/retrieval/context)")
    const pack = await waitForPack(call, spaceId, v2, options.searchTimeoutMs ?? 30_000)
    if (pack === undefined) {
      out("   The edited version is not in the pack yet. Run the demo again in a few seconds.")
    } else {
      const { body, citationId, rendered } = pack
      out(rendered)
      out(`   [${citationId}] ${PATH} @ ${v2}`)
      out(`   ${String(body["tokens_used"])} of ${String(body["budget_tokens"])} tokens used. Pass rendered.text to your agent.`)
    }
    // The Compose steps use self-host.sh, which cannot reach the all-in-one container.
    const handoff = options.form === "all-in-one" ? "pick-up-the-demo-from-the-all-in-one-image" : "pick-up-the-starter-demo"
    out(`   Ask a new agent in the same Space with a read-only key (docs/mcp.md#${handoff}).`)
    out("")
    out(`Done. The file and its versions stay in the Space "Starter demo" (${spaceId}).`)
    outOwnFile()
    out(`To ${memoriesConfigured || memoriesOff.length > 0 ? "" : "extract memories and "}generate cited answers, connect a model and run the demo again.`)
    out(`   ${connect}`)
    return
  }

  // 5. Memories extracted from the file, each pointing at the version it came from.
  if (memoriesOff.length > 0) {
    const settings = memoriesOff.join(" and ")
    out(`5. Memories: skipped (disabled by ${settings})`)
    out(options.form === "all-in-one"
      ? `   To extract memories, recreate the container without ${settings}, keeping the same data volume.`
      : `   To extract memories, remove ${settings} from .env and run: docker compose -f compose.quickstart.yml up -d`)
    if (!memoriesConfigured) {
      out("   Then connect a model:")
      out(`   ${connect}`)
    }
  } else if (!extractsMemories) {
    out("5. Memories: skipped (no model is set up to extract memories)")
    out("   To extract memories, connect a model and run the demo again:")
    out(`   ${connect}`)
  } else {
    out(standIn.memories
      ? "5. Memories extracted from the file (by the stand-in: sentences copied from it; processing runs in the background)"
      : "5. Memories extracted from the file (processing runs in the background)")
    const memories = await waitForMemories(call, spaceId, v2, options.memoryTimeoutMs ?? 60_000)
    if (memories.length === 0) {
      out("   none yet; the worker may still be busy. Run the demo again in a few seconds.")
    } else {
      for (const memory of memories) {
        out(`   "${memory.text}"`)
        const where = memory.path ?? (memory.entryId === entryId ? PATH : memory.entryId)
        out(`     from ${where} @ ${memory.versionId}${memory.versionId === v2 ? " (the edited version)" : ""}`)
      }
    }
  }

  // 6. A cited answer.
  out(standIn.answers ? `6. Answer (by the stand-in: the best-matching sentence, quoted): ${QUESTION}` : `6. Answer: ${QUESTION}`)
  try {
    const answer = await call("POST", "/v2/retrieval/answer", json({ question: QUESTION, space_ids: [spaceId] }))
    out(`   ${String(answer.body["answer"] ?? "").trim()}`)
    for (const citation of (answer.body["citations"] as Json[] | undefined) ?? []) {
      out(`   [${String(citation["citation_id"])}] ${String(citation["path"] ?? citation["entry_id"])} @ ${String(citation["version_id"])}`)
    }
    if (standIn.answers || standIn.memories) {
      if (standIn.answers && standIn.memories) {
        out("   This answer and the memories in step 5 came from the stand-in model: it quotes a sentence and keeps every")
        out("   sentence as a memory. For a real model: set a provider key (OPENAI_API_KEY, ...) or run Ollama, then")
      } else {
        out(standIn.answers
          ? "   This answer came from the stand-in model: it quotes a sentence."
          : "   The memories in step 5 came from the stand-in model: it keeps every sentence as a memory.")
        out("   For a real model: set a provider key (OPENAI_API_KEY, ...) or run Ollama, then")
      }
      // The demo also runs from PowerShell, where `export` and the Bash script do not; the docs give the container command.
      out("   ./scripts/setup-models.sh (Windows without WSL: docs/configuration.md#windows-without-wsl)")
    }
  } catch (error) {
    if (error instanceof StarterHttpError && error.code === "answer_not_configured") {
      out("   skipped: no language model is connected (the API answers 503 answer_not_configured).")
    } else {
      throw error
    }
  }
  out("")
  out(`Done. ${extractsMemories ? "The file, its versions and its memories" : "The file and its versions"} stay in the Space "Starter demo" (${spaceId}).`)
  outOwnFile()
}

type DemoHit = { readonly path: string; readonly versionId: string; readonly text: string }

/** The first hit in the demo file, at the edited version: an edit is searchable as soon as it is indexed. */
async function waitForHit(
  call: StarterCall,
  spaceId: string,
  versionId: string,
  timeoutMs: number,
): Promise<DemoHit | undefined> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = (await call("POST", "/v2/retrieval/search", json({ query: QUESTION, space_ids: [spaceId], limit: 5 }))).body["data"] as Json[] | undefined
    const hit = (found ?? []).find((item) => item["path"] === PATH && item["version_id"] === versionId)
    if (hit !== undefined) {
      // The hit's text is a passage with its line breaks folded into spaces; show the line that answers the question.
      const passage = String(hit["text"] ?? "").replace(/…$/u, "").trim()
      const line = passage.split(/\n+|\s{2,}/u).map((part) => part.trim()).find((part) => part.includes("Quokka")) ?? passage
      return { path: PATH, versionId, text: line.length > 160 ? `${line.slice(0, 157)}...` : line }
    }
    if (Date.now() >= deadline) return undefined
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}

type DemoPack = { readonly body: Json; readonly citationId: string; readonly rendered: string }

/** The first pack that cites the edited version. A pack asked for while the edit is being indexed can miss it. */
async function waitForPack(
  call: StarterCall,
  spaceId: string,
  versionId: string,
  timeoutMs: number,
): Promise<DemoPack | undefined> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const { body } = await call("POST", "/v2/retrieval/context", json({
      task: QUESTION, space_ids: [spaceId], tier: "fast", render: "compact", budget_tokens: 2000,
    }))
    const source = (body["items"] as Json[]).find((item) => item["version_id"] === versionId && item["path"] === PATH)
    const rendered = String((body["rendered"] as Json | undefined)?.["text"] ?? "")
    if (source !== undefined) {
      const citationId = String(source["citation_id"])
      if (rendered.includes(`[${citationId}]`) && rendered.includes(NEW_TEXT)) return { body, citationId, rendered }
    }
    if (Date.now() >= deadline) return undefined
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}

type DemoMemory = { readonly text: string; readonly entryId: string; readonly versionId: string; readonly path: string | undefined }

async function waitForMemories(
  call: StarterCall,
  spaceId: string,
  versionId: string,
  timeoutMs: number,
): Promise<readonly DemoMemory[]> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const listed = (await call("GET", `/v2/memories?space_id=${encodeURIComponent(spaceId)}&limit=20`)).body["data"] as Json[] | undefined
    const found: DemoMemory[] = []
    for (const memory of listed ?? []) {
      const provenance = (await call("GET", `/v2/memories/${encodeURIComponent(String(memory["id"]))}/provenance`)).body
      for (const source of (provenance["sources"] as Json[] | undefined) ?? []) {
        if (source["version_id"] !== versionId) continue
        found.push({
          text: String(memory["text"] ?? memory["statement"] ?? ""),
          entryId: String(source["entry_id"]),
          versionId: String(source["version_id"]),
          path: typeof source["path"] === "string" ? source["path"] : undefined,
        })
      }
    }
    if (found.length > 0) return found
    if (Date.now() >= deadline) return []
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}
