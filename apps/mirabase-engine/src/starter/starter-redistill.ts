/**
 * `node dist/starter/main.js redistill`: after a real model is connected, extract memories from the files that were
 * stored before it. Two kinds of file wait for a model:
 *
 * - files stored while the starter had no model: nothing was extracted from them, and extraction is only queued when a
 *   file is published, so connecting a model later does not reach them by itself;
 * - files distilled by the stand-in (`examples/stub-model`), whose "memories" are sentences copied from the file.
 *
 * It only queues: the serving engine's worker distils each file with the model it is configured with, and the new
 * facts replace the stand-in's. The distillation ledger marks the stand-in's work (`stand-in:` in front of the
 * fingerprint, `ingest/stage-distill.ts`), so only those files reach the model again; a file a real model has already
 * distilled is skipped without a call, and running the command twice costs nothing.
 */

import { runAcrossAllTenants } from "@mirabase/database"

import { roleModel } from "../adapters/llm.js"
import { resolveStorageLayout } from "../bootstrap/runtime-boundary.js"
import { runDistillBackfill } from "../consolidation/distill-backfill.js"
import { createEngine } from "../engine.js"
import { asExternalObjectStore, createObjectStoreFromEnv } from "../object-store/index.js"
import { standInRoles } from "./starter-serve.js"
import { applySecrets, readSecrets, starterStateDir } from "./starter-state.js"

const DEFAULT_RATE_PER_MINUTE = 30
/** More than a starter holds; the scan stops at the last file anyway. */
const FILE_LIMIT = 100_000

export type RedistillOptions = { readonly ratePerMinute: number; readonly dryRun: boolean }

export function parseRedistillArgs(args: readonly string[]): RedistillOptions {
  let ratePerMinute = DEFAULT_RATE_PER_MINUTE
  let dryRun = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === "--dry-run") dryRun = true
    else if (arg === "--rate-per-minute") {
      const value = Number(args[index + 1])
      if (!Number.isFinite(value) || value <= 0) throw new Error("--rate-per-minute needs a positive number")
      ratePerMinute = value
      index += 1
    } else throw new Error(`unknown argument ${JSON.stringify(arg)}; expected --rate-per-minute N or --dry-run`)
  }
  return { ratePerMinute, dryRun }
}

/** Returns the process exit code. */
export async function runStarterRedistill(
  processEnv: NodeJS.ProcessEnv, options: RedistillOptions, write: (line: string) => void,
): Promise<number> {
  const distiller = roleModel("distill", processEnv)
  if (distiller.kind === "none" || standInRoles(processEnv).memories) {
    write("No language model is connected to this engine. Connect one first: ./scripts/setup-models.sh")
    return 1
  }
  // The serving engine fills its secrets from the data volume when it starts (`prepareStarter`); this process is
  // started beside it with the container's environment, which does not have them.
  const env = { ...processEnv }
  const secrets = await readSecrets(starterStateDir(resolveStorageLayout(env).root))
  if (secrets === undefined) {
    write("This starter has not been started yet: docker compose -f compose.quickstart.yml up -d --wait")
    return 1
  }
  applySecrets(env, secrets)
  const model = distiller.kind === "endpoint" ? distiller.model : "the model"
  const storage = resolveStorageLayout(env)
  const objects = asExternalObjectStore(createObjectStoreFromEnv(env))
  const engine = await createEngine({ l0Dir: storage.l0, env }, objects === undefined ? {} : { objects })
  try {
    const marked = await runAcrossAllTenants("due-work-scan", () =>
      engine.db.query<{ files: string }>(
        "SELECT count(DISTINCT entry_id)::text AS files FROM entry_distillations WHERE fingerprint LIKE 'stand-in:%'",
      ),
    )
    const standIn = Number(marked.rows[0]?.files ?? "0")
    // Counted by the backfill's own rules, so that the number is the number of files that will reach the model.
    const never = await runDistillBackfill(engine, { limit: FILE_LIMIT, ratePerMinute: options.ratePerMinute, apply: false })
    if (!never.enabled) {
      write("Memory extraction is switched off in this deployment (MIRABASE_AUTO_DISTILL): nothing was queued.")
      return 1
    }
    const files = standIn + never.candidates
    if (files === 0) {
      write("No file waits for a model: nothing to do.")
      return 0
    }
    const parts = [
      ...(never.candidates > 0 ? [`${String(never.candidates)} stored with no model`] : []),
      ...(standIn > 0 ? [`${String(standIn)} distilled by the stand-in`] : []),
    ]
    const waiting = `${String(files)} file(s) wait for a model (${parts.join(", ")}).`
    if (options.dryRun) {
      write(`${waiting} Without --dry-run they are queued for ${model}: one model call per file.`)
      return 0
    }
    await runDistillBackfill(engine, {
      limit: FILE_LIMIT, ratePerMinute: options.ratePerMinute, apply: true, redistillDocumentFiles: standIn > 0,
    })
    const minutes = Math.ceil(files / options.ratePerMinute)
    write(`Queued. ${waiting} They go to ${model}, one call per file,`)
    write(`at most ${String(options.ratePerMinute)} a minute (about ${String(minutes)} min; --rate-per-minute changes it). Memories appear as each file`)
    write(standIn > 0
      ? "finishes, and replace the stand-in's copied sentences; GET /v2/memories shows them."
      : "finishes; GET /v2/memories shows them.")
    return 0
  } finally {
    await engine.db.close()
  }
}
