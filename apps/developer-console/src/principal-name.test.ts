import assert from "node:assert/strict"
import { test } from "node:test"

import { principalName } from "./principal-name.ts"

test("a principal is named by its own name; without one by its newest key; without either not at all", () => {
  const key = (name: string, created_at: string) => ({ id: name, prefix: "p", name, capabilities: [], principal_id: "prn_1", created_by: "prn_1", created_at })
  const keys = [key("old", "2026-12-01T00:00:00Z"), key("new", "2026-12-20T00:00:00Z")] as unknown as Parameters<typeof principalName>[1]
  assert.equal(principalName("prn_1", keys, "Dana Keller"), "Dana Keller")
  assert.equal(principalName("prn_1", keys, null), "new")
  assert.equal(principalName("prn_2", keys), undefined)
})
