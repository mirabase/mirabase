import type { Queryable } from "@mirabase/database"

import { entryReadScopeSql } from "../access/space-access.js"
import { labelLaneSql, labelScopeDimensions } from "../entries/label-lanes.js"
import { WRITER_RECORDED_SINCE_KEY } from "../migrations/schema-names.js"

/**
 * What a user directive ("forget X", "do not bring up X") may act on: the entries whose memories it retires
 * (`consolidation/directive-retirement.ts`) and whose sentences it masks (`recall/directive-masking.ts`). Both paths
 * ask here, so what is retired and what is masked agree.
 *
 * A directive is said in a conversation batch, and it reaches only what the writer of that batch could read, by the
 * rules of a read:
 * - the batch's Space (already required by both paths);
 * - the batch's memory scope: a project directive covers project memories, an agent's private directive that agent's
 *   private memories, never another agent's;
 * - the batch's label lane (`entries/label-lanes.ts`): the same labels on the scope dimensions, as for supersession, so
 *   one customer's directive in a shared Space does not reach another customer's memories;
 * - the read root of the writing principal in the Space and the metadata scope of the writing key
 *   (`entryReadScopeSql`), read when the directive is applied, so a narrowing made since also narrows the directive.
 *
 * The writer is what the batch recorded when it was written (`captures.provenance.conversationWriter`,
 * `cloud-api/entry-ingest.ts`): the principal and the key. A key that has since been deleted reaches nothing.
 *
 * A batch that recorded no writer or no message roles was written before these were kept. Its directives
 * keep the reach they had then, the whole Space, when the directive itself was on record before (`LEGACY_CUTOFF_KEY`:
 * its fact was created before the migration that shipped with writer recording ran): a forget request a user made
 * before the upgrade keeps hiding what it hid. A directive distilled from such a batch since
 * (a re-distillation, whose transcript cannot be read with certainty) reaches nothing: it is recorded but never applied
 * (security review 1129 #7).
 */

/**
 * The `meta` row holding the time `conversationWriter` began to be recorded: on a database that existed before then, a
 * directive fact created earlier was distilled by or before. The row is written when such a database's ledger is
 * adopted (`migrations/legacy-adoption.ts`, from the time the migration that shipped with writer recording ran). A
 * database installed from the baseline has no such row, and nothing in it is earlier.
 */
export const LEGACY_CUTOFF_KEY = WRITER_RECORDED_SINCE_KEY

/** Among these directive facts, those on record before writers were recorded (`LEGACY_CUTOFF_KEY`). */
async function recordedBeforeRc10(db: Queryable, tenant: string, factIds: readonly string[]): Promise<ReadonlySet<string>> {
  if (factIds.length === 0) return new Set()
  const rows = await db.query<{ readonly id: string }>(
    `SELECT f.id FROM facts f
      WHERE f.tenant = $1 AND f.id = ANY($2::text[])
        AND f.created_at < (SELECT m.value::timestamptz FROM meta m WHERE m.key = $3)`,
    [tenant, factIds, LEGACY_CUTOFF_KEY],
  )
  return new Set(rows.rows.map((row) => row.id))
}

type EntryRow = {
  readonly id: string
  readonly collection_id: string | null
  readonly scope: string
  readonly lane: readonly string[]
  readonly writer: { readonly principal_id?: unknown; readonly key_id?: unknown } | null
  readonly roles: unknown
  readonly owner: string | null
}

type KeyRow = { readonly id: string; readonly principal_id: string; readonly scoped: boolean }

/** A directive: its fact and the conversation batch it was distilled from. */
export type DirectiveRef = { readonly factId: string; readonly entryId: string }

const NO_ENTRIES: ReadonlySet<string> = new Set()

/** What the reach compares between the batch of a directive and an entry: Space, memory scope and label lane. */
const placeOf = (entry: EntryRow): string => JSON.stringify([entry.collection_id, entry.scope, entry.lane])

async function readKeys(db: Queryable, tenant: string, keyIds: readonly string[]): Promise<ReadonlyMap<string, KeyRow>> {
  if (keyIds.length === 0) return new Map()
  const rows = await db.query<KeyRow>(
    "SELECT id, principal_id, metadata_scope IS NOT NULL AS scoped FROM api_keys WHERE tenant = $1 AND id = ANY($2::text[])",
    [tenant, keyIds],
  )
  return new Map(rows.rows.map((row) => [row.id, row]))
}

/**
 * For each directive (by fact id), which of `entryIds` (entries of the directive's Space) it may act on. A Space can
 * have thousands of directives, so the statements read all of them together: their number does not grow with the
 * directives, only with the writers' scoped keys that share a place (Space, memory scope, label lane) with an entry.
 * Directives with the same reach share one set.
 */
export async function entriesInDirectiveReach(
  db: Queryable,
  tenant: string,
  directives: readonly DirectiveRef[],
  entryIds: readonly string[],
): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  const named = [...new Set(entryIds)]
  const reach = new Map<string, ReadonlySet<string>>(directives.map((directive) => [directive.factId, NO_ENTRIES]))
  if (named.length === 0 || directives.length === 0) return reach

  const dimensions = await labelScopeDimensions(db, tenant)
  // The batches of the directives and the named entries, in one read.
  const rows = new Map((await db.query<EntryRow>(
    `SELECT d.id, d.collection_id, COALESCE(d.memory_scope, 'project') AS scope,
            ${dimensions.length === 0 ? "'{}'::text[]" : labelLaneSql("d", "$3")} AS lane, space.owner_principal_id AS owner,
            cap.provenance -> 'conversationWriter' AS writer, cap.provenance -> 'conversationRoles' AS roles
       FROM entries d
       LEFT JOIN collections space ON space.tenant = d.tenant AND space.id = d.collection_id
       LEFT JOIN captures cap ON cap.version_id = COALESCE(d.current_version_id, d.latest_version_id)
      WHERE d.tenant = $1 AND d.id = ANY($2::text[])`,
    [tenant, [...new Set([...directives.map((directive) => directive.entryId), ...named])], ...(dimensions.length === 0 ? [] : [[...dimensions]])],
  )).rows.map((row) => [row.id, row]))

  const entries = new Set(named)
  const unrecorded: string[] = []
  const recorded: { readonly factId: string; readonly source: EntryRow; readonly keyId: string | undefined }[] = []
  for (const { factId, entryId } of directives) {
    const source = rows.get(entryId)
    if (source === undefined || source.collection_id === null) continue
    if (source.writer === null || !Array.isArray(source.roles)) unrecorded.push(factId)
    else recorded.push({ factId, source, keyId: typeof source.writer.key_id === "string" ? source.writer.key_id : undefined })
  }
  // Before, a directive reached its whole Space; both callers pass entries of that Space only.
  for (const factId of await recordedBeforeRc10(db, tenant, unrecorded)) reach.set(factId, entries)
  if (recorded.length === 0) return reach

  const byPlace = new Map<string, string[]>()
  for (const id of named) {
    const entry = rows.get(id)
    if (entry !== undefined) byPlace.set(placeOf(entry), [...(byPlace.get(placeOf(entry)) ?? []), id])
  }
  const near = recorded.filter((directive) => byPlace.has(placeOf(directive.source)))

  const keys = await readKeys(db, tenant, [...new Set(near.flatMap((directive) => directive.keyId ?? []))])
  // By the metadata scope of the writing key (none for most writers): one read of what those writers can read now.
  const byScopedKey = new Map<string | undefined, { readonly factId: string; readonly place: string; readonly principal: string }[]>()
  for (const { factId, source, keyId } of near) {
    const key = keyId === undefined ? undefined : keys.get(keyId)
    if (keyId !== undefined && key === undefined) continue
    const principal = typeof source.writer?.principal_id === "string" ? source.writer.principal_id : key?.principal_id ?? source.owner
    if (principal === null) continue
    const scopedKey = key?.scoped === true ? keyId : undefined
    const written = byScopedKey.get(scopedKey) ?? []
    written.push({ factId, place: placeOf(source), principal })
    byScopedKey.set(scopedKey, written)
  }
  for (const [scopedKey, written] of byScopedKey) {
    // An entry counts only for directives of its own memory scope (its place), so a private memory is compared with
    // private directives of the same agent alone: `ownAgentMemory` holds for every row that counts.
    const readScope = entryReadScopeSql("t", "writer.principal", { ownAgentMemory: true, ...(scopedKey === undefined ? {} : { labelScopeKeyId: scopedKey }) })
    const read = await db.query<{ readonly principal: string; readonly ids: readonly string[] }>(
      `SELECT writer.principal, array_agg(t.id) AS ids FROM unnest($3::text[]) AS writer(principal) CROSS JOIN entries t
        WHERE t.tenant = $1 AND t.id = ANY($2::text[]) AND ${readScope}
        GROUP BY writer.principal`,
      [tenant, named, [...new Set(written.map((directive) => directive.principal))]],
    )
    const readable = new Map(read.rows.map((row) => [row.principal, new Set(row.ids)]))
    const reached = new Map<string, ReadonlySet<string>>()
    for (const { factId, place, principal } of written) {
      const same = JSON.stringify([principal, place])
      const ids = reached.get(same) ?? new Set((byPlace.get(place) ?? []).filter((id) => readable.get(principal)?.has(id) === true))
      reached.set(same, ids)
      reach.set(factId, ids)
    }
  }
  return reach
}

/**
 * Among `entryIds`, the entries a principal (and the key it used, if any) can read now by the per-entry rules of a read
 * (`entryReadScopeSql`: read root in the Space, metadata scope of the key). Used to keep what a forget recorded
 * (`ForgottenBy` in `memory/provenance.ts`) from acting, at a later distillation, on entries its maker could not read.
 * A key that no longer exists reads nothing.
 */
export async function entriesReadableBy(
  db: Queryable,
  tenant: string,
  reader: { readonly principalId: string; readonly keyId?: string },
  entryIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (entryIds.length === 0) return new Set()
  const key = reader.keyId === undefined ? undefined : (await readKeys(db, tenant, [reader.keyId])).get(reader.keyId)
  if (reader.keyId !== undefined && key === undefined) return new Set()
  const readScope = entryReadScopeSql("t", "$3", {
    ownAgentMemory: false,
    ...(key?.scoped === true && reader.keyId !== undefined ? { labelScopeKeyId: reader.keyId } : {}),
  })
  const rows = await db.query<{ readonly id: string }>(
    `SELECT t.id FROM entries t WHERE t.tenant = $1 AND t.id = ANY($2::text[]) AND ${readScope}`,
    [tenant, [...new Set(entryIds)], reader.principalId],
  )
  return new Set(rows.rows.map((row) => row.id))
}
