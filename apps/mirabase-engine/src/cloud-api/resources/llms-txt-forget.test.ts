import { expect, test } from "vitest"

import { developerLlmsTxt, LLMS_TXT_CHANGED_1125, LLMS_TXT_GUIDE } from "./developer-discovery-routes.js"

// An agent acts on `/llms.txt`. Forgetting an account memory erases it (`eraseMemory`: `restorable: false`), so every
// passage that says a forgotten memory comes back has to name that exception.

test("each passage that says a forgotten memory can be restored names the account memory, which cannot", () => {
  const guide = developerLlmsTxt(
    { memoryDreaming: false, memoryEvidence: false, accountApproval: undefined, mcp: { toolsets: true } },
    { baseUrl: undefined },
  ).replace(/\s+/gu, " ")
  expect(guide).toContain(
    "`DELETE /v2/memories/{id}` forgets it (`POST /v2/memories/{id}/restore` brings it back, except an account memory, which is erased at once)",
  )
  expect(guide).toContain(
    "`mira.memory.forget` forgets it, and it can be restored, except an account memory, which is erased at once.",
  )
  expect(guide).toContain("An account memory is always erased (`restorable: false`).")
})

test("the recorded wording of the forget passages is the wording of the guide", () => {
  for (const passage of ["forget", "forgetCall", "forgetTool", "restoreRoute"] as const) {
    expect(LLMS_TXT_GUIDE).toContain(LLMS_TXT_CHANGED_1125[passage].now)
  }
})
