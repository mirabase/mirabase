import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

import { feedbackUrl } from "./feedback.ts"

const setupOf = (url: string) => new URL(url).searchParams.get("setup")

test("the form is opened with the versions and the kind of page, and nothing else", () => {
  const url = feedbackUrl("local", { engine: "0.12.1", cli: "0.12.1-rc.1" }, "/memory")
  assert.equal(new URL(url).origin + new URL(url).pathname, "https://github.com/mirabase/mirabase/issues/new")
  assert.deepEqual([...new URL(url).searchParams.keys()], ["template", "setup"])
  assert.equal(setupOf(url), "Console, engine 0.12.1, CLI 0.12.1-rc.1, page /memory")
  assert.equal(setupOf(feedbackUrl("local", { engine: undefined, cli: "dev" }, "/")), "Console, CLI dev, page /")
  assert.equal(setupOf(feedbackUrl("hosted", undefined, undefined)), "Mirabase Cloud console")
})

test("a version that is not one is left out", () => {
  for (const engine of ["", "http://10.0.0.5:4010", "0.12.1 for Lin", "a".repeat(41), "/files/plan.md"]) {
    assert.equal(setupOf(feedbackUrl("local", { engine }, "/files")), "Console, page /files", engine)
  }
})

test("the form exists under the name the link uses, and has the field it fills in", () => {
  const form = readFileSync(new URL("../../../.github/ISSUE_TEMPLATE/01-tried.yml", import.meta.url), "utf8")
  assert.match(form, /^ {4}id: setup$/mu)
})
