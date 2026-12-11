/**
 * Search projection reconcile (PostgreSQL → vector index) as a compiled command, so that it ships in the production
 * image. `scripts/reconcile-projection.mjs` does the same from a checkout but is not in the image (only `dist/` is), so
 * on the hosted stack it could not be run at all.
 *
 *   node dist/ops/reconcile-projection-cli.js                  one periodic-style sweep (cluster lease, 50 tenants)
 *   node dist/ops/reconcile-projection-cli.js --tenant <id>…   these tenants, no lease
 *   node dist/ops/reconcile-projection-cli.js --all            every ledgered tenant (recovery and full rebuild)
 *
 * Configuration comes from the process environment, exactly as the engine reads it (database, vector index,
 * `MIRABASE_SEARCH_PROJECTION_STORE=qdrant`); nothing is defaulted. It only schedules repair jobs: workers must run for
 * the index to fill. Output is tenant ids and counts, never content. Exit 1 when any tenant failed.
 *
 * This file is the open build's command and works on a database of the open edition (the default). The hosted service
 * runs `dist/hosted/reconcile-projection-cli.js`, which installs the hosted edition first and then calls
 * `runReconcileProjectionCli`; run on the wrong edition, opening the database fails (`MIGRATION_LEDGER_MISMATCH`).
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { assertSafeTenant } from "@mirabase/database"

import { resolveStorageLayout } from "../bootstrap/runtime-boundary.js"
import { createEngine, withEngineTenant } from "../engine.js"
import { safeErrorText } from "../observability/redaction.js"
import { reconcileAllTenants } from "../search-projection/reconcile-all.js"
import { resolveProjectionReconcileConfig, runProjectionReconcileSweep } from "../search-projection/reconcile-schedule.js"
import { reconcileSearchProjection } from "../search-projection/service.js"

export type ReconcileCommand =
  | { readonly mode: "sweep" }
  | { readonly mode: "tenants"; readonly tenants: readonly string[] }
  | { readonly mode: "all" }

export function parseReconcileArgs(argv: readonly string[]): ReconcileCommand {
  const args = argv[0] === "--" ? argv.slice(1) : argv
  const tenants: string[] = []
  let all = false
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]
    if (flag === "--all") { all = true; continue }
    if (flag === "--tenant") {
      const value = args[index + 1]?.trim()
      if (value === undefined || value === "") throw new Error("--tenant needs a value")
      tenants.push(assertSafeTenant(value))
      index += 1
      continue
    }
    throw new Error(`reconcile-projection: unknown argument ${JSON.stringify(flag)}; expected --all or --tenant <id>`)
  }
  if (all && tenants.length > 0) throw new Error("reconcile-projection: --all and --tenant are exclusive")
  if (all) return { mode: "all" }
  return tenants.length === 0 ? { mode: "sweep" } : { mode: "tenants", tenants }
}

/** Runs the command with `argv` (the arguments after the script). Resolves to the exit code. */
export async function runReconcileProjectionCli(argv: readonly string[]): Promise<number> {
  const command = parseReconcileArgs(argv)
  // The engine wants an L0 directory at construction; reconcile reads none of it.
  const scratch = mkdtempSync(join(tmpdir(), "mirabase-reconcile-"))
  try {
    const storage = resolveStorageLayout(process.env, scratch)
    const engine = await createEngine({ l0Dir: storage.l0, env: process.env })
    try {
      if (engine.searchIndex === undefined) {
        throw new Error("no external search index is configured (MIRABASE_SEARCH_PROJECTION_STORE is not qdrant)")
      }
      if (command.mode === "sweep") {
        const intervalMs = resolveProjectionReconcileConfig(process.env)?.intervalMs ?? 60 * 60 * 1000
        console.log(JSON.stringify(await runProjectionReconcileSweep(engine, { intervalMs })))
        return 0
      }
      if (command.mode === "tenants") {
        let failures = 0
        for (const tenant of command.tenants) {
          try {
            console.log(JSON.stringify({ tenant, ...await reconcileSearchProjection(withEngineTenant(engine, tenant)) }))
          } catch (error) {
            failures += 1
            console.log(JSON.stringify({ tenant, error: safeErrorText(error) }))
          }
        }
        return failures === 0 ? 0 : 1
      }
      const summary = await reconcileAllTenants(engine, {
        onTenant: (outcome) => {
          console.log(JSON.stringify("error" in outcome
            ? { tenant: outcome.tenant, error: safeErrorText(outcome.error) }
            : { tenant: outcome.tenant, ...outcome.report }))
        },
      })
      console.log(JSON.stringify({ summary: { ...summary, failed: summary.failed.length, failed_tenants: summary.failed } }))
      return summary.failed.length === 0 ? 0 : 1
    } finally {
      await engine.db.close()
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** Sets the exit code from `runReconcileProjectionCli`, and prints a failure without its secrets or content. */
export function reconcileProjectionCliMain(argv: readonly string[]): Promise<void> {
  return runReconcileProjectionCli(argv).then((code) => { process.exitCode = code }, (error: unknown) => {
    console.error("mirabase reconcile-projection failed:", safeErrorText(error))
    process.exitCode = 1
  })
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await reconcileProjectionCliMain(process.argv.slice(2))
}
