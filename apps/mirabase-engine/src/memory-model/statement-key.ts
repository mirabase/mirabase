/** NFKC writes a raised digit as a plain one, which makes 10⁶ the number 106: the key marks it first. */
const RAISED = "⁰¹²³⁴⁵⁶⁷⁸⁹"

/**
 * SQL key of "the same statement": forgetting finds siblings in the same cell with it, and dreaming groups with the
 * same key, so there is no second normalisation.
 *
 * Coarser than the fingerprint: it only finds siblings and groups. A statement it misses is stopped by the fingerprint
 * (`fact-suppressions.ts`) at the next distillation. `value` is an SQL expression that call sites only pass as a
 * constant or a placeholder; it never takes request input.
 */
export function statementKeySql(value: string): string {
  return `lower(btrim(regexp_replace(normalize(regexp_replace(${value}, '([${RAISED}]+)', '^\\1', 'g'), NFKC), '\\s+', ' ', 'g')))`
}

/** The same key for text already read. */
export function statementKey(value: string): string {
  return value.replace(new RegExp(`[${RAISED}]+`, "gu"), "^$&").normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase()
}
