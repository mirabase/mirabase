/**
 * Backfills of the columns, and the storage reconciliation of one Space (`ops/column-backfill.ts`). An
 * operator command; not part of any user-facing surface.
 *
 *   MIRABASE_MIGRATION_DATABASE_URL=postgres://… node dist/ops/column-backfill-cli.js captures|facts|errors [--tenant <id>] [--batch-size N] [--apply]
 *   MIRABASE_MIGRATION_DATABASE_URL=postgres://… node dist/ops/column-backfill-cli.js storage --tenant <id> --space <id> [--apply]
 *
 * Dry run by default: counts what is left and writes nothing. `--apply` writes in short batches and can be stopped and
 * run again. The connection is the migration one (direct, session mode). Output is counts and ids only, never content.
 *
 * The same command in both builds: it opens a plain connection and never checks the schema edition, so it does not
 * install one.
 */
import { assertSafeTenant } from "@mirabase/database"

import { resolveMigrationPgConfig } from "../db/db-config.js"
import { connectPgClient, createClientDb } from "../db/db-pg.js"
import { safeErrorText } from "../observability/redaction.js"
import { reconcileSpaceStorage, runBackfill, type BackfillKind } from "./column-backfill.js"
import { assertDeploymentSettings } from "./operator-env.js"

const KINDS = ["captures", "facts", "errors", "storage"] as const
type Command = (typeof KINDS)[number]

type Args = {
  readonly command: Command
  readonly apply: boolean
  readonly tenant?: string
  readonly spaceId?: string
  readonly batchSize?: number
}

function parseArgs(argv: readonly string[]): Args {
  const args = argv[0] === "--" ? argv.slice(1) : argv
  const command = KINDS.find((kind) => kind === args[0])
  if (command === undefined) throw new Error(`column-backfill: the first argument is one of ${KINDS.join(", ")}`)
  let apply = false
  let tenant: string | undefined
  let spaceId: string | undefined
  let batchSize: number | undefined
  for (let index = 1; index < args.length; index += 1) {
    const flag = args[index]
    if (flag === "--apply") { apply = true; continue }
    if (flag === "--dry-run") { apply = false; continue }
    const value = args[index + 1]?.trim()
    if (value === undefined || value === "") throw new Error(`${String(flag)} needs a value`)
    if (flag === "--tenant") tenant = assertSafeTenant(value)
    else if (flag === "--space") spaceId = value
    else if (flag === "--batch-size" && /^\d{1,5}$/u.test(value) && Number(value) > 0) batchSize = Number(value)
    else throw new Error(`column-backfill: unknown or invalid argument ${JSON.stringify(flag)}`)
    index += 1
  }
  if (command === "storage" && (tenant === undefined || spaceId === undefined)) throw new Error("column-backfill storage needs --tenant and --space")
  return {
    command, apply,
    ...(tenant === undefined ? {} : { tenant }), ...(spaceId === undefined ? {} : { spaceId }), ...(batchSize === undefined ? {} : { batchSize }),
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  assertDeploymentSettings(process.env)
  const config = resolveMigrationPgConfig(process.env)
  const client = await connectPgClient({ ...config, applicationName: "mirabase-column-backfill" })
  const db = createClientDb(client, () => client.end())
  try {
    if (args.command === "storage") {
      const result = await reconcileSpaceStorage(db, { tenant: args.tenant ?? "", spaceId: args.spaceId ?? "", apply: args.apply })
      console.log(JSON.stringify(result === "busy" ? { busy: true } : result))
      return
    }
    const kind: BackfillKind = args.command
    console.log(JSON.stringify(await runBackfill(db, kind, {
      apply: args.apply,
      ...(args.tenant === undefined ? {} : { tenant: args.tenant }),
      ...(args.batchSize === undefined ? {} : { batchSize: args.batchSize }),
    })))
  } finally {
    await db.close()
  }
}

main().catch((error: unknown) => {
  console.error(`column-backfill failed: ${safeErrorText(error)}`)
  process.exitCode = 1
})
