/**
 * Governance: the commands that change who may act (principals, keys, memberships, Space ownership, delegations) and
 * the policy that decides who may run them. This is the only entry point the hosted layer may use to change core
 * tables (`scripts/architecture/check-oss-surface.mjs` rule 11); its exported names are pinned by `surface.test.ts`.
 * Removing or renaming an export is a contract change for the hosted build (and, after the open-core cutover, for the
 * downstream repository).
 *
 * Commands run in the caller's transaction and check no permission. Most write their own audit rows; the few that
 * leave it to the caller (`insertKey`, `insertPrincipal`, `swapPrincipalRole`, `setPrincipalCapabilities`,
 * `setKeyScope`, `narrowKey`, `revokeKeysQuietly`, `revokeKeyRow`, `ensureDefaultSpace`, `markOwnedSpaces`) are listed in
 * `README.md`. Lock order: tenant lifecycle row → (caller's own locks) → principal rows → key rows → Space rows → the
 * rest.
 */
export {
  auditGovernance,
  beginGovernance,
  continueGovernance,
  heldLocks,
  lockedSubset,
  lockKeys,
  lockPrincipals,
  type AuditedResource,
  type DirectoryRow,
  type GovernanceAudit,
  type GovernanceTx,
  type LockedKeys,
  type LockedPrincipals,
  type LockedSpaces,
} from "./commands/tx.js"
export {
  API_KEY_VIEW_COLUMNS,
  insertKey,
  keyRotationRebindsWork,
  narrowKey,
  rebindWorkToKey,
  reissueKey,
  revokeKey,
  revokeKeyRow,
  revokeKeysOfPrincipals,
  revokeKeysQuietly,
  setKeyScope,
  type ApiKeyRow,
  type NewKey,
  type ReissuedKey,
} from "./commands/keys.js"
export {
  insertPrincipal,
  PRINCIPAL_VIEW_COLUMNS,
  releaseLockedToTenantRoot,
  releaseToTenantRoot,
  setPrincipalCapabilities,
  stripPrincipal,
  swapPrincipalRole,
  type InsertedPrincipal,
} from "./commands/principals.js"
export { ensureDefaultSpace, markOwnedSpaces, transferSpaceOwnership, type SpaceTransfer, type TransferableSpace } from "./commands/spaces.js"
export {
  pruneSelfGrantedMemberships,
  pruneUncoveredAgentMemberships,
  removeAllMembershipsOf,
  removeMembership,
  removeMembershipsIn,
} from "./commands/memberships.js"
export { revokeDelegationsOf } from "./commands/delegations.js"
export { stopWorkOfCredentials } from "./commands/credential-work.js"
export { offboardPrincipal, type Offboarded } from "./commands/offboard.js"
export {
  assertPrincipalAuthority,
  TENANT_ADMIN_ROLE,
  type DirectoryFacts,
  type PrincipalAction,
} from "./policy.js"
