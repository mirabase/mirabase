import type { ApiKeyFixture } from "./api-key-test-support.js"

type Admin = ApiKeyFixture["admin"]

async function cloneRows(admin: Admin, table: string, where: string, overrides: string, params: readonly unknown[]): Promise<void> {
  const columns = (await admin.query<{ readonly name: string }>(
    "SELECT quote_ident(column_name) AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND is_generated = 'NEVER' AND is_identity = 'NO'",
    [table],
  )).rows.map((row) => row.name).join(", ")
  await admin.query(
    `INSERT INTO ${table} (${columns})
     SELECT ${columns.split(", ").map((column) => `(made.row).${column}`).join(", ")}
       FROM (SELECT jsonb_populate_record(source, ${overrides}) AS row
               FROM ${table} AS source CROSS JOIN generate_series(1, $1::int) AS n
              WHERE ${where}) AS made`,
    [...params],
  )
}

/**
 * Puts `count` more forget requests in effect: copies of the request `factId`, each said in a conversation of its own
 * (a copy of the same one) and for a keyword of its own ("abandon1", "abandon2", ...: they sort before the keywords
 * the tests forget).
 */
export async function addForgetRequests(admin: Admin, factId: string, count: number): Promise<void> {
  const entry = "split_part($2, ':', 2) || 'x' || n"
  const id = `replace($2, split_part($2, ':', 2), ${entry})`
  await cloneRows(admin, "entries", "source.id = split_part($2, ':', 2)", `jsonb_build_object('id', ${entry})`, [count, factId])
  await cloneRows(admin, "facts", "source.id = $2", `jsonb_build_object('id', ${id})`, [count, factId])
  await cloneRows(admin, "claims", "source.source_fact_id = $2 AND source.recorded_to IS NULL",
    `jsonb_build_object('id', source.id || '-' || n, 'source_fact_id', ${id},
       'predicate', source.predicate || jsonb_build_object('object', 'abandon' || n))`, [count, factId])
  await cloneRows(admin, "memory_provenance", "source.memory_kind = 'fact' AND source.memory_id = $2",
    `jsonb_build_object('memory_id', ${id}, 'entry_id', ${entry})`, [count, factId])
  // As autovacuum does after so many rows; without it the planner expects a handful.
  await admin.exec("ANALYZE entries; ANALYZE facts; ANALYZE claims; ANALYZE memory_provenance")
}
