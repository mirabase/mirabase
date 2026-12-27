import type { Transaction } from "@mirabase/database"
import { beforeEach, expect, test, vi } from "vitest"

import type { Engine } from "../engine.js"
import { recordPair, replaceMemoryEntry } from "../memory/conflict-relations.js"
import type { JobRow } from "./job-row.js"
import { applyMemoryConflicts, judgeMemoryConflicts } from "./memory-conflicts.js"

// Which conclusions are carried out and which are only noted, with a stubbed database, vector index and model. The same
// check over real routes and PostgreSQL is `developer-api/memory-conflicts.test.ts`.

vi.mock("../memory/conflict-relations.js", async (original) => ({
  ...await original<typeof import("../memory/conflict-relations.js")>(),
  recordPair: vi.fn(() => Promise.resolve()),
  replaceMemoryEntry: vi.fn(() => Promise.resolve(true)),
}))

type Row = { readonly id: string; readonly text: string; readonly day: number; readonly writer?: string | null; readonly owner?: string; readonly managed?: boolean }

const WRITTEN: Row = { id: "new", text: "Customer exports are written as CSV", day: 9 }
const EARLIER: Row = { id: "earlier", text: "Customer exports are written as XML", day: 1 }
const AGENTS: Row = { id: "agents", text: "The logo is blue", day: 2, writer: "agent-b", owner: "agent:agent-b" }

const sideRow = (row: Row, conflicts: string): Record<string, unknown> => ({
  id: row.id, entry_id: row.id, version_id: `version-${row.id}`, text: row.text, kind: "decision",
  stated_at: `2026-10-0${String(row.day)}T00:00:00.000000Z`, writer: row.writer === undefined ? "owner" : row.writer,
  owner_actor: row.owner ?? "user", pinned: false, managed: row.managed ?? true, space_id: "space", settings: { conflicts },
})

type Relation = "changes" | "repeats" | "unrelated"

/** Saves WRITTEN next to `saved`; `relations` is the model's answer by memory id, `unrelated` for the others. */
async function check(saved: readonly Row[], relations: Readonly<Record<string, Relation>>, conflicts = "replace"): Promise<readonly string[]> {
  const rows = new Map([WRITTEN, ...saved].map((row) => [row.id, sideRow(row, conflicts)]))
  const answer = (sql: string, params: readonly unknown[]): readonly unknown[] => {
    if (sql.includes("SELECT e.source_type")) return [{ source_type: "memory" }]
    if (sql.includes("extraction_settings AS settings")) return (params[1] as readonly string[]).flatMap((id) => rows.get(id) ?? [])
    if (sql.includes("JOIN entries own")) return saved.map(({ id }) => ({ entry_id: id, id, space_id: "space" }))
    if (sql.includes("array_to_json(vec_f32)")) return [{ vec: "[1,0]" }]
    return []
  }
  const db = { query: (sql: string, params: readonly unknown[] = []) => Promise.resolve({ rows: answer(sql, params) }) }
  const prompts: string[] = []
  const engine = {
    db, tenant: "tenant", env: { MIRABASE_DEVELOPER_API: "on", MIRABASE_MEMORY_CONFLICTS: "on" }, embedder: { model: "stub" },
    entryCentroidCandidateIndex: {
      searchCentroids: ({ filter }: { filter: { entryIds: readonly string[] } }) => Promise.resolve(filter.entryIds.map((entryId) => ({ entryId }))),
    },
    distiller: {
      configured: true,
      extractFacts: (prompt: string) => {
        prompts.push(prompt)
        const sent = JSON.parse(prompt) as { new: { text: string }; saved: { id: string; text: string }[] }
        return Promise.resolve({
          kind: "generated",
          json: JSON.stringify({
            results: sent.saved.map(({ id, text }) => ({
              id, relation: relations[saved.find((row) => row.text === text)?.id ?? ""] ?? "unrelated", certain: true,
              new_quote: sent.new.text, saved_quote: text,
            })),
          }),
        })
      },
    },
  } as unknown as Engine
  const job = { tenant: "tenant", entry_id: WRITTEN.id, version_id: "version-new", attempts: 0, stage: "relate" } as unknown as JobRow
  const judged = await judgeMemoryConflicts(engine, job)
  await applyMemoryConflicts(db as unknown as Transaction, engine, job, judged)
  return prompts
}

const replaced = (): readonly string[] => vi.mocked(replaceMemoryEntry).mock.calls.map(([, , pair]) => pair.olderId)
const noted = (): readonly unknown[] => vi.mocked(recordPair).mock.calls.map(([, , pair]) => [pair.older.id, pair.relation, pair.code])

beforeEach(() => { vi.clearAllMocks() })

test("a certain change between two memories of the same writer replaces the earlier one", async () => {
  await check([EARLIER, { id: "other", text: "Invoices are sent on Mondays", day: 3 }], { earlier: "changes" })
  expect(replaced()).toEqual(["earlier"])
  expect(noted()).toEqual([])
})

test.each([
  { who: "an agent", other: AGENTS },
  { who: "an agent that may only propose now", other: { ...AGENTS, managed: false } },
  { who: "an agent that wrote later", other: { ...AGENTS, day: 10 } },
  { who: "another member", other: { ...AGENTS, writer: "carol", owner: "user" } },
  { who: "an unknown writer", other: { ...AGENTS, writer: null, owner: "user" } },
  { who: "the same writer for another owner", other: { ...AGENTS, writer: "owner" } },
])("with a memory of $who in the same prompt the change is noted, not made", async ({ other }) => {
  const prompts = await check([EARLIER, other], { earlier: "changes" })
  // One call for all of them; the other memory was called unrelated and still counts.
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain(other.text)
  expect(replaced()).toEqual([])
  expect(noted()).toEqual([["earlier", "may_update", "uncertain"]])
})

test("the more exact reason of a pair stays, and so do repetitions", async () => {
  await check([EARLIER, { ...AGENTS, text: "Customer exports are written as JSON" }], { earlier: "repeats", agents: "changes" })
  expect(replaced()).toEqual([])
  expect(noted()).toEqual([["earlier", "may_repeat", undefined], ["agents", "may_update", "other_writer"]])
})

test("a Space that asks for proposals gets the same notes as before", async () => {
  await check([EARLIER, AGENTS], { earlier: "changes" }, "propose")
  expect(replaced()).toEqual([])
  expect(noted()).toEqual([["earlier", "may_update", "proposals_only"]])
})
