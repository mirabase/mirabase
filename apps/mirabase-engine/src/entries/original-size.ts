/**
 * The size and media type of an original, read in one place.
 *
 * Columns `captures.size_bytes` and `captures.media_type` (core migration `capture-size-columns`) hold them since that
 * migration; every capture writer fills them in the same statement as `meta`, derived from `meta` by the rule below
 * (`captureColumnsOfMetaSql`), so the two never disagree. Captures written before, or by an older engine during a
 * rolling upgrade, have NULL there and still carry `meta.size` / `meta.mime`, so every reader takes the column and falls
 * back to `meta` (`captureSizeSql`, `captureMediaTypeSql`). The online backfill (`ops/column-backfill-cli.ts captures`)
 * fills old rows; the fallback is removed only after it reports none left and no older engine runs (phase 3 of the
 * design).
 *
 * Before, nine readers parsed `meta ->> 'size'` each with its own rule: two cast it directly (`paths/tree.ts`,
 * `developer-entry.ts`), so one value that was not an integer failed the whole statement; three accepted any run of
 * digits, which overflows `bigint` from 19 digits; two accepted 1 to 18 digits. The one rule now: an integer of 1 to 18
 * digits, otherwise unknown (NULL). `original-size.test.ts` scans the sources so no other file reads `meta ->> 'size'`
 * or `meta ->> 'mime'` again.
 *
 * Callers decide what "unknown" becomes: a public `size` stays null, a sum counts it as 0 (`COALESCE(…, 0)`), as each
 * did before.
 */

/** The 1 to 18 digit rule: every such number fits in `bigint`, and no real original reaches 10^18 bytes. */
const SIZE_PATTERN = "'^[0-9]{1,18}$'"

function metaSizeSql(meta: string): string {
  return `CASE WHEN ${meta} ->> 'size' ~ ${SIZE_PATTERN} THEN (${meta} ->> 'size')::bigint END`
}

function metaMediaTypeSql(meta: string): string {
  return `${meta} ->> 'mime'`
}

/**
 * The size in bytes of the original of a capture, `bigint` or NULL when unknown. `alias` is the capture row (`cap`).
 */
export function captureSizeSql(alias: string): string {
  return `COALESCE(${alias}.size_bytes, ${metaSizeSql(`${alias}.meta`)})`
}

/** The media type of the original of a capture (text), NULL when absent. */
export function captureMediaTypeSql(alias: string): string {
  return `COALESCE(${alias}.media_type, ${metaMediaTypeSql(`${alias}.meta`)})`
}

/**
 * The two column values for a capture written with `meta` (a `jsonb` expression, such as `$6::jsonb`), by the rule the
 * readers apply to `meta`: append to an `INSERT INTO captures (…, size_bytes, media_type)` list.
 */
export function captureColumnsOfMetaSql(meta: string): string {
  return `${metaSizeSql(`(${meta})`)}, ${metaMediaTypeSql(`(${meta})`)}`
}

/**
 * The two column values for a capture whose size is known from its bytes (`size`, a `bigint` expression such as `$8`),
 * not from `meta`: the size column then wins over whatever `meta.size` says (readers take the column first). The media
 * type still comes from `meta`. Used by the lifecycle import, whose manifest `meta` is caller-supplied.
 */
export function captureColumnsOfKnownSizeSql(size: string, meta: string): string {
  return `${size}, ${metaMediaTypeSql(`(${meta})`)}`
}

/**
 * The backfill of the two columns from `meta` for captures written before them: the `SET` list of an
 * `UPDATE captures AS <alias>`, and the condition of a row it changes. Rows whose `meta` has neither key stay NULL.
 */
export function captureColumnsBackfillSql(alias: string): { readonly set: string; readonly pending: string } {
  return {
    set: `size_bytes = ${metaSizeSql(`${alias}.meta`)}, media_type = ${metaMediaTypeSql(`${alias}.meta`)}`,
    pending: `(${alias}.size_bytes IS NULL AND ${alias}.media_type IS NULL AND (${metaSizeSql(`${alias}.meta`)} IS NOT NULL OR ${metaMediaTypeSql(`${alias}.meta`)} IS NOT NULL))`,
  }
}

/**
 * The bytes a capture counts in storage usage (`storage_bytes`): a URL counts the reservation recorded at write time
 * (`meta.reserved_bytes`, `URL_STORAGE_RESERVATION_BYTES`), a URL without it was never charged and counts 0; every
 * other capture counts its size, 0 when unknown. Purge refunds it (`storedBytesOf`) and the storage reconciliation
 * expects it (`lifecycle/storage-usage.ts`), so both use this one expression.
 */
export function storedBytesSql(alias: string): string {
  return `CASE WHEN ${alias}.kind = 'url'
                 THEN COALESCE(CASE WHEN ${alias}.meta ->> 'reserved_bytes' ~ ${SIZE_PATTERN}
                                    THEN (${alias}.meta ->> 'reserved_bytes')::bigint END, 0)
               ELSE COALESCE(${captureSizeSql(alias)}, 0) END`
}
