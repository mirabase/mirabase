import assert from "node:assert/strict"
import { test } from "node:test"

import { isSystemPath, recentChanges } from "./layers/file-history.ts"
import type { Entry } from "./space-data.ts"

const entry = (path: string): Entry => ({
  id: path,
  kind: "file",
  file: { path, name: path.split("/").pop() ?? path },
  created_at: "2026-12-04T00:00:00Z",
} as unknown as Entry)

test("isSystemPath ignores dotfile names at root while matching system folders", () => {
  assert.equal(isSystemPath("/.env"), false)
  assert.equal(isSystemPath("/.gitignore"), false)
  assert.equal(isSystemPath("/notes/.env"), false)
  assert.equal(isSystemPath("/.git/config"), true)
  assert.equal(isSystemPath("/.mirabase/tasks/t.md"), true)
  assert.equal(isSystemPath("/team/.mirabase/tasks/t.md"), true)
})

test("recentChanges keeps root dotfiles and leaves out files inside system folders", () => {
  const paths = recentChanges([entry("/.env"), entry("/.git/config"), entry("/notes/a.md")], 5).map((row) => row.entry.file?.path)
  assert.deepEqual(paths, ["/.env", "/notes/a.md"])
})
