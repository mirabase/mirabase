import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

// The compiled package, used the way a plugin author uses it: imported by name, run as `mirabase-plugin`, and as the
// dependency of a project scaffolded by create-mirabase-plugin. Run `pnpm --filter @mirabase/plugin-api build` first.

const exec = promisify(execFile)
const PACKAGE = fileURLToPath(new URL("..", import.meta.url))
const BIN = join(PACKAGE, "dist", "bin.js")
const CREATE = fileURLToPath(new URL("../../../templates/create-mirabase-plugin/index.mjs", import.meta.url))

test("the package exposes its root, is publishable and depends on nothing at runtime", async () => {
  const api = await import("@mirabase/plugin-api")
  for (const name of ["checkPlugin", "mcpToolProblems", "checkEmbeddingProvider", "PROVIDER_PORTS", "MCP_PLUGIN_TOOL_LIMITS", "checkFileParser", "checkBeforeIngestHook", "checkAfterRetrieveHook", "fileParserProblems", "HOOK_POINTS"]) {
    assert.notEqual(api[name], undefined, name)
  }
  await assert.rejects(import("@mirabase/plugin-api/dist/check.js"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" })
  const manifest = JSON.parse(await readFile(join(PACKAGE, "package.json"), "utf8"))
  assert.equal(manifest.name, "@mirabase/plugin-api")
  assert.notEqual(manifest.private, true)
  assert.equal(manifest.dependencies, undefined)
  assert.equal(manifest.publishConfig.access, "public")
  assert.deepEqual(manifest.bin, { "mirabase-plugin": "dist/bin.js" })
})

test("create-mirabase-plugin scaffolds a project that passes mirabase-plugin check and its own test", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "create-mirabase-plugin-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = join(root, "acme-search")

  const created = await exec(process.execPath, [CREATE, target, "--plugin-api", `file:${PACKAGE}`])
  assert.match(created.stdout, /Created /u)
  const manifest = JSON.parse(await readFile(join(target, "package.json"), "utf8"))
  assert.equal(manifest.name, "acme-search")
  assert.equal(manifest.devDependencies["@mirabase/plugin-api"], `file:${PACKAGE}`)
  const source = await readFile(join(target, "plugin.mjs"), "utf8")
  assert.match(source, /name: "acme_search\.entries\.recent"/u)
  assert.match(source, /ACME_SEARCH_EMBED_DIM/u)
  for (const file of ["plugin.mjs", "plugin.test.mjs", "package.json", "README.md"]) {
    assert.doesNotMatch(await readFile(join(target, file), "utf8"), /__[A-Z_]+__/u, file)
  }
  assert.equal(await readFile(join(target, ".gitignore"), "utf8"), "node_modules/\n")

  // What `npm run check` runs.
  const checked = await exec(process.execPath, [BIN, "check", join(target, "plugin.mjs"), "--conformance", "--json"])
  const report = JSON.parse(checked.stdout)
  assert.equal(report.ok, true, checked.stdout)
  assert.deepEqual(report.providers, [{ port: "embedding", id: "acme-search" }])
  assert.deepEqual(report.mcpTools.map((tool) => tool.name), ["acme_search.entries.recent"])

  // What `npm test` runs, with the dependency linked instead of installed (no network in tests).
  await mkdir(join(target, "node_modules", "@mirabase"), { recursive: true })
  await symlink(PACKAGE, join(target, "node_modules", "@mirabase", "plugin-api"), "dir")
  // A test runner started by a test runner reports to its parent unless this variable is removed.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env
  const tested = await exec(process.execPath, ["--test", "--test-reporter=tap"], { cwd: target, env })
  assert.match(tested.stdout, /# pass 2/u)
  assert.match(tested.stdout, /# fail 0/u)
})

test("create-mirabase-plugin refuses a bad name and a directory that is not empty", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "create-mirabase-plugin-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  await assert.rejects(exec(process.execPath, [CREATE, join(root, "Bad_Name")]), (error) => error.code === 2 && /cannot be a plugin name/u.test(error.stdout))
  await exec(process.execPath, [CREATE, join(root, "one")])
  await assert.rejects(exec(process.execPath, [CREATE, join(root, "one")]), (error) => error.code === 1 && /is not empty/u.test(error.stdout))
})

test("mirabase-plugin exits 1 for a plugin that fails", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mirabase-plugin-bin-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  await exec(process.execPath, [CREATE, join(root, "fine")])
  const source = join(root, "fine", "plugin.mjs")
  const { writeFile } = await import("node:fs/promises")
  await writeFile(source, (await readFile(source, "utf8")).replace("fine.entries.recent", "mira.entries.recent"))
  await assert.rejects(exec(process.execPath, [BIN, "check", source]), (error) => error.code === 1 && /reserved/u.test(error.stdout))
})
