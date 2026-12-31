// Which keys reach a Space (keys-here.ts), for the counts of the sidebar and of Home.
import assert from "node:assert/strict"
import { test } from "node:test"

import { splitKeys } from "./keys-here.ts"

const engine = (members: readonly string[] | undefined) => {
  const asked: string[] = []
  return {
    asked, baseUrl: "https://api.test",
    fetch: (async (url: string | URL | Request) => {
      asked.push(new URL(String(url)).pathname)
      return members === undefined ? new Response("{}", { status: 403 }) : Response.json({ data: members.map((principal_id) => ({ principal_id, role: "editor", write_mode: "direct" })) })
    }) as typeof fetch,
  }
}
type Key = { readonly id: string; readonly principal_id: string; readonly allowed_space_ids?: readonly string[] }
const named: Key = { id: "named", principal_id: "p1", allowed_space_ids: ["s1"] }
const other: Key = { id: "other", principal_id: "p1", allowed_space_ids: ["s2"] }
const open: Key = { id: "open", principal_id: "p1" }
const away: Key = { id: "away", principal_id: "p2" }
const ids = async (api: ReturnType<typeof engine>, keys: readonly Key[]) => {
  const { here, elsewhere } = await splitKeys(api, "s1", keys)
  return [here.map((key) => key.id), elsewhere.map((key) => key.id)]
}

test("a key reaches the Space when its own list allows it and its holder is a member there", async () => {
  const api = engine(["p1"])
  assert.deepEqual(await ids(api, [named, other, open, away, { ...named, id: "left", principal_id: "p2" }]), [["named", "open"], ["other", "away", "left"]])
  assert.deepEqual(api.asked, ["/v2/spaces/s1/members"])
  const quiet = engine(["p1"])
  assert.deepEqual(await ids(quiet, [other]), [[], ["other"]])
  assert.deepEqual(quiet.asked, [], "nothing is read when no key names this Space")
})

test("members that cannot be read hide no key", async () => {
  assert.deepEqual(await ids(engine(undefined), [open, away, other]), [["open", "away"], ["other"]])
})
