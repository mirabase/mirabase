/**
 * Lists originals in the object store that no row of the database names any more (`ops/unreferenced-objects.ts`).
 * Operator command, not a user-facing surface. It never deletes or changes anything.
 *
 *   MIRABASE_MIGRATION_DATABASE_URL=postgres://… MIRABASE_OBJECT_STORE_…=… \
 *     node dist/ops/unreferenced-objects-cli.js [--older-than-days N]
 *
 * The object store settings are the engine's own; the key secret of a starter is read from its data volume. Objects
 * younger than `--older-than-days` (default 7, at least 1) are only counted. Output is JSON lines: one per object
 * (tenant, key, size, date), then the totals. Never content or names of files. It exits 1 when it could not check
 * anything, also when no listed object belongs to a tenant of the database.
 */
import { resolveMigrationPgConfig } from "../db/db-config.js"
import { connectPgClient, createClientDb } from "../db/db-pg.js"
import { objectStoreConfigProblem } from "../object-store/factory.js"
import { listStoredObjects } from "../object-store/listing.js"
import { safeErrorText } from "../observability/redaction.js"
import { assertDeploymentSettings, withStarterSecrets } from "./operator-env.js"
import { findUnreferencedObjects, nothingChecked } from "./unreferenced-objects.js"

const DAY_MS = 24 * 60 * 60 * 1000

function olderThanDays(argv: readonly string[]): number {
  const args = argv[0] === "--" ? argv.slice(1) : argv
  if (args.length === 0) return 7
  const [flag, value] = args
  if (args.length === 2 && flag === "--older-than-days" && value !== undefined && /^[1-9]\d{0,3}$/u.test(value)) return Number(value)
  throw new Error("unreferenced-objects accepts only --older-than-days N")
}

async function main(): Promise<void> {
  const before = new Date(Date.now() - olderThanDays(process.argv.slice(2)) * DAY_MS)
  assertDeploymentSettings(process.env)
  const env = await withStarterSecrets(process.env)
  // Printed as it is: it names variables, never their values, and `safeErrorText` would hide which one is missing.
  const problem = objectStoreConfigProblem(env)
  if (problem !== undefined) {
    console.error("mirabase unreferenced-objects failed:", problem)
    process.exitCode = 1
    return
  }
  const keySecret = env["MIRABASE_OBJECT_STORE_KEY_SECRET"]?.trim() ?? ""
  const client = await connectPgClient({ ...resolveMigrationPgConfig(env), applicationName: "mirabase-unreferenced-objects" })
  const db = createClientDb(client, () => client.end())
  try {
    const { objects, ...totals } = await findUnreferencedObjects(db, listStoredObjects(env), { keySecret, before })
    for (const object of objects) console.log(JSON.stringify(object))
    console.log(JSON.stringify({ totals }))
    // Printed as it is, for the same reason as above.
    const unchecked = nothingChecked(totals)
    if (unchecked !== undefined) {
      console.error("mirabase unreferenced-objects failed:", unchecked)
      process.exitCode = 1
    }
  } finally {
    await db.close()
  }
}

main().catch((error: unknown) => {
  console.error("mirabase unreferenced-objects failed:", safeErrorText(error))
  process.exitCode = 1
})
