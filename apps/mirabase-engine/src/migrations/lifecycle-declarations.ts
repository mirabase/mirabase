/**
 * Types of the lifecycle registry (`lifecycle/registry/`): what happens to each table, and to each derivative kept
 * outside a table, when an entry, a fact, a Space or a tenant goes through a lifecycle event.
 *
 * The types live here, in the platform layer, because a build's `SchemaBuild` (`edition.ts`) carries the declarations
 * of its own tables (`tableRegistry`); the registry itself, its checks and what is derived from it are in
 * `lifecycle/registry/`. Read `lifecycle/registry/README.md` before adding a table.
 */

/**
 * The ten events. Each table declares an action for every one of them (`TableEvents`), so a new event is a compile
 * error in every declaration until someone decides.
 *
 * - `versionSwitch`: the current version of an entry changed, by a publish or by an edit that emptied it.
 * - `versionPrune`: search data of versions that are neither current nor latest is removed after a switch.
 * - `trash`: a soft delete: the request (tombstone) and the cleanup job after it.
 * - `restore`: a soft delete is undone.
 * - `purge`: an entry is erased for good.
 * - `forget`: facts are erased: forgetting through the API, forgetting an account memory, and the facts a purge erases.
 * - `spaceMove`: an entry, or the whole content of a Space, moves to another Space.
 * - `spaceDelete`: a Space is deleted.
 * - `tenantDelete`: a tenant is deleted.
 * - `retention`: rows removed by age, by a periodic sweep.
 */
export const LIFECYCLE_EVENTS = [
  "versionSwitch",
  "versionPrune",
  "trash",
  "restore",
  "purge",
  "forget",
  "spaceMove",
  "spaceDelete",
  "tenantDelete",
  "retention",
] as const

export type LifecycleEvent = (typeof LIFECYCLE_EVENTS)[number]

/** At least one named step (`lifecycle/registry/steps.ts`, or a build's `tableRegistry.steps`). */
export type StepList<S extends string = string> = readonly [S, ...S[]]

/**
 * What an event does to the rows of a table that belong to its subject (the entry, the facts, the Space, the tenant).
 *
 * - `keep`: the rows stay; `why` says why that is right (a tombstone, an append-only ledger, a row the event does not
 *   own).
 * - `cascade` / `setNull`: a foreign key of this table does it when the parent row is deleted; `via` is the constraint
 *   name, checked against `pg_constraint` (`ON DELETE CASCADE` / `ON DELETE SET NULL`).
 * - `delete`: the named steps delete the rows.
 * - `scrub`: the rows stay and the named steps clear `columns` (user text, content fingerprints, references).
 * - `suspend`: the rows are marked unusable and can come back (a soft delete).
 * - `rebuild`: the rows are derived again, now or by a job the steps enqueue.
 * - `reassign`: the rows move to the other Space.
 * - `viaEvent`: the named steps run `event` for each subject underneath (a Space deletion purges each entry; a purge
 *   forgets the entry's facts), so the rows get what that event declares.
 * - `notApplicable`: the event cannot reach this table; `why` says why.
 */
export type LifecycleAction<S extends string = string> =
  | { readonly kind: "keep"; readonly why: string }
  | { readonly kind: "cascade"; readonly via: string }
  | { readonly kind: "setNull"; readonly via: string }
  | { readonly kind: "delete"; readonly steps: StepList<S> }
  | { readonly kind: "scrub"; readonly columns: readonly [string, ...string[]]; readonly steps: StepList<S> }
  | { readonly kind: "suspend"; readonly steps: StepList<S> }
  | { readonly kind: "rebuild"; readonly steps: StepList<S> }
  | { readonly kind: "reassign"; readonly steps: StepList<S> }
  | { readonly kind: "viaEvent"; readonly event: LifecycleEvent; readonly steps: StepList<S> }
  | { readonly kind: "notApplicable"; readonly why: string }

export type TableEvents<S extends string = string> = { readonly [E in LifecycleEvent]: LifecycleAction<S> }

/**
 * Whether a tenant still has something in it (`workspaceOccupiedSql`), the question asked before a personal workspace
 * is closed. `content`: a row (narrowed by `where` to the live ones) means the workspace is not empty. `derived`: rows
 * that live and die with a `content` table (`of`). `baseline`: rows every workspace has, or ledgers, counters, caches
 * and queues. `unscoped`: a table without a tenant column; it cannot answer the question.
 */
export type WorkspaceTableRule =
  | { readonly kind: "content"; readonly where?: string }
  | { readonly kind: "derived"; readonly of: string }
  | { readonly kind: "baseline"; readonly why: string }
  | { readonly kind: "unscoped"; readonly why: string }

/**
 * What a row may hold that a purge, a forget or a tenant deletion has to remove or keep on purpose.
 *
 * - `identity`: ids, names of principals, paths, titles.
 * - `userText`: text the user wrote or uploaded, or quotes of it.
 * - `modelText`: text a model wrote from the user's content (summaries, statements, topic names, replies).
 * - `contentFingerprint`: a hash of content, which proves that a given text was stored.
 * - `originBytesRef`: names original bytes that other rows may name too (`entries/origin-references.ts`
 *   `REFERENCING_TABLES`); the bytes may go only when no row names them.
 * - `objectRef`: names an external object this row owns (object store key, L0 path, export archive).
 */
export type HoldsKind = "identity" | "userText" | "modelText" | "contentFingerprint" | "originBytesRef" | "objectRef"

export type TableClass = "content" | "derived" | "ledger" | "queue" | "setting" | "baseline" | "global"

export type TableOwner =
  /** A `tenant` column. */
  | { readonly kind: "tenant" }
  /** No tenant column; the row belongs to the parent row (`migrations/0031-tenant-rls.ts` `DERIVED_TENANT_TABLES`). */
  | { readonly kind: "parent"; readonly parent: string; readonly childKey: string; readonly parentKey: string }
  /** No tenant: one per installation, or a row from before anyone signed in. */
  | { readonly kind: "global"; readonly why: string }

export type TableDecl<S extends string = string> = {
  readonly class: TableClass
  readonly owner: TableOwner
  readonly holds: readonly HoldsKind[]
  readonly workspace: WorkspaceTableRule
  readonly events: TableEvents<S>
  /**
   * Tenant deletion: tables this one must be deleted after, beyond what foreign keys already order (a restrictive
   * policy, a trigger that reads them).
   */
  readonly tenantDeleteAfter?: readonly string[]
  /**
   * Tenant deletion: removed in short batches before the one atomic purge transaction, because the table grows with
   * requests, not with content (`tenancy/tenant-deletion.ts` `purgeTenantLedgerBatch`).
   */
  readonly tenantDeleteAhead?: true
}

/** Where a derivative kept outside a table lives. */
export type DerivativeLocator =
  /** Keys of the `meta` table: `prefix` + entry id, a classified marker `classified:v<N>:<entry>`, or a tenant marker. */
  | { readonly kind: "metaKey"; readonly prefix: string; readonly match: "prefix+entry" | "classifiedSuffix" | "tenantMarker" }
  /** A path inside a JSON column, for instance `facts.sources[*].rawEventId`. */
  | { readonly kind: "json"; readonly table: string; readonly path: string }
  /** Outside the database. */
  | { readonly kind: "external"; readonly store: "searchIndex" | "objectStore" | "l0" }
  /** A cache in the process or in another service. */
  | { readonly kind: "processCache"; readonly name: string }

export type DerivativeDecl<S extends string = string> = {
  readonly locator: DerivativeLocator
  readonly derivedFrom: readonly ("entry" | "fact" | "tenant")[]
  readonly holds: readonly HoldsKind[]
  readonly events: TableEvents<S>
  /** Source files that write it (for `meta` keys: the modules whose statements or cache calls build the key). */
  readonly writers: readonly string[]
  /**
   * How a statement that deletes it names it: the key prefix itself or the constant that holds it. A step that
   * declares `delete` must use one of them in one of its modules (`registry.test.ts`).
   */
  readonly markers: readonly [string, ...string[]]
}

/**
 * A named step: a hand-written function that carries out what the declarations say. The tables and events a step
 * claims are the actions that name it (`registry.ts` `stepClaims`). `modules` are the source files of its statements,
 * relative to the engine's `src/`; the source scan (`registry.test.ts`) requires every table a step deletes, scrubs or
 * rebuilds to be written by a statement in one of them, and every table a scanned module writes to be claimed.
 */
export type StepDecl = {
  readonly modules: readonly [string, ...string[]]
  /** What the step does, in one or two sentences; also what it deliberately leaves out. */
  readonly does: string
  /**
   * Retention steps only: the exported function the worker calls. `registry.test.ts` checks that some composition file
   * (outside the module and the tests) still calls it, so a sweep that is declared but never scheduled fails.
   */
  readonly sweep?: string
}

/** What a downstream build adds to the registry: its own tables and the steps that handle them. */
export type BuildTableRegistry = {
  readonly tables: Readonly<Record<string, TableDecl>>
  readonly steps: Readonly<Record<string, StepDecl>>
}
