import { deepEqual, doesNotMatch } from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { aggregateRequestText } from "./knowledge-api.ts"

const SPACE = "00000000-0000-4000-8000-000000000001"
const ENTRY = "00000000-0000-4000-8000-000000000002"

/** Column names are the header cells of a file: any text. */
const NAMES = ["Driver's fee", "a'; touch one; '", "$(touch two)", "`touch three`", "say \"hi\" \\ $HOME!", "价格（元）", "a\\\\\"b", "row\nof\ttext", "“Net” ‘fee’", "a\u007fb\u009bc"]

test("a copied aggregate request keeps every column name as text", () => {
  for (const column of NAMES) {
    const request = { op: "sum", column, filter: [{ column, equals: [column] }] } as const
    const text = aggregateRequestText("https://mirabase.example.com", SPACE, ENTRY, request)
    // One plain line per entry, and no quote of a name left as a quote.
    doesNotMatch(text, /[\u007f-\u009f\u2018-\u201f]|\\["\\]/u)
    const folder = mkdtempSync(join(tmpdir(), "copied-request-"))
    try {
      // `curl` is a function here: nothing is sent, and it prints the body it was given.
      const run = spawnSync("/bin/sh", ["-c", `curl() { while [ "$1" != -d ]; do shift; done; printf '%s\\n' "$2"; }\n${text}`], { cwd: folder, encoding: "utf8", env: { PATH: "/usr/bin:/bin" } })
      deepEqual(readdirSync(folder), [])
      deepEqual(JSON.parse(run.stdout.split("\n")[0] ?? ""), request)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
    deepEqual(JSON.parse(text.slice(text.indexOf("\n{") + 1)), { space_id: SPACE, entry_id: ENTRY, ...request })
  }
})
