import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { expect, test } from "vitest"

import { LexicalIndexUnusableError } from "./db-lexical-guard.js"
import { RowLevelSecurityInactiveError } from "./db-rls-guard.js"

// Both errors stop the engine at startup, so their text is the first thing a self-hoster reads. The open build starts
// its migrations at a baseline and has no numbered migration files, so the messages name no migration number or file
// and point only at documents that ship in both builds.
const REPOSITORY_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../..")
const NUMBERED_MIGRATION = /migration \d{4}|migrations\/\d{4}-/

test("the row-level security error names the fix without a migration number", () => {
  const message = new RowLevelSecurityInactiveError("mirabase", true, false).message
  expect(message).toContain("is not subject to row-level security (superuser=true, bypassrls=false)")
  expect(message).toContain("fix: point MIRABASE_DATABASE_URL at a NOSUPERUSER NOBYPASSRLS role")
  expect(message).not.toMatch(NUMBERED_MIGRATION)
})

test("the lexical index error points at the runbook, which exists", () => {
  const message = new LexicalIndexUnusableError("policies_outside_contract", "extra policy").message
  expect(message).toContain("(policies_outside_contract: extra policy)")
  expect(message).toContain("docs/runbooks/lexical-index.md")
  expect(message).not.toMatch(NUMBERED_MIGRATION)
  expect(existsSync(resolve(REPOSITORY_ROOT, "docs/runbooks/lexical-index.md"))).toBe(true)
})
