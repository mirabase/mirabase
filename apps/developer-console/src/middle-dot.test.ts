// No middle dot (U+00B7) in what the console draws: room, a comma or an element of its own sets two texts apart. This
// reads every text of the sources (strings, templates, JSX text, style sheets, language files, the page itself).
// Comments are not read. A text that must hold the sign is listed below with the reason.
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import test from "node:test"

import ts from "typescript"

import { drawnText } from "./drawn-text.ts"
import { joinParts } from "./i18n.ts"
import { plainKeyName } from "./principal-name.ts"

const ROOT = new URL("../", import.meta.url)
const read = (path: string): string => readFileSync(new URL(path, ROOT), "utf8")
const DOT = /\u00b7|&middot;|&#183;|&#xb7;/iu

/** How many texts of a file may hold the sign, and why. */
const ALLOWED: Readonly<Record<string, { readonly texts: number; readonly why: string }>> = {
  "src/principal-name.ts": { texts: 2, why: "reads the names of keys issued before 2026-12-24, to draw them without the sign" },
  "src/knowledge-cloud-layout.ts": { texts: 1, why: "reads the engine's neutral topic names, to draw them without the sign" },
  "src/pages/context/test-pack.ts": { texts: 1, why: "a context pack as the engine writes it, for tests" },
}

function textsOf(path: string): string[] {
  const source = read(path)
  if (path.endsWith(".css")) return source.replace(/\/\*[\s\S]*?\*\//gu, "").split("\n").map((line) => line.replace(/\\0*b7/giu, "\u00b7"))
  if (!/\.tsx?$/u.test(path)) return source.split("\n").map((line) => line.replace(/\\u00b7/giu, "\u00b7"))
  const texts: string[] = []
  const walk = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) || ts.isJsxText(node)) texts.push(node.text)
    ts.forEachChild(node, walk)
  }
  walk(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false, path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS))
  return texts
}

test("no text the console draws holds a middle dot", () => {
  const files = ["index.html", ...readdirSync(new URL("src/", ROOT), { recursive: true, encoding: "utf8" })
    .map((path) => `src/${path.replaceAll("\\", "/")}`)
    .filter((path) => /\.(?:tsx?|css|json|html)$/u.test(path) && !/\.test\.tsx?$/u.test(path))]
  assert.ok(files.length > 200, "the sources are read")
  const found: string[] = []
  for (const path of files) {
    const texts = textsOf(path).filter((text) => DOT.test(text))
    if (texts.length !== (ALLOWED[path]?.texts ?? 0)) found.push(`${path}: ${texts.map((text) => JSON.stringify(text.trim())).join(", ")}`)
  }
  assert.deepEqual(found, [])
})

test("the check sees the sign in every form it can be written in", () => {
  assert.ok(DOT.test("a \u00b7 b") && DOT.test("a &middot; b") && DOT.test("a &#183; b") && DOT.test("a &#xB7; b"))
})

test("stored names and texts with the sign are drawn without it", () => {
  assert.equal(plainKeyName("Agent \u00b7 cursor \u00b7 2026-12-18 (2)"), "Agent: cursor 2026-12-18 (2)")
  assert.equal(plainKeyName("Agent \u00b7 my laptop"), "Agent: my laptop")
  assert.equal(plainKeyName("Release bot"), "Release bot")
  assert.equal(plainKeyName(undefined), undefined)
  assert.equal(drawnText("Region \u00b7 Price (20 rows)"), "Region, Price (20 rows)")
})

test("short facts on one line are set apart by commas, in Chinese by its own", () => {
  assert.equal(joinParts(["v3", undefined, "", "today"], "en"), "v3, today")
  assert.equal(joinParts(["v3", "今天"], "zh"), "v3，今天")
})
