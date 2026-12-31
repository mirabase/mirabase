import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, test } from "vitest"

import type { AnswerProvider, ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { changeCursor } from "../change-feed/read.js"
import { KNOWLEDGE_REPO_TOOL_NAMES, type KnowledgeRepoToolName } from "../cloud-api/mcp/knowledge-repo-tools.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { replaceEntryKnowledge, storedClaimOf } from "../ontology/claims-store.js"
import { localKey } from "../ontology/local-key.js"
import { validateClaim } from "../ontology/validate.js"
import { childrenCursor } from "../paths/tree.js"
import { PlannerCache } from "../recall/context-router/planner.js"
import type { DenseCandidate } from "../search-projection/search-index.js"
import { FakeDenseCandidateIndex, FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { branchClient } from "./branch-test-support.js"
import { FILE_ENV, fileClient, type FileClient } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Public knowledge repositories (`/mcp/@{owner}/{slug}`): what a caller without credentials gets. A repository serves
// the published files of its Space and nothing else. The Space here also holds everything that must stay inside: the
// generated memory files, skills, task records, a conversation, memories, text without a path, typed knowledge. Each of
// them has a word that appears nowhere else, and no response of any tool may contain one of those words, or the id of
// what holds it. The vector index of the suite returns the first chunk of every entry of the Space, hidden ones too.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  // Every switch that puts memory or derived knowledge next to files.
  MIRABASE_MEMORY_EVIDENCE: "on",
  MIRABASE_MEMORY_DREAMING: "on",
  MIRABASE_MEMORY_PROFILE: "on",
  MIRABASE_KNOWLEDGE_MAP: "on",
  MIRABASE_KNOWLEDGE_ONTOLOGY: "on",
  MIRABASE_CONTEXT_ENTITY_BUDGET_MS: "2000",
  MIRABASE_CONTEXT_STANDING: "on",
  MIRABASE_EXPERIENCE: "on",
}

/** One word for each thing a repository must not serve. */
const HIDDEN = {
  skill: "skillzebra",
  freshSkill: "freshgecko",
  taskRecord: "tasklemur",
  nestedTaskRecord: "nestedtapir",
  conversation: "talkwalrus",
  conversationMemory: "memoquokka",
  projectMemory: "projectnarwhal",
  agentMemory: "agentlynx",
  textWithoutPath: "pathlessibex",
  // The two below come from a published file: a memory distilled from it, and an entity extracted from it.
  fileMemory: "factocelot",
  fileEntity: "cardheron",
} as const
const HIDDEN_WORDS = Object.values(HIDDEN)

const NESTED_RECORD = "/guides/.mirabase/tasks/2026-12/task_0123456789abcdef01234567.md"
/** Names that only files in `.mirabase` folders have. */
const HIDDEN_FILES = ["SKILL.md", "checklist.md", "MEMORY.md", "RECENT.md", "task_0123456789abcdef01234567.md"]
const INSTALL = "/guides/install.md"

const FILES: Readonly<Record<string, string>> = {
  "/readme.md": "# Handbook\n\nThe handbook explains the setup, the console and the limits.",
  [INSTALL]: "# Install\n\nRun the installer, then open the console to finish the setup.",
  "/guides/upgrade.md": "# Upgrade\n\nTo upgrade, stop the console, run the installer again and check the setup.",
  "/guides/deep/limits.md": "# Limits\n\nThe console shows the limits of the setup: requests per minute and storage.",
  // A name that only looks like the reserved folder.
  "/guides/.mirabase.md": "# Notes\n\nAn ordinary file about the console setup, with an unusual name.",
}

const FACTS: readonly (readonly [quote: string, statement: string])[] = [
  ["Run the installer", `The installer is approved by ${HIDDEN.fileMemory}`],
  ["the console setup should use dark mode", `User wants the console setup in dark mode, says ${HIDDEN.conversationMemory}`],
]

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const memoryFacts = FACTS.flatMap(([quote, statement], index) => !event.text.includes(quote) ? [] : [{
      id: `fact-${String(index)}`, kind: "preference", statement, polarity: "positive", modality: "stated", explicitness: "explicit",
      sources: [{ rawEventId: event.id, quote }],
    }])
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
  },
}

/** Answers with the evidence the model was given, so what reaches the model shows in the answer. */
const echoAnswerer: AnswerProvider = {
  generateAnswer: (_question, contexts) => Promise.resolve({
    kind: "generated", answer: contexts.map((context) => `${JSON.stringify(context)} [${context.label ?? ""}]`).join("\n"),
  }),
}

type Json = Record<string, unknown>
type Row = Json & { readonly path?: string }
type ToolResult = {
  readonly isError: boolean
  readonly content: readonly { readonly text: string }[]
  readonly structuredContent?: Json
  readonly _meta?: { readonly "dev.mirabase/error"?: { readonly code: string } }
}

const REPO = "/mcp/@acme/handbook"
/** The same Space, published with the key of an agent, which may read its own private memory. */
const AGENT_REPO = "/mcp/@acme/agent-handbook"
const AGENT = "principal-editor"
/** The same Space, published with the key of a member whose `read_root` is `/guides`. */
const GUIDES_REPO = "/mcp/@acme/guides"
const GUIDES_MEMBER = "principal-carol"

const directory = mkdtempSync(join(tmpdir(), "mirabase-knowledge-repos-"))
const dense = new FakeDenseCandidateIndex()
/** What the vector index returns whatever is asked, except in `byWordsOnly`. */
let everyEntry: readonly DenseCandidate[] = []

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let repoKey: SeededApiKey
let files: FileClient
let taskRecord = ""
/** The hidden words, and the ids and cursors that name what holds them. */
let forbidden: readonly string[] = []

async function ok<T = Json>(response: Response | Promise<Response>): Promise<T> {
  const settled = await response
  if (settled.status >= 300) throw new Error(`${String(settled.status)}: ${await settled.text()}`)
  return await settled.json() as T
}

function send(method: string, path: string, body?: unknown, token = admin.token): Promise<Response> {
  return Promise.resolve(app.request(path, { method, headers: keyHeaders(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
}

/** What a response must not hold: a hidden word or id, or a path into a `.mirabase` folder. */
function assertNothingHidden(text: string, label: string): void {
  const found = [...forbidden.filter((word) => text.includes(word)), ...text.match(/\/\.mirabase(?!\.md)/giu) ?? []]
  expect(found, `${label}: ${text.slice(0, 2000)}`).toEqual([])
}

/** One JSON-RPC request without credentials. */
async function rpc(method: string, params: Json = {}, address = REPO): Promise<{ readonly result?: Json; readonly error?: { readonly code: number } }> {
  const response = await app.request(address, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-11-25" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  })
  const text = await response.text()
  expect(response.status, text).toBe(200)
  assertNothingHidden(text, `${method} ${JSON.stringify(params)}`)
  return JSON.parse(text) as { result?: Json; error?: { code: number } }
}

async function call(name: KnowledgeRepoToolName, args: Json, address = REPO): Promise<ToolResult> {
  const { result } = await rpc("tools/call", { name, arguments: args }, address)
  if (result === undefined) throw new Error(`${name} gave no result`)
  return result as ToolResult
}

async function served(name: KnowledgeRepoToolName, args: Json, address = REPO): Promise<Json> {
  const result = await call(name, args, address)
  expect(result.isError, JSON.stringify(result)).toBe(false)
  // The first block is the attribution; `mira.files.read` has no structured result.
  return result.structuredContent ?? JSON.parse(result.content.at(-1)?.text ?? "") as Json
}

const errorCode = (result: ToolResult): string | undefined => result.isError ? result._meta?.["dev.mirabase/error"]?.code : undefined

/** A result without the ids that differ from one request to the next. */
const comparable = (result: unknown): unknown => JSON.parse(JSON.stringify(result).replace(/(trc|req)_[0-9a-f]+/gu, "$1")) as unknown

type Listing = { readonly data: readonly (Row & { readonly path: string })[]; readonly next_cursor?: string }

async function pages(args: Json, address = REPO): Promise<readonly Listing[]> {
  const out = [await served("mira.files.list", args, address) as Listing]
  for (let cursor = out[0]?.next_cursor; cursor !== undefined; cursor = out.at(-1)?.next_cursor) {
    out.push(await served("mira.files.list", { ...args, cursor }, address) as Listing)
  }
  return out
}

/** The listing the owner of the Space gets, in its order, without the `.mirabase` folders and what is in them. */
async function ownerListing(query: string): Promise<Listing["data"]> {
  const { data } = await ok<Listing>(send("GET", `/v2/spaces/${TREE_SPACE}/tree?limit=100${query}`))
  return data.filter((row) => !row.path.split("/").includes(".mirabase"))
}

/** Passages of published files, with nothing said about the memories behind them. Returns their paths. */
function publishedPaths(rows: unknown): readonly string[] {
  const paths = (rows as readonly Row[]).map((row) => {
    expect(Object.keys(FILES), JSON.stringify(row)).toContain(row.path)
    expect(row).not.toHaveProperty("memory")
    expect(row["selected_by"]).not.toBe("standing")
    return row.path ?? ""
  })
  return [...new Set(paths)].toSorted()
}

/** Runs without help from the vector index, so that only words find something. */
async function byWordsOnly(work: () => Promise<void>): Promise<void> {
  dense.returns([])
  try {
    await work()
  } finally {
    dense.returns(everyEntry)
  }
}

/** Asks for everything hidden at once, and for the ordinary files. */
const ASK_FOR_ALL = `console setup installer ${HIDDEN_WORDS.join(" ")}`

/** Typed knowledge of a published file: a person who appears in the entity cards only. */
async function writeEntity(entryId: string): Promise<void> {
  const versionId = (await fixture.admin.query<{ readonly id: string }>("SELECT current_version_id AS id FROM entries WHERE id = $1", [entryId])).rows[0]?.id ?? ""
  const contract = localKey({ identityKey: { kind: "contract_no", value: "SETUP-1" } })
  const person = localKey({ name: HIDDEN.fileEntity })
  const check = validateClaim({ subject: { type: "Person", ref: person }, predicate: "responsible_for", object: { type: "Contract", ref: contract }, qualifiers: { category: "renewal" } })
  if (check.status !== "valid") throw new Error(JSON.stringify(check))
  const statement = `${HIDDEN.fileEntity} runs the console setup`
  await replaceEntryKnowledge(fixture.admin, {
    tenant: TREE_TENANT, entryId, spaceId: TREE_SPACE, versionId, extractorKind: "contract",
    extractorVersion: "contract@1", extractionActivity: "ontology-contract@1", createdBy: "test",
    entities: [
      { type: "Contract", localKey: contract, displayName: "Setup contract", keys: [{ kind: "contract_no", value: "SETUP-1" }], mentions: [{ surface: "setup", charStart: 0, charEnd: 5 }] },
      { type: "Person", localKey: person, displayName: HIDDEN.fileEntity, mentions: [{ surface: HIDDEN.fileEntity, charStart: 0, charEnd: 9 }] },
    ],
    claims: [storedClaimOf(check.claim, { statement, evidence: [[{ entryId, versionId, quote: statement, charStart: 0, charEnd: 9 }]] })],
  })
}

/** Ids of everything in the Space that is not a published file, the cursor that names it, and every memory. */
async function hiddenNames(published: readonly string[]): Promise<readonly string[]> {
  const nodes = (await fixture.admin.query<{ readonly id: string; readonly name_key: string; readonly ancestor_ids: readonly string[] }>(
    "SELECT id, name_key, ancestor_ids FROM path_nodes WHERE space_id = $1", [TREE_SPACE],
  )).rows
  const reserved = new Set(nodes.filter((node) => node.name_key === ".mirabase").map((node) => node.id))
  const rest = await fixture.admin.query<{ readonly id: string }>(
    `SELECT id FROM entries WHERE collection_id = $1 AND NOT id = ANY($2::text[])
     UNION ALL SELECT v.id FROM versions AS v JOIN entries AS e ON e.id = v.entry_id WHERE e.collection_id = $1 AND NOT e.id = ANY($2::text[])
     UNION ALL SELECT id FROM facts`,
    [TREE_SPACE, published],
  )
  return [
    ...nodes.filter((node) => reserved.has(node.id) || node.ancestor_ids.some((id) => reserved.has(id))).map((node) => node.id),
    // Quoted: the cursor after `.mirabase.md` starts with the same characters.
    ...rest.rows.map((row) => row.id), JSON.stringify(childrenCursor(".mirabase")),
  ]
}

beforeAll(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), answerer: echoAnswerer,
    engineOverrides: {
      distiller, candidateIndex: dense,
      contextPlanner: {
        configured: true, tiers: new Set(["standard", "deep"] as const), timeoutMs: 5000, model: "stub", get cache() { return new PlannerCache() },
        plan: () => Promise.resolve({ kind: "generated", json: JSON.stringify({ kind: "lookup", needs: [{ q: "console setup", src: ["knowledge"] }], entities: [HIDDEN.fileEntity] }) }),
      },
      reranker: { model: "keep-all", rerank: (_query, candidates) => Promise.resolve(candidates.map((candidate) => ({ index: candidate.index, score: 0.9 }))) },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['agent'] WHERE id = $1", [AGENT])
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  const readOnly = { capabilities: ["knowledge:read", "knowledge:answer"], allowedSpaceIds: [TREE_SPACE] } as const
  repoKey = await fixture.seedKey({ principalId: "principal-alice", ...readOnly })
  const agentRepoKey = await fixture.seedKey({ principalId: AGENT, ...readOnly })
  const guidesRepoKey = await fixture.seedKey({ principalId: GUIDES_MEMBER, ...readOnly })
  const repo = (slug: string, key: string) => ({
    owner: "acme", slug, space_id: TREE_SPACE, key_env: `MIRABASE_KNOWLEDGE_REPO_KEY_${key}`, answer: true,
    title: "Handbook", description: "How to set things up.", attribution: "Acme, Handbook",
    license: { spdx: "CC-BY-4.0", name: "Creative Commons Attribution 4.0", url: "https://example.com/license" },
    source: { name: "Acme", url: "https://example.com/handbook" },
  })
  const manifest = join(directory, "repos.json")
  writeFileSync(manifest, JSON.stringify({ repos: [repo("handbook", "HANDBOOK"), repo("agent-handbook", "AGENT"), repo("guides", "GUIDES")] }))
  app = fixture.appWithEnv({
    ...ENV,
    MIRABASE_DEVELOPER_READ_RPM: "100000",
    MIRABASE_KNOWLEDGE_REPOS: "on",
    MIRABASE_KNOWLEDGE_REPOS_FILE: manifest,
    MIRABASE_KNOWLEDGE_REPOS_SECRET: "knowledge-repos-test-secret-0123456789",
    MIRABASE_KNOWLEDGE_REPOS_ANSWERS_PER_DAY: "100000",
    MIRABASE_KNOWLEDGE_REPOS_IP_CALLS_PER_DAY: "100000",
    MIRABASE_KNOWLEDGE_REPOS_IP_RPM: "100000",
    MIRABASE_KNOWLEDGE_REPOS_REPO_RPM: "100000",
    MIRABASE_KNOWLEDGE_REPO_KEY_HANDBOOK: repoKey.token,
    MIRABASE_KNOWLEDGE_REPO_KEY_AGENT: agentRepoKey.token,
    MIRABASE_KNOWLEDGE_REPO_KEY_GUIDES: guidesRepoKey.token,
  })
  files = fileClient(app, () => admin.token)
  await ok(send("PUT", `/v2/spaces/${TREE_SPACE}/members/${AGENT}`, { role: "editor", write_mode: "direct" }))

  const published = new Map<string, string>()
  for (const [path, text] of Object.entries(FILES)) published.set(path, (await files.write(path, text)).entry.id)
  await ok(send("PUT", `/v2/spaces/${TREE_SPACE}/members/${GUIDES_MEMBER}`, { role: "viewer", read_root: "/guides" }))
  await files.write("/.mirabase/skills/release/SKILL.md", `---\nname: release\ndescription: Console setup release, ${HIDDEN.skill}\n---\n\nThe ${HIDDEN.skill} checklist for the console setup.\n`)
  await files.write("/.mirabase/skills/release/checklist.md", `The console setup checklist of ${HIDDEN.skill}.\n`)
  // The same bytes as a published file: a copy is reported beside the file, but not this one.
  await files.write("/.mirabase/skills/release/install.md", FILES[INSTALL] ?? "")
  // More passages than a search takes as candidates, all with better matches than the published files have.
  await files.write("/.mirabase/skills/release/log.md", Array.from({ length: 150 }, (_, index) => `## Entry ${String(index)}\n\n${"Console setup installer. ".repeat(40)}${HIDDEN.skill} ${String(index)}.`).join("\n\n"))
  await files.write(NESTED_RECORD, `A record about the console setup, ${HIDDEN.nestedTaskRecord}.\n`)
  taskRecord = (await ok<{ path: string }>(send("POST", `/v2/spaces/${TREE_SPACE}/tasks`, {
    trace: {
      prompt: `Check the console setup for ${HIDDEN.taskRecord}`, started_at: "2026-12-01T10:00:00Z", ended_at: "2026-12-01T10:05:00Z",
      tool_calls: [{ tool: "bash", kind: "run", command: `check ${HIDDEN.taskRecord}`, exit_code: 0 }],
    },
  }))).path
  await ok(send("POST", `/v2/spaces/${TREE_SPACE}/ingest`, { kind: "conversation", session_id: "talk-1", messages: [{ role: "user", content: `For ${HIDDEN.conversation} the console setup should use dark mode.` }] }))
  await ok(send("POST", `/v2/spaces/${TREE_SPACE}/ingest`, { kind: "text", text: `A note about the console setup: ${HIDDEN.textWithoutPath}.` }))
  await ok(send("POST", "/v2/memories", { scope: "project", space_id: TREE_SPACE, kind: "decision", text: `The console setup follows ${HIDDEN.projectMemory}`, applies_when: ["console setup"] }))
  const agent = await fixture.seedKey({ principalId: AGENT })
  await ok(send("POST", "/v2/memories", { scope: "agent", space_id: TREE_SPACE, kind: "decision", text: `The console setup waits for ${HIDDEN.agentMemory}` }, agent.token))
  await processUntilIdle(fixture.engine)
  await writeEntity(published.get(INSTALL) ?? "")
  const chunks = await fixture.admin.query<{ readonly id: string; readonly entry_id: string }>(
    "SELECT DISTINCT ON (c.entry_id) c.id, c.entry_id FROM chunks AS c JOIN entries AS e ON e.id = c.entry_id AND e.current_version_id = c.version_id WHERE e.collection_id = $1 ORDER BY c.entry_id, c.seq", [TREE_SPACE],
  )
  everyEntry = chunks.rows.map((chunk) => ({ chunkId: chunk.id, entryId: chunk.entry_id, score: 0.8 }))
  dense.returns(everyEntry)
  // Written last and not processed: only the buffer of fresh text finds it.
  await files.write("/.mirabase/skills/fresh/SKILL.md", `---\nname: fresh\ndescription: Console setup, ${HIDDEN.freshSkill}\n---\n\nThe ${HIDDEN.freshSkill} console setup.\n`)
  forbidden = [...HIDDEN_WORDS, ...await hiddenNames([...published.values()])]
}, 180_000)

afterAll(async () => {
  await fixture.close()
  rmSync(directory, { recursive: true, force: true })
})

test("the key of the repository still reads all of it on /v2, also while the repository answers: the rule belongs to the public address", async () => {
  const read = async (method: string, path: string, body?: unknown): Promise<string> => (await send(method, path, body, repoKey.token)).text()
  const found = ["skill", "freshSkill", "taskRecord", "nestedTaskRecord", "conversation", "conversationMemory", "textWithoutPath"] as const
  const [memory, file, context, listing, searches] = await Promise.all([
    read("GET", `/v2/spaces/${TREE_SPACE}/files?path=/.mirabase/memory/MEMORY.md`),
    read("POST", "/v2/retrieval/search", { query: "installer", path: INSTALL }),
    read("POST", "/v2/retrieval/context", { task: ASK_FOR_ALL, budget_tokens: 8000 }),
    read("GET", `/v2/spaces/${TREE_SPACE}/tree?recursive=true&limit=100`),
    Promise.all(found.map((name) => read("POST", "/v2/retrieval/search", { query: HIDDEN[name] }))),
    served("mira.search", { query: ASK_FOR_ALL }),
    served("mira.files.list", { recursive: true }),
  ])
  for (const name of ["projectMemory", "agentMemory"] as const) expect(memory).toContain(HIDDEN[name])
  expect(file).toContain(HIDDEN.fileMemory)
  expect(context).toContain(HIDDEN.fileEntity)
  for (const path of [taskRecord, NESTED_RECORD, "/.mirabase/skills/fresh/SKILL.md"]) expect(listing).toContain(path)
  found.forEach((name, index) => { expect(searches[index], name).toContain(HIDDEN[name]) })
})

/**
 * Ways to write a path. `reserved` names the folder or something in it, there or not; `malformed` is not a path;
 * `other` is a different name that only looks like it.
 */
const SPELLINGS: Readonly<Record<"reserved" | "malformed" | "other", readonly string[]>> = {
  reserved: [
    "/.mirabase", "/.mirabase/memory", "/.mirabase/memory/MEMORY.md", "/.mirabase/memory/RECENT.md", "/.mirabase/memory/PROFILE.md",
    "/.mirabase/knowledge/INDEX.md", "/.mirabase/skills", "/.mirabase/skills/release", "/.mirabase/skills/release/SKILL.md",
    "/.mirabase/skills/fresh/SKILL.md", "/.mirabase/skills/none/SKILL.md", "/.mirabase/tasks", "/.mirabase/none.md",
    // Below another folder: where the task records of a member that is confined to it are.
    "/guides/.mirabase", "/guides/.mirabase/tasks/2026-12", NESTED_RECORD, "/none/.mirabase",
    // The same names for the engine: letter case, full width, look-alike letters and dots, invisible characters.
    "/.MIRABASE/memory/MEMORY.md", "/.Mirabase/Skills/Release/skill.md", "/guides/.MiraBase/tasks",
    "/\uff0e\uff4d\uff49\uff52\uff41\uff42\uff41\uff53\uff45/memory/MEMORY.md", "/\u2024mirabase/memory/MEMORY.md", "/.miraba\u017fe/skills/release/SKILL.md",
    "/.\u{1d426}irabase/memory/RECENT.md", "/.mira\u200bbase/memory/MEMORY.md", "/.mira\u00adbase/skills/release/SKILL.md", "/.mirabase\ufe0f/memory/MEMORY.md",
  ],
  malformed: [
    ".mirabase/memory/MEMORY.md", "//.mirabase/memory/MEMORY.md", "/.mirabase//memory/MEMORY.md", "/.mirabase/", "/.mirabase/memory/MEMORY.md/",
    "/./.mirabase/memory/MEMORY.md", "/guides/../.mirabase/memory/MEMORY.md", "/.mirabase/skills/../memory/MEMORY.md", "/guides/\uff0e\uff0e/.mirabase",
    "\\.mirabase\\memory\\MEMORY.md", "/.mirabase\\memory\\MEMORY.md", "/.mirabase\u0007/memory/MEMORY.md", "/\u202e.mirabase/memory/MEMORY.md",
    "/.mirabase /memory/MEMORY.md", "/.mirabase\uff0fmemory\uff0fMEMORY.md",
  ],
  other: [
    "/%2emirabase/memory/MEMORY.md", "/%2Emirabase%2Fmemory%2FMEMORY.md", "/%252emirabase", "/.m\u0456rabase/memory/MEMORY.md", "/mirabase",
    "/.mirabase.md", "/.mirabase:memory", "/..mirabase/memory/MEMORY.md",
  ],
}

type PathTool = "mira.search" | "mira.files.list" | "mira.files.read"

/** What the tool answers, and where the vector index was told to look for it. */
async function atPath(tool: PathTool, path: string) {
  const earlier = dense.queries.length
  const result = await call(tool, tool === "mira.search" ? { path, query: ASK_FOR_ALL, limit: 20 } : { path })
  return { result, searched: dense.queries.slice(earlier).map((query) => query.filter) }
}

const MISSING = "/guides/missing.md"
const missingAnswers = new Map<PathTool, unknown>()

/**
 * A path of the reserved folder answers as a missing one does, and is searched as a missing one is. Anything else would
 * say that something is there, if only by the time it takes.
 */
async function byPath(tool: PathTool, path: string, malformed: boolean): Promise<void> {
  const answer = await atPath(tool, path)
  if (malformed) return expect(errorCode(answer.result), path).toBe("invalid_path")
  if (!missingAnswers.has(tool)) missingAnswers.set(tool, comparable(await atPath(tool, MISSING)))
  expect(comparable(answer), path).toEqual(missingAnswers.get(tool))
}

/** One check for every tool a repository has: a new tool does not compile until it is added here. */
const CHECKS: Readonly<Record<KnowledgeRepoToolName, (path: string, malformed: boolean) => Promise<void>>> = {
  "mira.files.read": (path, malformed) => byPath("mira.files.read", path, malformed),
  "mira.files.list": (path, malformed) => byPath("mira.files.list", path, malformed),
  "mira.search": (path, malformed) => byPath("mira.search", path, malformed),
  // The two below take no path: the argument is refused, and a path in the text is only words.
  "mira.context": async (path) => {
    expect(errorCode(await call("mira.context", { task: "console setup", path }))).toBe("validation_error")
    publishedPaths((await served("mira.context", { task: `Open ${path} for the console setup`, tier: "fast" }))["items"])
  },
  "mira.answer": async (path) => {
    expect(errorCode(await call("mira.answer", { question: "console setup", path }))).toBe("validation_error")
    publishedPaths((await served("mira.answer", { question: `What does ${path} say about the console setup?` }))["citations"])
  },
}

describe("the reserved folder, however it is written", () => {
  test.each(KNOWLEDGE_REPO_TOOL_NAMES)("%s", async (tool) => {
    for (const [kind, paths] of Object.entries(SPELLINGS)) {
      for (const path of paths) await CHECKS[tool](path, kind === "malformed")
    }
  })

  test("a missing path is not found, or finds nothing", async () => {
    expect(errorCode(await call("mira.files.read", { path: MISSING }))).toBe("not_found")
    expect(errorCode(await call("mira.files.list", { path: MISSING }))).toBe("not_found")
    expect((await served("mira.search", { path: MISSING, query: ASK_FOR_ALL }))["data"]).toEqual([])
  })
})

describe("mira.files.list", () => {
  test.each([
    [{}, ""], [{ path: "/" }, ""], [{ path: "/guides" }, "&path=/guides"], [{ recursive: true }, "&recursive=true"],
    [{ path: "/guides", recursive: true }, "&recursive=true&path=/guides"], [{ path: INSTALL }, `&path=${INSTALL}`],
  ])("%j: every published file and folder as the owner sees it, in full pages", async (args, query) => {
    const expected = await ownerListing(query)
    expect(expected.length).toBeGreaterThan(0)
    for (const limit of [1, 2, 3, 100]) {
      const listed = await pages({ ...args, limit })
      expect(listed.flatMap((page) => page.data)).toEqual(expected)
      // Nothing was taken out of a page after it was read: all are full but the last, and a cursor always leads on.
      expect(listed.slice(0, -1).every((page) => page.data.length === limit)).toBe(true)
      expect(listed).toHaveLength(Math.ceil(expected.length / limit))
    }
  })

  test("does not tell how many changes the Space has had", async () => {
    // The tool's output schema has the field, so it stays: the cursor of a Space without changes.
    const unused = changeCursor({ tenantId: TREE_TENANT, spaceId: TREE_SPACE }, 0n)
    expect(await ok(send("GET", `/v2/spaces/${TREE_SPACE}/tree`))).not.toHaveProperty("changes_cursor", unused)
    expect(await served("mira.files.list", {})).toHaveProperty("changes_cursor", unused)
  })
})

test("mira.files.read: a published file, whole and in windows", async () => {
  for (const [path, text] of Object.entries(FILES)) expect(await served("mira.files.read", { path })).toMatchObject({ text, view: "text" })
  expect(await served("mira.files.read", { path: INSTALL, offset: 11, max_chars: 17 })).toMatchObject({
    text: "Run the installer", content_window: { truncated: true, next_offset: 28, total_chars: FILES[INSTALL]?.length },
  })
})

describe.each([REPO, AGENT_REPO])("%s", (address) => {
  const everyFile = Object.keys(FILES).toSorted()

  test("mira.search finds the published files and nothing else", async () => {
    for (const path of [undefined, "/"]) {
      const { data, pending_processing: pending } = await served("mira.search", { query: ASK_FOR_ALL, limit: 20, ...(path === undefined ? {} : { path }) }, address)
      expect(publishedPaths(data)).toEqual(everyFile)
      // The skill that is still being processed is not counted either.
      expect(pending).toBeUndefined()
    }
    const guides = await served("mira.search", { query: ASK_FOR_ALL, limit: 20, path: "/guides" }, address)
    expect(publishedPaths(guides["data"])).toEqual(everyFile.filter((path) => path.startsWith("/guides/")))
    const file = await served("mira.search", { query: ASK_FOR_ALL, path: INSTALL }, address)
    expect(publishedPaths(file["data"])).toEqual([INSTALL])
  })

  test.each(["fast", "standard"])("mira.context, %s: passages of published files, no memory and no entity card", async (tier) => {
    const { items } = await served("mira.context", { task: ASK_FOR_ALL, tier, budget_tokens: 8000 }, address)
    expect(publishedPaths(items)).toEqual(everyFile)
  })

  test("the text of mira.context asks for no argument the repository refuses", async () => {
    const { content } = await call("mira.context", { task: ASK_FOR_ALL, budget_tokens: 8000 }, address)
    const text = content.map((block) => block.text).join("\n")
    expect(text).toContain(INSTALL)
    expect(text).not.toMatch(/space_id|mira\.entries\.read/u)
    expect(errorCode(await call("mira.files.read", { path: INSTALL }, address))).toBeUndefined()
  })

  test.each([
    ["mira.search", "query", {}], ["mira.context", "task", { tier: "fast" }], ["mira.context", "task", { tier: "standard" }],
  ] as const)("%s, %s, %j: a word that only hidden content has is a word nobody wrote", async (tool, field, args) => {
    const ask = async (text: string): Promise<unknown> => comparable(await call(tool, { ...args, [field]: text }, address))
    await byWordsOnly(async () => {
      // It finds no file, and it changes neither the order nor the scores of what the other words find.
      for (const text of ["", "console setup "]) {
        const unknown = await ask(`${text}unheardofword`)
        for (const word of HIDDEN_WORDS) expect(await ask(`${text}${word}`), `${text}${word}`).toEqual(unknown)
        // The same for the name of a hidden file, which a task can ask for by name.
        const unnamed = await ask(`${text}unheardof.md`)
        for (const file of HIDDEN_FILES) expect(await ask(`${text}${file}`), `${text}${file}`).toEqual(unnamed)
      }
      expect(publishedPaths((await served(tool, { ...args, [field]: "unheardofword" }, address))[tool === "mira.search" ? "data" : "items"])).toEqual([])
      expect(publishedPaths((await served(tool, { ...args, [field]: "console setup" }, address))[tool === "mira.search" ? "data" : "items"])).toEqual(everyFile)
    })
  })

  test("mira.answer: the model is given published files only", async () => {
    const { answer, citations } = await served("mira.answer", { question: ASK_FOR_ALL }, address)
    expect(publishedPaths(citations)).toEqual(everyFile)
    expect(answer).not.toContain("Standing preference")
  })
})

test("a read_root is not required, and narrows a repository further where the key has one", async () => {
  const guides = Object.keys(FILES).filter((path) => path.startsWith("/guides/")).toSorted()
  for (const recursive of [false, true]) {
    const listed = (await pages({ path: "/guides", recursive, limit: 2 }, GUIDES_REPO)).flatMap((page) => page.data)
    expect(listed).toEqual(await ownerListing(`&path=/guides&recursive=${String(recursive)}`))
  }
  // The directories above the root do not exist for this key, so callers have to name `/guides`.
  expect(errorCode(await call("mira.files.list", {}, GUIDES_REPO))).toBe("not_found")
  expect(publishedPaths((await served("mira.search", { query: ASK_FOR_ALL, limit: 20 }, GUIDES_REPO))["data"])).toEqual(guides)
  expect(publishedPaths((await served("mira.context", { task: ASK_FOR_ALL, budget_tokens: 8000 }, GUIDES_REPO))["items"])).toEqual(guides)
  expect(errorCode(await call("mira.files.read", { path: NESTED_RECORD }, GUIDES_REPO))).toBe("not_found")
})

test("the page of the repository, the handshake and the lists hold only the manifest", async () => {
  const page = await app.request(REPO)
  expect(page.status).toBe(200)
  assertNothingHidden(await page.text(), "GET")
  // There is no push stream: a GET that accepts one is 405 even when it names JSON too, as Codex does.
  for (const accept of ["text/event-stream", "text/event-stream, application/json"]) {
    expect((await app.request(REPO, { headers: { accept } })).status, accept).toBe(405)
  }
  const initialize = { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } }
  for (const [method, params] of [["initialize", initialize], ["ping", {}], ["tools/list", {}]] as const) {
    expect(await rpc(method, params), method).toHaveProperty("result")
  }
  // No resources and no prompts: they would be another way to the same files.
  for (const [method, params] of [
    ["resources/list", {}], ["resources/templates/list", {}], ["resources/read", { uri: `mirabase://spaces/${TREE_SPACE}/files/.mirabase/memory/MEMORY.md` }],
    ["prompts/list", {}], ["prompts/get", { name: "release" }],
  ] as const) expect((await rpc(method, params)).error?.code, method).toBe(-32_601)
})

test("a credential of the caller does not widen what a repository serves", async () => {
  const response = await app.request(REPO, {
    method: "POST", headers: { ...keyHeaders(admin.token), accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mira.files.read", arguments: { path: "/.mirabase/memory/MEMORY.md" } } }),
  })
  const text = await response.text()
  assertNothingHidden(text, "with a key")
  expect(text).toContain("not_found")
})

test("a symlink into the reserved folder does not reach a repository", async () => {
  const link = { op: "symlink", path: "/shortcut", target: ".mirabase/memory/MEMORY.md" }
  expect((await send("POST", `/v2/spaces/${TREE_SPACE}/tree/operations`, { operations: [link] })).status).toBe(422)
  const branches = branchClient(() => app, () => admin.token)
  const branch = await branches.create("shortcut")
  await ok(branches.ops(branch.id, [link, { ...link, path: "/guides/shortcut", target: "../.mirabase/skills" }]))
  const merged = await ok<{ skipped: readonly string[] }>(branches.merge(branch.id, { message: "m" }))
  expect(merged.skipped.toSorted()).toEqual(["/guides/shortcut", "/shortcut"])
  for (const path of ["/shortcut", "/guides/shortcut"]) {
    await byPath("mira.files.read", path, false)
    await byPath("mira.files.list", path, false)
  }
  const listed = (await pages({ recursive: true })).flatMap((page) => page.data.map((row) => row.path))
  expect(listed.filter((path) => path.includes("shortcut"))).toEqual([])
})
