import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { DORMANT_VETO_FACT_PATTERN, factDigestSql } from "../dreaming/marks.js"
import { processUntilIdle } from "../ingest.js"
import { DORMANT_VETO_SUBJECT_FACT, ERASED_FACT_DIGEST, eraseFactDerivatives } from "../memory/fact-derivatives.js"
import { createApiKeyFixture, type ApiKeyFixture } from "./api-key-test-support.js"
import {
  breakQuote, dream, dreamingFixtureOptions, factIdOf, ok, openDreamWorld, send, writeAndDistill, TREE_SPACE, TREE_TENANT,
  type DreamWorld,
} from "./dreams-test-support.js"

// Rows keyed by a fact that no foreign key reaches (lifecycle registry x1, step `fact.eraseDerivatives`). Before x1 a
// purge left all of them and forgetting left the dreaming marks, served counters and dormancy vetoes until the daily
// dangling sweep; forgetting an account memory left the links too, and every path left the content digests on the
// dreaming actions. Each path that deletes facts now erases them in the same transaction.

let fixture: ApiKeyFixture
let world: DreamWorld

beforeEach(async () => {
  fixture = await createApiKeyFixture(dreamingFixtureOptions())
  world = await openDreamWorld(fixture)
})
afterEach(async () => { await fixture.close() })

type Seeded = { readonly entry: string; readonly fact: string; readonly other: string }

/** Two files; the done-fact of the first gets one row in every derivative table, and a real dream run acts on it. */
async function seed(): Promise<Seeded> {
  const entry = await writeAndDistill(world, "/notes/a.md", "晨会过了一遍进度", "把部署切到东京")
  const otherEntry = await writeAndDistill(world, "/notes/b.md", "晨会过了一遍清单", "把部署切到新加坡")
  const fact = await factIdOf(world, entry, "做过：晨会过了一遍进度")
  const other = await factIdOf(world, otherEntry, "做过：晨会过了一遍清单")
  // A real run: D1 marks the fact whose quote is missing and writes an action with its content digest.
  await breakQuote(world, fact)
  await dream(world)
  const q = fixture.admin.query.bind(fixture.admin)
  await q("INSERT INTO task_states (fact_id, tenant, state) VALUES ($1, $2, 'open') ON CONFLICT DO NOTHING", [fact, TREE_TENANT])
  await q(
    `INSERT INTO memory_served (tenant, fact_id, space_id, served_count, last_served_at) VALUES ($1, $2, $3, 3, now()), ($1, $4, $3, 1, now())`,
    [TREE_TENANT, fact, TREE_SPACE, other],
  )
  await q(
    `INSERT INTO memory_fact_links (tenant, fact_id, target_fact_id, space_id, cell, kind, dream_run_id, proposal_id, created_by)
     VALUES ($1, $2, $3, $4, 'project', 'merge', 'drm_x', 'mpr_x', 'p')`,
    // The erased fact as the closed member of a merge: its own link goes. A link whose kept fact is erased stays for the
    // lifecycle sweep's revival (`dreams-keeper-loss.test.ts`).
    [TREE_TENANT, fact, other, TREE_SPACE],
  )
  await q(
    `INSERT INTO memory_dream_vetoes (tenant, space_id, cell, action, subject, dream_run_id, created_by)
     SELECT $1, $2, 'project', 'dormant', f.id || '@ver_x@' || ${factDigestSql("f")}, 'drm_x', 'p' FROM facts f WHERE f.id = ANY($3::text[])`,
    [TREE_TENANT, TREE_SPACE, [fact, other]],
  )
  const before = await derivatives(fact)
  expect(before).toMatchObject({ task_states: 1, marks: 1, served: 1, links: 1, vetoes: 1 })
  expect(before.digests).toBeGreaterThan(0)
  return { entry, fact, other }
}

async function derivatives(fact: string, tenant: string = TREE_TENANT): Promise<Readonly<Record<string, number>>> {
  const row = (await fixture.admin.query<Record<string, number>>(
    `SELECT (SELECT count(*)::int FROM task_states WHERE tenant = $3 AND fact_id = $1) AS task_states,
            (SELECT count(*)::int FROM memory_fact_marks WHERE tenant = $3 AND fact_id = $1) AS marks,
            (SELECT count(*)::int FROM memory_served WHERE tenant = $3 AND fact_id = $1) AS served,
            (SELECT count(*)::int FROM memory_fact_links WHERE tenant = $3 AND fact_id = $1) AS links,
            (SELECT count(*)::int FROM memory_dream_vetoes WHERE tenant = $3 AND subject LIKE $1 || '@%') AS vetoes,
            (SELECT count(*)::int FROM memory_dream_actions WHERE tenant = $3 AND fact_id = $1 AND fact_digest IS DISTINCT FROM $2 AND fact_digest IS NOT NULL) AS digests,
            (SELECT count(*)::int FROM memory_dream_actions WHERE tenant = $3 AND fact_id = $1) AS actions`,
    [fact, ERASED_FACT_DIGEST, tenant],
  )).rows[0]
  if (row === undefined) throw new Error("no row")
  return row
}

const erased = { task_states: 0, marks: 0, served: 0, links: 0, vetoes: 0, digests: 0 }

const OTHER_TENANT = "tenant-elsewhere"
const OTHER_SPACE = "col-elsewhere-x1"

/**
 * Copies the derivative rows of `fact` into another tenant, under the same fact id (their keys start with the tenant, so a
 * copied or imported database can repeat an id). The erase must leave all of them. `task_states` is keyed by the fact id
 * alone, so it cannot hold the same id twice and is not copied.
 */
async function seedOtherTenant(fact: string): Promise<void> {
  const q = fixture.admin.query.bind(fixture.admin)
  const as = (table: string, extra: string): string =>
    `(jsonb_populate_record(NULL::${table}, to_jsonb(r) || jsonb_build_object('tenant', $1::text${extra}))).*`
  await q("INSERT INTO collections (id, tenant, name) VALUES ($1, $2, $1)", [OTHER_SPACE, OTHER_TENANT])
  for (const table of ["memory_served", "memory_fact_marks", "memory_fact_links"]) {
    await q(
      `INSERT INTO ${table} SELECT ${as(table, ", 'space_id', $4::text")} FROM ${table} r
        WHERE r.tenant = $2 AND (r.fact_id = $3${table === "memory_fact_links" ? " OR r.target_fact_id = $3" : ""})`,
      [OTHER_TENANT, TREE_TENANT, fact, OTHER_SPACE],
    )
  }
  await q(
    `INSERT INTO memory_dream_vetoes SELECT ${as("memory_dream_vetoes", ", 'space_id', $4::text")} FROM memory_dream_vetoes r
      WHERE r.tenant = $2 AND r.subject LIKE $3 || '@%'`,
    [OTHER_TENANT, TREE_TENANT, fact, OTHER_SPACE],
  )
  await q(
    `INSERT INTO memory_dream_runs SELECT ${as("memory_dream_runs", ", 'space_id', $3::text")} FROM memory_dream_runs r
      WHERE r.tenant = $2 AND r.id IN (SELECT run_id FROM memory_dream_actions WHERE tenant = $2 AND fact_id = $4)`,
    [OTHER_TENANT, TREE_TENANT, OTHER_SPACE, fact],
  )
  await q(`INSERT INTO memory_dream_actions SELECT ${as("memory_dream_actions", "")} FROM memory_dream_actions r WHERE r.tenant = $2 AND r.fact_id = $3`, [OTHER_TENANT, TREE_TENANT, fact])
}

describe("every path that deletes facts erases what is derived from them", () => {
  test("the dormancy veto pattern is the one dreaming uses", () => {
    expect(DORMANT_VETO_SUBJECT_FACT).toBe(DORMANT_VETO_FACT_PATTERN)
  })

  test("forgetting through the API", async () => {
    const s = await seed()
    await ok(await send(world, "DELETE", `/v2/memories/${encodeURIComponent(s.fact)}?mode=erase`))
    expect((await fixture.admin.query("SELECT 1 FROM facts WHERE id = $1", [s.fact])).rows).toEqual([])
    const after = await derivatives(s.fact)
    expect(after).toMatchObject(erased)
    // The actions stay for the run report; only the digest goes.
    expect(after.actions).toBeGreaterThan(0)
    expect((await derivatives(s.other)).served).toBe(1)
    expect((await derivatives(s.other)).vetoes).toBe(1)
  })

  test("purging the source entry", async () => {
    const s = await seed()
    expect((await send(world, "POST", `/v2/entries/${s.entry}/purge`)).status).toBe(202)
    await processUntilIdle(fixture.engine)
    expect((await fixture.admin.query("SELECT 1 FROM facts WHERE id = $1", [s.fact])).rows).toEqual([])
    expect(await derivatives(s.fact)).toMatchObject(erased)
    expect((await derivatives(s.other)).served).toBe(1)
  })

  test("rows of another tenant that carry the same fact id stay, on both paths", async () => {
    const s = await seed()
    await seedOtherTenant(s.fact)
    const copied = await derivatives(s.fact, OTHER_TENANT)
    expect(copied).toMatchObject({ task_states: 0, marks: 1, served: 1, links: 1, vetoes: 1 })
    expect(copied.digests).toBeGreaterThan(0)
    expect((await send(world, "POST", `/v2/entries/${s.entry}/purge`)).status).toBe(202)
    await processUntilIdle(fixture.engine)
    expect(await derivatives(s.fact)).toMatchObject(erased)
    expect(await derivatives(s.fact, OTHER_TENANT)).toEqual(copied)
    const other = await writeAndDistill(world, "/notes/c.md", "晨会过了一遍预算", "把部署切到首尔")
    const fact = await factIdOf(world, other, "做过：晨会过了一遍预算")
    await fixture.admin.query(
      "INSERT INTO memory_served (tenant, fact_id, space_id, served_count, last_served_at) VALUES ($1, $2, $3, 2, now())",
      [OTHER_TENANT, fact, OTHER_SPACE],
    )
    await ok(await send(world, "DELETE", `/v2/memories/${encodeURIComponent(fact)}?mode=erase`))
    expect((await derivatives(fact, OTHER_TENANT)).served).toBe(1)
  })

  test("each statement is limited to its tenant by itself, not by row-level security", async () => {
    // The paths above run under the tenant's scope, so row-level security would hide the other tenant's rows even if a
    // statement lost its tenant condition. Here the erase runs on the all-tenants connection, where only the condition
    // keeps it to one tenant.
    const s = await seed()
    await seedOtherTenant(s.fact)
    const copied = await derivatives(s.fact, OTHER_TENANT)
    await eraseFactDerivatives(fixture.admin, TREE_TENANT, [s.fact])
    expect(await derivatives(s.fact)).toMatchObject(erased)
    expect(await derivatives(s.fact, OTHER_TENANT)).toEqual(copied)
  })
})
