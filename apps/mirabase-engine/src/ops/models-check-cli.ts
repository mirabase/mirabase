/**
 * Checks the models this engine is configured with (`ops/models-check.ts`), from inside its environment:
 *
 *   node dist/ops/models-check-cli.js           # a table, one line per model slot and generation endpoint
 *   node dist/ops/models-check-cli.js --deep    # also a summary and a distillation of a fixed ~6,000-character sample,
 *                                               # and OCR of a small generated image with known text
 *   node dist/ops/models-check-cli.js --json    # the same rows as one JSON line
 *
 * Exit code 1 when a configured model fails a call; a slot that is off, and a warning, are not failures. `--deep`
 * sends two longer calls per endpoint and one image to the OCR provider, which a paid provider bills.
 */

import { safeErrorText } from "../observability/redaction.js"
import { checkModels, formatModelRows } from "./models-check.js"

try {
  const rows = await checkModels(process.env, {}, { deep: process.argv.includes("--deep") })
  console.log(process.argv.includes("--json") ? JSON.stringify(rows) : formatModelRows(rows))
  if (rows.some((row) => row.status === "failed")) process.exitCode = 1
} catch (error) {
  console.error("models check failed:", safeErrorText(error))
  process.exitCode = 1
}
