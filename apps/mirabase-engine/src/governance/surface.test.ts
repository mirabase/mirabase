import { describe, expect, it } from "vitest"

import * as governance from "./index.js"

/**
 * The hosted layer's contract with the open core: the runtime exports of
 * `governance/index.ts` and their arity. Removing or renaming one, or changing how many parameters it takes, breaks the
 * hosted build (and, after the open-core cutover, the downstream repository): change this list on purpose, in the same
 * commit as.
 */
describe("governance surface", () => {
  it("exports exactly the pinned commands", () => {
    const surface = Object.entries(governance)
      .map(([name, value]) => typeof value === "function" ? `${name}/${String(value.length)}` : `${name}:${typeof value}`)
      .sort()
    expect(surface).toEqual([
      "API_KEY_VIEW_COLUMNS:string",
      "PRINCIPAL_VIEW_COLUMNS:string",
      "TENANT_ADMIN_ROLE:string",
      "assertPrincipalAuthority/4",
      "auditGovernance/6",
      "beginGovernance/3",
      "continueGovernance/3",
      "ensureDefaultSpace/2",
      "heldLocks:object",
      "insertKey/2",
      "insertPrincipal/2",
      "keyRotationRebindsWork/1",
      "lockKeys/2",
      "lockPrincipals/2",
      "lockedSubset/2",
      "markOwnedSpaces/4",
      "narrowKey/4",
      "offboardPrincipal/3",
      "pruneSelfGrantedMemberships/4",
      "pruneUncoveredAgentMemberships/3",
      "rebindWorkToKey/3",
      "reissueKey/3",
      "releaseLockedToTenantRoot/2",
      "releaseToTenantRoot/3",
      "removeAllMembershipsOf/3",
      "removeMembership/4",
      "removeMembershipsIn/3",
      "revokeDelegationsOf/2",
      "revokeKey/4",
      "revokeKeyRow/3",
      "revokeKeysOfPrincipals/2",
      "revokeKeysQuietly/3",
      "setKeyScope/4",
      "setPrincipalCapabilities/4",
      "stopWorkOfCredentials/2",
      "stripPrincipal/3",
      "swapPrincipalRole/4",
      "transferSpaceOwnership/4",
    ])
  })

  it("parses the rotation switch", () => {
    expect(governance.keyRotationRebindsWork({})).toBe(false)
    expect(governance.keyRotationRebindsWork({ MIRABASE_ROTATION_REBINDS_WORK: "off" })).toBe(false)
    expect(governance.keyRotationRebindsWork({ MIRABASE_ROTATION_REBINDS_WORK: "on" })).toBe(true)
  })
})
