import { expect, test } from "vitest"

import { createApiKeyVerifier, createPgPrincipalDirectory, resolveAuthContext } from "../access/auth/index.js"
import type { MemoryProvenance } from "../cloud-api/memory-view.js"
import { processUntilIdle } from "../ingest.js"
import { confirmAccountMemory, createAccountMemory } from "../memory-store/service.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders } from "./api-key-test-support.js"
import { FILE_ENV, fileClient } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

test("inferred account memory quotes only its own capture, never the supporting documents", async () => {
  const env = { ...FILE_ENV, MIRABASE_MEMORY_DREAMING: "on" }
  const fixture = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  try {
    const app = fixture.appWithEnv(env)
    const key = await fixture.seedKey({ principalId: "principal-alice" })
    const auth = await resolveAuthContext({ authorization: `Bearer ${key.token}` }, {
      verifier: createApiKeyVerifier(fixture.admin), directory: createPgPrincipalDirectory(fixture.admin),
    })
    const files = fileClient(app, () => key.token)
    const quote = "The first slot is Friday."
    const schedule = await files.write("/schedule.md", quote)
    const decision = await files.write("/decision.md", "Use the first slot.")
    await processUntilIdle(fixture.engine)
    const refs = [schedule, decision].map(({ entry, version_id }) => ({ entry_id: entry.id, version_id }))
    const pending = await createAccountMemory(fixture.engine, auth, {
      kind: "fact", text: "Launch on Friday.", mode: "inferred", idempotency_key: "launch-approval",
      source: { kind: "inference", entry_ids: refs.map((ref) => ref.entry_id), quote },
    })
    const path = `/v2/memories/${encodeURIComponent(pending.memory_id)}/provenance`
    const sources = async () => {
      const response = await app.request(path, { headers: keyHeaders(key.token) })
      expect(response.status, await response.clone().text()).toBe(200)
      return (await response.json() as MemoryProvenance).sources
    }
    expect(pending.entry_id).toBeNull()
    const candidate = await sources()
    expect(candidate).toHaveLength(2)
    expect.soft(candidate).toEqual(expect.arrayContaining(refs))

    const approved = await confirmAccountMemory(fixture.engine, auth, pending.memory_id)
    await processUntilIdle(fixture.engine)
    const confirmed = await sources()
    expect(confirmed).toHaveLength(3)
    expect(confirmed).toEqual(expect.arrayContaining([{ entry_id: approved.entry_id, version_id: expect.any(String), quote }, ...refs]))
    const capture = confirmed.find((source) => source.entry_id === approved.entry_id)
    if (!capture) throw new Error("missing account capture")
    // The account capture is private to the memory store. Verify its text here without exposing it as a file.
    const pinned = await app.request(`/v2/entries/${capture.entry_id}/content?view=text&version=${capture.version_id}`, { headers: keyHeaders(key.token) })
    expect(pinned.status).toBe(404)
    const stored = await fixture.admin.query(
      "SELECT d.content FROM documents d JOIN versions v ON v.id = d.version_id WHERE v.entry_id = $1 AND v.id = $2",
      [capture.entry_id, capture.version_id],
    )
    expect(stored.rows).toEqual([{ content: quote }])

    // The schedule can change independently. The capture still contains the approved wording.
    const changed = await files.write("/schedule.md", "The first slot is Monday.")
    await processUntilIdle(fixture.engine)
    const response = await app.request("/mcp/full", {
      method: "POST",
      headers: keyHeaders(key.token, { "mcp-protocol-version": "2025-06-18" }),
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mira.memory.get", arguments: { memory_id: pending.memory_id } },
      }),
    })
    expect(response.status).toBe(200)
    const reply = await response.json() as { result: { isError: boolean; structuredContent: { provenance: MemoryProvenance } } }
    expect(reply.result.isError).toBe(false)
    const reloaded = reply.result.structuredContent.provenance.sources
    expect(reloaded.filter((source) => source.quote !== undefined)).toEqual([capture])
    expect(reloaded).toContainEqual({ entry_id: schedule.entry.id, version_id: changed.version_id })

    const scoped = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [TREE_SPACE] })
    expect((await app.request(path, { headers: keyHeaders(scoped.token) })).status).toBe(403)
  } finally {
    await fixture.close()
  }
}, 120_000)
