import type { CoreStep } from "./steps.js"
import type { DerivativeDecl, LifecycleAction, LifecycleEvent, TableEvents } from "./types.js"

/**
 * Derivatives kept outside a table of their own: keys of the `meta` table and stores outside the database. `meta` has
 * no tenant column, so each key family is located by its prefix and an entry id or a tenant marker; until this file the
 * three places that delete them (`ingest/stage-deletion.ts`, `lifecycle/purge-relational.ts`,
 * `tenancy/tenant-deletion.ts`) each kept their own list, and the lists did not agree. The declarations below record
 * what each place does today, including where they differ (marked "open gap"; `README.md` lists them). Changing what a
 * place deletes is a behaviour change and goes in its own commit with a test.
 *
 * `registry.test.ts` requires every module that writes `meta` (an `INSERT INTO meta` or a cache write) to be listed as a
 * writer here or in `META_WRITERS_WITHOUT_TENANT_DATA`, and every `delete` to be carried out by a step whose module
 * names the key by one of its `markers`.
 */

type Action = LifecycleAction<CoreStep>

const keep = (why: string): Action => ({ kind: "keep", why })
const na = (why: string): Action => ({ kind: "notApplicable", why })
const del = (first: CoreStep, ...rest: CoreStep[]): Action => ({ kind: "delete", steps: [first, ...rest] })
const rebuild = (first: CoreStep, ...rest: CoreStep[]): Action => ({ kind: "rebuild", steps: [first, ...rest] })
const via = (event: LifecycleEvent, first: CoreStep, ...rest: CoreStep[]): Action =>
  ({ kind: "viaEvent", event, steps: [first, ...rest] })

const NO_FACT = na("not derived from facts")
const NO_AGE = keep("no age-based removal")
const VIA_SPACE_PURGE = via("purge", "space.deleteV2", "space.sweepDeleted")

/** A marker of the latest published version an entry was processed at, keyed `<prefix><entry id>`. */
const entryMarker = (overrides: Partial<TableEvents<CoreStep>>): TableEvents<CoreStep> => ({
  versionSwitch: keep("the stage rewrites the marker for the version it processed"),
  versionPrune: na("one marker per entry"),
  trash: del("entry.cleanup"),
  restore: rebuild("entry.restore"),
  purge: del("entry.purgeRelational"),
  forget: NO_FACT,
  spaceMove: keep("the marker names the entry, which keeps its id"),
  spaceDelete: VIA_SPACE_PURGE,
  tenantDelete: del("tenant.joinedDeletes"),
  retention: NO_AGE,
  ...overrides,
})

export const CORE_DERIVATIVES = {
  "meta:understood": {
    locator: { kind: "metaKey", prefix: "understood:", match: "prefix+entry" },
    derivedFrom: ["entry"],
    holds: ["identity"],
    writers: ["organization/understanding.ts", "organization/version-marker.ts"],
    markers: ["UNDERSTANDING_KEY_PREFIX", "understood:"],
    events: entryMarker({
      trash: keep("open gap: the cleanup job keeps the understanding marker (it holds a version id only); purge removes it"),
    }),
  },
  "meta:classified": {
    locator: { kind: "metaKey", prefix: "classified:v", match: "classifiedSuffix" },
    derivedFrom: ["entry"],
    holds: ["identity"],
    writers: ["organization/classification.ts", "organization/version-marker.ts", "ingest/stage-classify.ts"],
    markers: ["classified:v", "CLASSIFICATION_KEY_PREFIX"],
    events: entryMarker({ spaceMove: rebuild("entry.spaceMove") }),
  },
  "meta:summaryFingerprint": {
    locator: { kind: "metaKey", prefix: "summarize:fp:", match: "prefix+entry" },
    derivedFrom: ["entry"],
    holds: ["contentFingerprint"],
    writers: ["ingest/stage-summarize.ts"],
    markers: ["SUMMARY_META_PREFIX", "summarize:fp:"],
    events: entryMarker({}),
  },
  "meta:distillWindowReplies": {
    locator: { kind: "metaKey", prefix: "distill:windows:", match: "prefix+entry" },
    derivedFrom: ["entry"],
    holds: ["modelText"],
    writers: ["consolidation/entry-distill-windows.ts"],
    markers: ["DISTILL_WINDOW_REPLIES_PREFIX", "distill:windows:"],
    events: entryMarker({
      versionSwitch: keep("replies are keyed by the prompt fingerprint of each window; a new version writes new keys"),
      trash: keep("open gap: the cleanup job keeps cached window replies (model output from the entry); purge removes them"),
      restore: keep("a restore reuses them"),
    }),
  },
  "meta:consolidationCache": {
    locator: { kind: "metaKey", prefix: "consolidate", match: "tenantMarker" },
    derivedFrom: ["tenant"],
    holds: ["modelText", "contentFingerprint"],
    writers: ["consolidation/consolidate.ts", "consolidation/consolidation-extraction.ts"],
    markers: ["consolidate:", "consolidationCacheTenantMarker"],
    events: {
      versionSwitch: na("keyed by day, not by entry"),
      versionPrune: na("keyed by day"),
      trash: na("keyed by day"),
      restore: na("keyed by day"),
      purge: keep("open gap: keyed by day and partition, not by entry; a purge leaves the day's cached leaf replies, which may hold model output from the purged entry"),
      forget: keep("open gap: as for purge"),
      spaceMove: na("keyed by day"),
      spaceDelete: keep("open gap: as for purge"),
      tenantDelete: del("tenant.joinedDeletes"),
      retention: NO_AGE,
    },
  },
  "meta:briefing": {
    locator: { kind: "metaKey", prefix: "briefing:", match: "tenantMarker" },
    derivedFrom: ["tenant"],
    holds: ["modelText"],
    writers: ["recall/briefing.ts"],
    markers: ["briefing:"],
    events: {
      versionSwitch: na("keyed by day"), versionPrune: na("keyed by day"), trash: na("keyed by day"), restore: na("keyed by day"),
      purge: keep("one insight per day; it may quote the purged entry until the next day"),
      forget: keep("as for purge"), spaceMove: na("keyed by day"), spaceDelete: keep("as for purge"),
      tenantDelete: del("tenant.joinedDeletes"), retention: NO_AGE,
    },
  },
  "meta:semanticBackfillCursor": {
    locator: { kind: "metaKey", prefix: "semantic-kernel-backfill:", match: "tenantMarker" },
    derivedFrom: ["tenant"],
    holds: ["identity"],
    writers: ["consolidation/semantic-kernel.ts"],
    markers: ["BACKFILL_CURSOR_KEY_PREFIX", "semantic-kernel-backfill:"],
    events: {
      versionSwitch: na("a cursor"), versionPrune: na("a cursor"), trash: na("a cursor"), restore: na("a cursor"),
      purge: na("a cursor"), forget: na("a cursor"), spaceMove: na("a cursor"), spaceDelete: na("a cursor"),
      tenantDelete: keep("open gap: the key carries the tenant id in clear and tenant deletion does not remove it; it holds no content"),
      retention: NO_AGE,
    },
  },
  "meta:projectionReconcileFailure": {
    locator: { kind: "metaKey", prefix: "search-projection:reconcile-failed:", match: "tenantMarker" },
    derivedFrom: ["tenant"],
    holds: ["identity"],
    writers: ["search-projection/reconcile-schedule.ts"],
    markers: ["projectionReconcileFailureKey"],
    events: {
      versionSwitch: na("a time of the last failure"), versionPrune: na("a time of the last failure"), trash: na("a time of the last failure"), restore: na("a time of the last failure"),
      purge: na("a time of the last failure"), forget: na("a time of the last failure"), spaceMove: na("a time of the last failure"), spaceDelete: na("a time of the last failure"),
      tenantDelete: del("tenant.joinedDeletes"),
      retention: NO_AGE,
    },
  },
  "external:searchIndex": {
    locator: { kind: "external", store: "searchIndex" },
    derivedFrom: ["entry"],
    holds: ["userText", "contentFingerprint"],
    writers: ["search-projection/worker.ts"],
    markers: ["clearTenantProjections", "projection"],
    events: {
      versionSwitch: rebuild("version.publish"),
      versionPrune: rebuild("version.publish"),
      trash: rebuild("entry.trash"),
      restore: rebuild("entry.restore"),
      purge: rebuild("entry.purgeRelational"),
      forget: NO_FACT,
      spaceMove: rebuild("entry.spaceMove"),
      spaceDelete: VIA_SPACE_PURGE,
      tenantDelete: del("tenant.externalCleanup"),
      retention: NO_AGE,
    },
  },
  "external:originals": {
    locator: { kind: "external", store: "objectStore" },
    derivedFrom: ["entry"],
    holds: ["userText", "originBytesRef"],
    writers: ["entries/content-storage.ts", "object-store/index.ts"],
    markers: ["deleteObject", "'object'"],
    events: {
      versionSwitch: keep("every version keeps its original"),
      versionPrune: keep("originals are kept until purge"),
      trash: keep("kept until purge: a restore parses them again"),
      restore: keep("kept"),
      purge: del("entry.releaseObjects"),
      forget: NO_FACT,
      spaceMove: keep("addressed by content, not by Space"),
      spaceDelete: VIA_SPACE_PURGE,
      tenantDelete: del("tenant.externalCleanup"),
      retention: NO_AGE,
    },
  },
} as const satisfies Readonly<Record<string, DerivativeDecl<CoreStep>>>

/**
 * Modules that write `meta` keys holding nothing of a tenant: process leases, index cursors, hashed idempotency keys.
 */
export const META_WRITERS_WITHOUT_TENANT_DATA: Readonly<Record<string, string>> = {
  "search-projection/reconcile-schedule.ts": "the reconcile lease of the deployment",
  "db/db-lexical-guard.ts": "the lexical index switch of the deployment",
  "ops/lexical-index.ts": "the lexical index cursor of the deployment",
  "ingest/supersession-recheck.ts": "when the last check of supersession marks began, one per deployment",
  "tenancy/provisioning.ts": "a hash of an account-ensure idempotency key; it holds no tenant id",
  "processing/meta-cache.ts": "the generic cache functions; their callers are the writers declared above",
}
