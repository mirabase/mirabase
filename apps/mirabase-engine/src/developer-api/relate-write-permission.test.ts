import { afterAll, beforeAll, describe, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { SUPERSEDE_NO_IDENTITY_MIN_CHARS, SUPERSEDE_SIM, SUPERSEDE_SIM_NO_IDENTITY } from "../ingest/stage-relate.js"
import { FakeEntryCentroidCandidateIndex, FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { errorOf, FILE_ENV, fileClient } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"
import { MEMBERS, ok, OPERATIONS, SPACE } from "./write-root-test-support.js"

// Who may take an older entry out of retrieval by storing an edited version of it (`ingest/stage-relate.ts`).
//
// What an agent writes replaces an entry of someone else only where the agent may change that entry directly: in
// `direct` mode, or in a Space it owns (`proposalBoundary`). In a Space of someone else, an agent replaces a memory it
// did not write with a correction (`POST /v2/memories/{memory_id}/correct`), which is recorded, never by storing a
// similar one. Real routes, keys, database and worker; a stub reports the similarity.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}

/** Rules about one subject; the subject keeps the tests apart in search. */
const rules = (subject: string): string => [
  `# ${subject} rules`, "",
  `${subject} requests are answered by the office. A request names the person responsible, the reason and the date it is needed, and it reaches the office before noon.`, "",
  `The office keeps a list of open ${subject} requests and goes through it with the team. A request that is still open after that goes to the team lead, who decides on the same day and writes the reason into the list.`, "",
].join("\n")

/** The same rules with a paragraph more: by names and texts, `rules` is an earlier version of it. */
const longer = (subject: string): string => `${rules(subject)}\nThe list is kept in the shared folder of the office.\n`

type Write = {
  /** Stored entries the index reports as near-identical to what is written. */
  readonly near?: readonly string[]
  readonly score?: number
  /** Key of the writer; the owner when left out. */
  readonly token?: string
}

type Ingest = Write & {
  /** The text counts as this web page; nothing is fetched. */
  readonly url?: string
  readonly space?: string
  /** Runs after the text is stored and before it is processed. */
  readonly meanwhile?: () => Promise<void>
}

/** alice owns the Space, carol is a person with the editor role, the agent is `principal-editor`, the helper a second agent. */
async function open() {
  const index = new FakeEntryCentroidCandidateIndex()
  const fixture: ApiKeyFixture = await createApiKeyFixture({
    engineEnv: ENV, parsers: textParsers(), classifier: scriptedClassifier(),
    searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    engineOverrides: { entryCentroidCandidateIndex: index },
  })
  const { admin, engine } = fixture
  await admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await admin.query("UPDATE principals SET roles = ARRAY['agent'] WHERE id = 'principal-editor'")
  await admin.query("UPDATE principals SET roles = ARRAY['agent'], capabilities = ARRAY['knowledge:read', 'knowledge:write'] WHERE id = 'principal-agent'")
  const alice = (await fixture.seedKey({ principalId: "principal-alice" })).token
  const carol = (await fixture.seedKey({ principalId: "principal-carol" })).token
  const agent = (await fixture.seedKey({ principalId: "principal-editor" })).token
  const helper = (await fixture.seedKey({ principalId: "principal-agent" })).token
  const app = fixture.appWithEnv(ENV)
  const files = fileClient(app, () => alice)

  const send = (method: string, path: string, body: unknown, token = alice): Promise<Response> =>
    Promise.resolve(app.request(path, { method, headers: keyHeaders(token), body: JSON.stringify(body) }))

  /** Runs the queue while the index reports `near`, with the text these entries have now. */
  const settle = async (near: readonly string[] = [], score = SUPERSEDE_SIM_NO_IDENTITY): Promise<void> => {
    const rows = await admin.query<{ id: string; current_version_id: string }>(
      "SELECT id, current_version_id FROM entries WHERE id = ANY($1::text[])", [[...near]],
    )
    index.returns(rows.rows.map((row) => ({ entryId: row.id, sourceVersionId: row.current_version_id, score })))
    try {
      await processUntilIdle(engine)
    } finally {
      index.returns([])
    }
  }

  return {
    fixture, files, alice, carol, agent, helper, send,

    write: async (path: string, text: string, { near, score, token }: Write = {}): Promise<string> => {
      const receipt = await files.write(path, text, {}, token)
      await settle(near, score)
      return receipt.entry.id
    },

    copy: async (from: string, to: string, { near, score, token }: Write = {}): Promise<string> => {
      const { copies } = await ok<{ copies: readonly { entry_id: string }[] }>(
        await send("POST", OPERATIONS, { operations: [{ op: "copy", from, to }] }, token),
      )
      await settle(near, score)
      const copied = copies[0]
      if (copied === undefined) throw new Error(`no copy of ${from}`)
      return copied.entry_id
    },

    /** Stores a text without a path. */
    ingest: async (text: string, { near, score, token, url, space = SPACE, meanwhile }: Ingest = {}): Promise<string> => {
      const receipt = await ok<{ entry_id: string }>(await send("POST", `${space}/ingest`, { kind: "text", text }, token), 202)
      if (url !== undefined) await admin.query("UPDATE entries SET canonical_url = $2 WHERE id = $1", [receipt.entry_id, url])
      await meanwhile?.()
      await settle(near, score)
      return receipt.entry_id
    },

    /** Stores a memory of the Space and processes it. */
    remember: async (text: string, { near, score, token }: Write = {}): Promise<string> => {
      const { id } = await ok<{ id: string }>(await send("POST", "/v2/memories", { scope: "project", space_id: TREE_SPACE, kind: "decision", text }, token), 201)
      await settle(near, score)
      return id
    },

    /** Sets what a member may do; an omitted write mode is the default, `proposal`. */
    member: async (principalId: string, limits: { readonly write_mode?: "direct" | "proposal" } = {}): Promise<void> => {
      await ok(await send("PUT", `${MEMBERS}/${principalId}`, { role: "editor", write_mode: "proposal", ...limits }))
    },

    /** The entry that took this one out of retrieval; null when it is still there. */
    replacedBy: async (entryId: string): Promise<string | null> => {
      const row = (await admin.query<{ superseded_by: string | null }>("SELECT superseded_by FROM entries WHERE id = $1", [entryId])).rows[0]
      if (row === undefined) throw new Error(`no entry ${entryId}`)
      return row.superseded_by
    },

    /** The entries a search returns. */
    found: async (query: string): Promise<readonly string[]> => {
      const { data } = await ok<{ data: readonly { entry_id: string }[] }>(await send("POST", "/v2/retrieval/search", { query }))
      return [...new Set(data.map((hit) => hit.entry_id))]
    },
  }
}

let world: Awaited<ReturnType<typeof open>>

beforeAll(async () => { world = await open() }, 120_000)
afterAll(async () => { await world.fixture.close() })

test("the sample texts are long enough for the comparison without a shared identity", () => {
  expect(rules("Bilby").length).toBeGreaterThanOrEqual(SUPERSEDE_NO_IDENTITY_MIN_CHARS)
})

describe("files", () => {
  test("an agent in proposal mode leaves another person's file in retrieval when it writes an edited version or a copy next to it", async () => {
    const file = await world.write("/policies/wombat.md", rules("Wombat"))
    await world.member("principal-editor")
    const refused = await world.files.put("/policies/wombat.md", longer("Wombat"), {}, world.agent)
    expect({ status: refused.status, code: (await errorOf(refused))["code"] }).toEqual({ status: 403, code: "proposal_required" })

    const edited = await world.write("/policies/wombat v2.md", longer("Wombat"), { near: [file], token: world.agent })
    expect(await world.replacedBy(file)).toBeNull()
    await world.copy("/policies/wombat.md", "/policies/wombat (1).md", { near: [file], token: world.agent })
    expect(await world.replacedBy(file)).toBeNull()
    expect(await world.found("Wombat")).toEqual(expect.arrayContaining([file, edited]))
  })

  test.each([
    { who: "the same person", subject: "Bilby", first: "alice", then: "alice", mode: "proposal" },
    { who: "another person with the editor role", subject: "Quokka", first: "alice", then: "carol", mode: "proposal" },
    { who: "an agent in direct mode", subject: "Numbat", first: "alice", then: "agent", mode: "direct" },
    { who: "an agent in proposal mode, over its own file", subject: "Potoroo", first: "agent", then: "agent", mode: "proposal" },
  ] as const)("an edited version by $who replaces the older file", async ({ subject, first, then, mode }) => {
    await world.member("principal-carol")
    await world.member("principal-editor", { write_mode: mode })
    const older = await world.write(`/drafts/${subject}.md`, rules(subject), { token: world[first] })
    const newer = await world.write(`/drafts/${subject} v2.md`, longer(subject), { near: [older], token: world[then] })
    expect(await world.replacedBy(older)).toBe(newer)
  })
})

describe("texts and web pages without a path", () => {
  test.each([
    { whose: "a person's", subject: "Dunnart", first: "alice" },
    { whose: "another agent's", subject: "Antechinus", first: "helper" },
  ] as const)("an agent in proposal mode does not replace $whose text", async ({ subject, first }) => {
    await world.member("principal-agent")
    await world.member("principal-editor")
    const text = await world.ingest(rules(subject), { token: world[first] })
    const edited = await world.ingest(longer(subject), { near: [text], token: world.agent })
    expect(await world.replacedBy(text)).toBeNull()
    expect(await world.found(subject)).toEqual(expect.arrayContaining([text, edited]))
  })

  test("a text of an agent that has left the Space by the time it is processed replaces nothing of others", async () => {
    await world.member("principal-editor", { write_mode: "direct" })
    const text = await world.ingest(rules("Kultarr"))
    await world.ingest(longer("Kultarr"), { near: [text], token: world.agent, meanwhile: async () => {
      expect((await world.send("DELETE", `${MEMBERS}/principal-editor`, undefined)).status).toBe(204)
    } })
    expect(await world.replacedBy(text)).toBeNull()
  })

  test("an agent in proposal mode does not replace another person's web page by storing the same address", async () => {
    await world.member("principal-editor")
    const url = "https://example.com/kowari"
    const page = await world.ingest("The Kowari ferry leaves at nine.", { url })
    const similar = await world.ingest("The Kowari ferry leaves at ten.", { url, near: [page], score: SUPERSEDE_SIM, token: world.agent })
    expect(await world.replacedBy(page)).toBeNull()
    expect(await world.found("Kowari")).toEqual(expect.arrayContaining([page, similar]))
  })

  test.each([
    { who: "another person with the editor role", subject: "Ningaui", first: "alice", then: "carol", mode: "proposal" },
    { who: "an agent in direct mode", subject: "Phascogale", first: "alice", then: "agent", mode: "direct" },
    { who: "an agent in proposal mode, over its own text", subject: "Bandicoot", first: "agent", then: "agent", mode: "proposal" },
  ] as const)("an edited text by $who replaces the older one", async ({ subject, first, then, mode }) => {
    await world.member("principal-carol")
    await world.member("principal-editor", { write_mode: mode })
    const older = await world.ingest(rules(subject), { token: world[first] })
    const newer = await world.ingest(longer(subject), { near: [older], token: world[then] })
    expect(await world.replacedBy(older)).toBe(newer)
    const found = await world.found(subject)
    expect(found).toContain(newer)
    expect(found).not.toContain(older)
  })

  test("an agent replaces another person's text in a Space it owns", async () => {
    const own = await ok<{ id: string }>(await world.send("POST", "/v2/spaces", { name: "Agent notes" }, world.agent), 201)
    const space = `/v2/spaces/${own.id}`
    await ok(await world.send("PUT", `${space}/members/principal-alice`, { role: "editor" }, world.agent))
    const older = await world.ingest(rules("Cuscus"), { space })
    const newer = await world.ingest(longer("Cuscus"), { space, near: [older], token: world.agent })
    expect(await world.replacedBy(older)).toBe(newer)
  })

  test("the same address stored again by the same person replaces the older page", async () => {
    const url = "https://example.com/bettong"
    const older = await world.ingest("The Bettong ferry leaves at nine.", { url })
    const newer = await world.ingest("The Bettong ferry leaves at ten.", { url, near: [older], score: SUPERSEDE_SIM })
    expect(await world.replacedBy(older)).toBe(newer)
  })
})

describe("memories of the Space", () => {
  test("an agent in direct mode replaces a memory of the Space owner with a correction, not by storing a similar one", async () => {
    await world.member("principal-editor", { write_mode: "direct" })
    const memory = await world.remember(rules("Potto"))
    const similar = await world.remember(longer("Potto"), { near: [memory], token: world.agent })
    for (const entry of [memory, similar]) expect(await world.replacedBy(entry), entry).toBeNull()

    const correction = await ok<{ id: string; supersedes?: string }>(
      await world.send("POST", `/v2/memories/${memory}/correct`, { text: `${rules("Potto")}\nThe office is closed on Friday.` }, world.agent),
    )
    expect(correction.supersedes).toBe(memory)
    expect(await world.replacedBy(memory)).toBe(correction.id)
  })

  test.each([
    { who: "the Space owner", subject: "Quoll", by: "alice" },
    { who: "an agent", subject: "Dibbler", by: "agent" },
  ] as const)("an edited memory by $who replaces the older one by the same author", async ({ subject, by }) => {
    await world.member("principal-editor", { write_mode: "direct" })
    const older = await world.remember(rules(subject), { token: world[by] })
    const newer = await world.remember(longer(subject), { near: [older], token: world[by] })
    expect(await world.replacedBy(older)).toBe(newer)
  })
})
