/**
 * Edits that an earlier release dropped when their processing gave up (`ops/dropped-edits.ts`). An operator command; not
 * part of any user-facing surface.
 *
 *   node dist/ops/dropped-edits-cli.js [--tenant <id>]            lists them and changes nothing
 *   node dist/ops/dropped-edits-cli.js [--tenant <id>] --apply    points each entry at its edit again and processes it
 *
 * Needs the runtime database (`MIRABASE_DATABASE_URL`); `--apply` with the developer API on also needs the engine's
 * `MIRABASE_API_KEY`, which the starter keeps in its data volume. Can be stopped and run again. Output is ids, times and
 * error codes only, never content. Workers must run for the edits to be processed.
 */
import { assertSafeTenant } from "@mirabase/database"

import { safeErrorText } from "../observability/redaction.js"
import { findDroppedEdits, repairDroppedEdit } from "./dropped-edits.js"
import { openOperatorDb, openOperatorDbForChanges } from "./operator-context.js"

const PAGE = 1000

function parseArgs(argv: readonly string[]): { readonly apply: boolean; readonly tenant?: string } {
  const args = argv[0] === "--" ? argv.slice(1) : argv
  let apply = false
  let tenant: string | undefined
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]
    if (flag === "--apply") { apply = true; continue }
    const value = args[index + 1]?.trim()
    if (flag !== "--tenant" || value === undefined || value === "" || value.startsWith("--")) {
      throw new Error("dropped-edits accepts only --tenant <id> and --apply")
    }
    tenant = assertSafeTenant(value)
    index += 1
  }
  return { apply, ...(tenant === undefined ? {} : { tenant }) }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const db = await (args.apply ? openOperatorDbForChanges(process.env) : openOperatorDb(process.env))
  try {
    let after: string | undefined
    let found = 0
    let repaired = 0
    for (;;) {
      const page = await findDroppedEdits(db, {
        limit: PAGE, ...(args.tenant === undefined ? {} : { tenant: args.tenant }), ...(after === undefined ? {} : { after }),
      })
      for (const edit of page) {
        const done = args.apply && await repairDroppedEdit(db, edit)
        found += 1
        repaired += done ? 1 : 0
        console.log(JSON.stringify({ ...edit, repaired: done }))
      }
      after = page.at(-1)?.entryId
      if (page.length < PAGE) break
    }
    console.log(JSON.stringify({ found, repaired, applied: args.apply }))
  } finally {
    await db.close()
  }
}

main().catch((error: unknown) => {
  console.error("mirabase dropped-edits failed:", safeErrorText(error))
  process.exitCode = 1
})
