import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "vitest"

import { MIRABASE_ENGINE_VERSION } from "../version.js"
import { compareWithCheckout, engineLine, engineSourceDigest, readEngineBuild, SOURCE_DIGEST_FILE, staleImageWarning, type EngineBuild } from "./starter-build.js"
import { starterBanner } from "./starter-serve.js"

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mirabase-starter-build-"))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** A checkout with `apps/mirabase-engine/{package.json,src}`; returns the checkout directory. */
async function checkout(name: string, files: Record<string, string>, version: string = MIRABASE_ENGINE_VERSION): Promise<string> {
  const root = join(dir, name)
  const engine = join(root, "apps", "mirabase-engine")
  await mkdir(join(engine, "src"), { recursive: true })
  await writeFile(join(engine, "package.json"), JSON.stringify({ name: "@mirabase/engine", version }))
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(engine, "src", path, ".."), { recursive: true })
    await writeFile(join(engine, "src", path), content)
  }
  return root
}

const SOURCES = { "index.ts": "export {}\n", "starter/main.ts": "console.log(1)\n" }

test("the source digest leaves out what the image build leaves out, and changes with any source", async () => {
  const plain = await checkout("plain", SOURCES)
  const digest = await engineSourceDigest(join(plain, "apps/mirabase-engine/src"))
  expect(digest).toMatch(/^[0-9a-f]{64}$/u)
  const noisy = await checkout("noisy", {
    ...SOURCES,
    "index.test.ts": "test\n",
    ".DS_Store": "x",
    "node_modules/x/index.js": "x",
    "dist/index.js": "x",
  })
  await symlink(join(noisy, "apps/mirabase-engine/src/index.ts"), join(noisy, "apps/mirabase-engine/src/link.ts"))
  expect(await engineSourceDigest(join(noisy, "apps/mirabase-engine/src"))).toBe(digest)
  const edited = await checkout("edited", { ...SOURCES, "starter/main.ts": "console.log(2)\n" })
  expect(await engineSourceDigest(join(edited, "apps/mirabase-engine/src"))).not.toBe(digest)
  const renamed = await checkout("renamed", { "index.ts": "export {}\n", "starter/main2.ts": "console.log(1)\n" })
  expect(await engineSourceDigest(join(renamed, "apps/mirabase-engine/src"))).not.toBe(digest)
})

test("the build reads the revision and a well-formed digest file, and nothing else", async () => {
  expect(await readEngineBuild({}, dir)).toEqual({ version: MIRABASE_ENGINE_VERSION, revision: undefined, sourceDigest: undefined })
  await writeFile(join(dir, SOURCE_DIGEST_FILE), "not a digest\n")
  expect((await readEngineBuild({ MIRABASE_SOURCE_REVISION: " " }, dir))).toMatchObject({ revision: undefined, sourceDigest: undefined })
  await writeFile(join(dir, SOURCE_DIGEST_FILE), `${"a".repeat(64)}\n`)
  expect(await readEngineBuild({ MIRABASE_SOURCE_REVISION: "0123456789abcdef0123" }, dir))
    .toEqual({ version: MIRABASE_ENGINE_VERSION, revision: "0123456789abcdef0123", sourceDigest: "a".repeat(64) })
})

test("same sources and version: built from this checkout, no warning", async () => {
  const root = await checkout("same", SOURCES)
  const build: EngineBuild = { version: MIRABASE_ENGINE_VERSION, revision: "0123456789abcdef0123", sourceDigest: await engineSourceDigest(join(root, "apps/mirabase-engine/src")) }
  const comparison = await compareWithCheckout(build, root)
  expect(comparison).toEqual({ kind: "same" })
  expect(engineLine(build, comparison)).toBe(`${MIRABASE_ENGINE_VERSION} (commit 0123456789ab; built from this checkout)`)
  expect(staleImageWarning(build, comparison)).toEqual([])
})

test("an image built from other sources or another version says so and how to rebuild", async () => {
  const root = await checkout("newer", SOURCES, "99.0.0")
  const build: EngineBuild = { version: MIRABASE_ENGINE_VERSION, revision: undefined, sourceDigest: "b".repeat(64) }
  const comparison = await compareWithCheckout(build, root)
  expect(comparison).toEqual({ kind: "differs", checkoutVersion: "99.0.0", sourcesDiffer: true })
  expect(engineLine(build, comparison)).toBe(`${MIRABASE_ENGINE_VERSION} (commit not recorded; NOT built from this checkout)`)
  const warning = staleImageWarning(build, comparison)
  expect(warning[0]).toBe(`This engine image was not built from this checkout: the image is engine ${MIRABASE_ENGINE_VERSION}, this checkout is 99.0.0; the engine sources differ from this checkout's.`)
  expect(warning).toContain("  docker compose -f compose.quickstart.yml up -d --wait --build")

  const banner = starterBanner({ credentials: undefined, openedTenant: false, lockClient: undefined as never }, {}, { build, comparison })
  expect(banner).toContain(`  Engine:     ${MIRABASE_ENGINE_VERSION} (commit not recorded; NOT built from this checkout)`)
  expect(banner).toContain("  WARNING:    This engine image was not built from this checkout")
  expect(banner).toContain("                docker compose -f compose.quickstart.yml up -d --wait --build")
  // `eval` reads this command's output: without -T the lines end in carriage returns.
  expect(banner).toContain("compose.quickstart.yml exec -T engine node dist/starter/main.js env")
})

test("only the version is compared when the image records no digest", async () => {
  const root = await checkout("old-image", SOURCES, "99.0.0")
  const build: EngineBuild = { version: MIRABASE_ENGINE_VERSION, revision: undefined, sourceDigest: undefined }
  expect(await compareWithCheckout(build, root)).toEqual({ kind: "differs", checkoutVersion: "99.0.0", sourcesDiffer: false })
  const same = await checkout("old-image-same", SOURCES)
  const comparison = await compareWithCheckout(build, same)
  expect(comparison).toEqual({ kind: "not_compared", reason: "this image records no source digest" })
  expect(engineLine(build, comparison)).toContain("not compared with this checkout: this image records no source digest")
  expect(staleImageWarning(build, comparison)).toEqual([])
})

test("nothing mounted: not compared, no warning", async () => {
  const build: EngineBuild = { version: MIRABASE_ENGINE_VERSION, revision: undefined, sourceDigest: "c".repeat(64) }
  const comparison = await compareWithCheckout(build, join(dir, "missing"))
  expect(comparison.kind).toBe("not_compared")
  expect(staleImageWarning(build, comparison)).toEqual([])
})
