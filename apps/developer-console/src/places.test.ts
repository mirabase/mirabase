// Where a page was left (`places.ts`): one place for each page, Space and set of filters, forgotten with the account.
import assert from "node:assert/strict"
import { test } from "node:test"

import { keepLeft, leftAt, placeKey } from "./places.ts"
import { bindSpaceStore, resetSpaceStore } from "./space-store.ts"

test("the same page with or without a record open over it has one place; another Space or filter has its own", () => {
  const key = placeKey("/memory?space=s1&status=candidate")
  assert.equal(placeKey("/memory?status=candidate&space=s1&open=memory:m1&tab=used&do=correct"), key)
  assert.notEqual(placeKey("/memory?space=s2&status=candidate"), key)
  assert.notEqual(placeKey("/memory?space=s1"), key)
  assert.notEqual(placeKey("/files?space=s1&status=candidate"), key)
})

test("what was open in a Space comes back under the same filters, and never for another account", () => {
  bindSpaceStore("t:one")
  keepLeft("/files", "s1", "type=pdf", [["path", "/specs"]])
  assert.deepEqual(leftAt("/files", "s1", "type=pdf"), [["path", "/specs"]])
  assert.deepEqual(leftAt("/files", "s1", ""), [])
  assert.deepEqual(leftAt("/files", "s2", "type=pdf"), [])
  bindSpaceStore("t:two")
  assert.deepEqual(leftAt("/files", "s1", "type=pdf"), [])
  resetSpaceStore()
})
