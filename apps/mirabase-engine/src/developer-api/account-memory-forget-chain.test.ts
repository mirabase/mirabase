import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { openSharedSchema, type SharedSchema } from "../testing/concurrency.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { errorOf, FILE_ENV, type Json } from "./file-test-support.js"

// Correcting an account memory writes a new one and keeps the old one as history. Forgetting the new one used to leave
// every older wording in the database, readable by its id.

let schema: SharedSchema
let api: ApiKeyFixture
let owner: SeededApiKey
let holder: Db

beforeEach(async () => {
  schema = await openSharedSchema()
  api = await createApiKeyFixture({ engineEnv: FILE_ENV, dataDir: schema.dataDir })
  owner = await api.seedKey({ principalId: "principal-alice" })
  holder = await schema.openUnscoped()
})

afterEach(async () => {
  await api.close()
  await schema.dispose()
})

function send(method: string, path: string, body?: Json): Promise<Response> {
  return Promise.resolve(api.appWithEnv(FILE_ENV).request(path, {
    method, headers: keyHeaders(owner.token), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

async function idOf(response: Response): Promise<string> {
  expect(response.status, await response.clone().text()).toBeLessThan(300)
  return (await response.json() as { id: string }).id
}

const remember = async (text: string): Promise<string> => idOf(await send("POST", "/v2/memories", { scope: "account", kind: "preference", text }))
const correct = async (id: string, text: string): Promise<string> => idOf(await send("POST", `/v2/memories/${id}/correct`, { text }))

type Item = { readonly id: string; readonly status: string; readonly entry_id: string | null; readonly purge_entry_ids: readonly string[] }

async function items(ids: readonly string[]): Promise<readonly Item[]> {
  const rows = (await api.admin.query<Item>("SELECT id, status, entry_id, purge_entry_ids FROM account_memory_items WHERE id = ANY($1::text[])", [[...ids]])).rows
  return ids.flatMap((id) => rows.filter((row) => row.id === id))
}

/** Everywhere the wording of an account memory is stored. */
async function stored(word: string): Promise<number> {
  return (await api.admin.query<{ n: number }>(
    `SELECT ((SELECT count(*) FROM facts WHERE statement LIKE $1) + (SELECT count(*) FROM observations WHERE quote LIKE $1)
           + (SELECT count(*) FROM documents WHERE content LIKE $1) + (SELECT count(*) FROM account_memory_items WHERE value::text LIKE $1
              OR provenance::text LIKE $1))::int AS n`, [`%${word}%`],
  )).rows[0]?.n ?? -1
}

async function chainOfThree(): Promise<readonly [string, string, string]> {
  const first = await remember("Drinks sencha in the morning")
  const second = await correct(first, "Drinks matcha in the morning")
  return [first, second, await correct(second, "Drinks oolong in the morning")]
}

test("forgetting a corrected account memory also forgets every wording it replaced", async () => {
  const chain = await chainOfThree()
  const other = await remember("Plays the cello")
  const anchors = (await items(chain)).map((item) => item.entry_id)
  expect(anchors).not.toContain(null)
  expect(await stored("sencha")).toBeGreaterThan(0)

  expect((await send("DELETE", `/v2/memories/${chain[2]}`)).status).toBeLessThan(300)

  expect(await items(chain)).toEqual(chain.map((id) => ({ id, status: "forgotten", entry_id: null, purge_entry_ids: [] })))
  for (const word of ["sencha", "matcha", "oolong"]) expect(await stored(word), word).toBe(0)
  for (const id of chain) expect((await send("GET", `/v2/memories/${id}`)).status, id).toBe(404)
  const entries = await api.admin.query<{ deleted: boolean; source_type: string }>("SELECT deleted, source_type FROM entries WHERE id = ANY($1::text[])", [anchors])
  expect(entries.rows).toEqual(anchors.map(() => ({ deleted: true, source_type: "purged" })))
  expect((await send("GET", `/v2/memories/${other}`)).status).toBe(200)
})

test("forgetting a replaced wording takes the older ones and leaves the current memory", async () => {
  const chain = await chainOfThree()
  expect((await send("DELETE", `/v2/memories/${chain[1]}`)).status).toBeLessThan(300)
  expect((await items(chain)).map((item) => item.status)).toEqual(["forgotten", "forgotten", "active"])
  expect((await send("GET", `/v2/memories/${chain[2]}`)).status).toBe(200)
})

test("undo withdraws only the correction and brings the previous wording back", async () => {
  const chain = await chainOfThree()
  expect((await send("POST", `/v2/memories/${chain[2]}/undo`)).status).toBeLessThan(300)
  expect((await items(chain)).map((item) => item.status)).toEqual(["active", "active", "forgotten"])
  expect(await (await send("GET", `/v2/memories/${chain[1]}`)).json()).toMatchObject({ status: "confirmed", text: "Drinks matcha in the morning" })
})

test("a replaced wording held by another write: 409, and nothing is forgotten", async () => {
  const chain = await chainOfThree()
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM account_memory_items WHERE id = $1 FOR UPDATE", [chain[0]])
  const refused = await send("DELETE", `/v2/memories/${chain[2]}`)
  await holder.exec("ROLLBACK")
  expect(refused.status, await refused.clone().text()).toBe(409)
  expect(await errorOf(refused)).toMatchObject({ code: "conflict" })
  expect((await items(chain)).map((item) => item.status)).toEqual(["active", "active", "active"])
  expect((await send("DELETE", `/v2/memories/${chain[2]}`)).status).toBeLessThan(300)
  expect((await items(chain)).map((item) => item.status)).toEqual(["forgotten", "forgotten", "forgotten"])
})
