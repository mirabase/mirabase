import { execFile, execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest"

import { createApiKeyFixture, type ApiKeyFixture, type SeededApiKey } from "../developer-api/api-key-test-support.js"
import { FILE_ENV, fileClient, type FileClient } from "../developer-api/file-test-support.js"
import { TREE_TENANT } from "../developer-api/tree-test-support.js"
import { processUntilIdle } from "../ingest.js"
import { schemaEdition } from "../migrations/registry.js"
import { OPEN_EDITION } from "../migrations/open-registry.js"
import { createLocalObjectStore } from "../object-store/local.js"
import { applySecrets, loadOrCreateSecrets, starterStateDir, type StarterSecrets } from "../starter/starter-state.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { EXTENSION_SCHEMA, TEST_APP_PG_URL } from "../testing/pg-test-config.js"
import { dropTestCollection, requireTestQdrant, TEST_QDRANT_URL, testCollectionName } from "../testing/qdrant-test-config.js"

// The operator commands as an operator runs them: the compiled files, each in a process of its own, with exactly the
// environment that `docker exec` or `kubectl exec` gives in the shipped deployments. The environments are read from the
// files that ship, so a setting added there reaches this test.

const ENGINE = resolve(import.meta.dirname, "../..")
const REPOSITORY = resolve(ENGINE, "../..")
const START = join(REPOSITORY, "deploy/all-in-one/start.sh")

type Env = Record<string, string>
type Run = { readonly code: number; readonly out: string; readonly err: string }

let app: string

beforeAll(() => {
  app = mkdtempSync(join(tmpdir(), "mirabase-operator-commands-"))
  writeFileSync(join(app, "package.json"), '{"type":"module"}')
  symlinkSync(join(ENGINE, "node_modules"), join(app, "node_modules"))
  const tsc = join(createRequire(import.meta.url).resolve("typescript/package.json"), "../bin/tsc")
  execFileSync(process.execPath, [
    tsc, "-p", join(ENGINE, "tsconfig.json"), "--noCheck", "--declaration", "false", "--declarationMap", "false",
    "--sourceMap", "false", "--outDir", join(app, "dist"),
  ])
})

afterAll(() => { rmSync(app, { recursive: true, force: true }) })

function run(env: Env, command: string, ...args: string[]): Promise<Run> {
  return new Promise((settle) => {
    execFile(process.execPath, [`dist/ops/${command}-cli.js`, ...args], { cwd: app, env: { PATH: process.env["PATH"] ?? "", ...env } },
      (error, out, err) => { settle({ code: error === null ? 0 : typeof error.code === "number" ? error.code : -1, out, err }) })
  })
}

/** The JSON lines a command that succeeded printed, without the engine's log lines between them. */
const lines = (result: Run): readonly Record<string, unknown>[] => {
  expect(result, result.err).toMatchObject({ code: 0 })
  return result.out.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => !("event" in line))
}

/** `NAME: value` lines of one indented block of a YAML file, with Compose's `${NAME:-default}` filled in. */
function yamlEnv(file: string, from: RegExp, indent: string): Env {
  const text = readFileSync(join(REPOSITORY, file), "utf8").split("\n")
  const start = text.findIndex((line) => from.test(line))
  if (start < 0) throw new Error(`${file} has no ${String(from)}`)
  const env: Env = {}
  for (const line of text.slice(start + 1)) {
    if (line.trim() !== "" && !line.startsWith(indent)) break
    const pair = /^\s+([A-Z][A-Z0-9_]*):(?:\s+(.*))?$/u.exec(line)
    if (pair?.[1] === undefined || pair[2] === undefined) continue
    env[pair[1]] = pair[2].replace(/^"(.*)"$/u, "$1").replace(/\$\{[A-Z0-9_]+(?::?-([^}]*))?\}/gu, (_, fallback: string | undefined) => fallback ?? "")
  }
  if (Object.keys(env).length < 5) throw new Error(`${file}: the block after ${String(from)} was not read`)
  return env
}

/** The variables every engine image sets (`apps/mirabase-engine/Dockerfile`), with the data volume in `storage`. */
const imageEnv = (): Env => ({ NODE_ENV: "production", MIRABASE_STORAGE_ROOT: storage })

let storage: string
let secrets: StarterSecrets
let fixture: ApiKeyFixture
let admin: SeededApiKey
let files: FileClient
let database: Env

beforeEach(async () => {
  storage = mkdtempSync(join(tmpdir(), "mirabase-operator-storage-"))
  // What the serving starter writes on its first start.
  secrets = (await loadOrCreateSecrets(starterStateDir(storage))).secrets
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, captureOriginStore: "object",
    objectStore: createLocalObjectStore({ root: join(storage, "objects"), keySecret: secrets.objectKeySecret, publicBaseUrl: "http://127.0.0.1:1" }),
    searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  files = fileClient(fixture.appWithEnv(FILE_ENV), () => admin.token)
  const schema = (await fixture.admin.query<{ readonly name: string }>("SELECT current_schema() AS name")).rows[0]?.name ?? ""
  database = { MIRABASE_DATABASE_URL: `${TEST_APP_PG_URL}?sslmode=disable`, MIRABASE_DB_SCHEMA: `${schema},${EXTENSION_SCHEMA}` }
})

afterEach(async () => {
  await fixture.close()
  rmSync(storage, { recursive: true, force: true })
})

/** `docker compose exec engine`: the service's environment. The secrets are only in the data volume. */
function quickstart(): Env {
  const env = {
    ...imageEnv(), ...yamlEnv("compose.quickstart.yml", /^ {4}command: \["node", "dist\/starter\/main\.js"\]/u, "    "),
    MIRABASE_OBJECT_STORE_LOCAL_DIR: join(storage, "objects"), ...database,
  }
  expect(env).toMatchObject({ MIRABASE_DEVELOPER_API: "on", MIRABASE_CAPTURE_ORIGIN_STORE: "object", MIRABASE_SEARCH_PROJECTION_STORE: "pg" })
  return { ...env, MIRABASE_MIGRATION_DATABASE_URL: database["MIRABASE_DATABASE_URL"] ?? "" }
}

/** `docker exec` in the all-in-one container: the image's environment and nothing that `start.sh` sets. */
const bareAllInOne = (): Env => ({ ...imageEnv(), MIRABASE_STARTER_FORM: "all-in-one" })

/** The same through `start.sh run`, read from the script itself. Only the database's address is the test's. */
function allInOne(): Env {
  mkdirSync(join(storage, "all-in-one"), { mode: 0o700 })
  writeFileSync(join(storage, "all-in-one/db.env"), "OWNER_PASSWORD=owner\nRUNTIME_PASSWORD=runtime\n", { mode: 0o600 })
  const printed = execFileSync("sh", [START, "run", process.execPath, "-e", "process.stdout.write(JSON.stringify(process.env))"], {
    env: { PATH: process.env["PATH"] ?? "", ...bareAllInOne(), MIRABASE_EMBEDDING: "hash" }, encoding: "utf8",
  })
  const env = JSON.parse(printed) as Env
  expect(env["MIRABASE_DATABASE_URL"]).toBe("postgres://mirabase_runtime:runtime@127.0.0.1:5432/mirabase?sslmode=disable")
  expect(env["MIRABASE_MIGRATION_DATABASE_URL"]).toBe("postgres://mirabase_owner:owner@127.0.0.1:5432/mirabase?sslmode=disable")
  return { ...env, ...database, MIRABASE_MIGRATION_DATABASE_URL: database["MIRABASE_DATABASE_URL"] ?? "" }
}

/** `kubectl exec` in a pod of the Helm chart: `config` of its values and the runtime Secret, never the owner's URL. */
function helm(collections = { points: "mirabase", centroids: "mirabase_centroid" }): Env {
  const env = {
    // No starter file: the pod's volume is scratch space.
    ...imageEnv(), MIRABASE_STORAGE_ROOT: join(storage, "pod"), ...yamlEnv("deploy/helm/mirabase/values.yaml", /^config:/u, "  "),
    MIRABASE_OBJECT_STORE_ENDPOINT: "https://objects.example.internal", MIRABASE_OBJECT_STORE_REGION: "us-east-1",
    MIRABASE_OBJECT_STORE_BUCKET: "mirabase", MIRABASE_PUBLIC_BASE_URL: "https://kb.example.com",
    MIRABASE_QDRANT_URL: TEST_QDRANT_URL, MIRABASE_QDRANT_COLLECTION: collections.points, MIRABASE_QDRANT_CENTROID_COLLECTION: collections.centroids,
    MIRABASE_API_KEY: "operator-key-of-the-test", MIRABASE_OBJECT_STORE_KEY_SECRET: "object-key-secret-of-the-test",
    MIRABASE_ACCOUNT_MEMORY_KEY_SECRET: "memory-key-secret-of-the-test", MIRABASE_QDRANT_API_KEY: "vector-key-of-the-test",
    ...database,
  }
  expect(env).toMatchObject({ MIRABASE_OBJECT_STORE_DRIVER: "s3", MIRABASE_CAPTURE_ORIGIN_STORE: "object", MIRABASE_SEARCH_PROJECTION_STORE: "qdrant" })
  return env
}

/** An edit as 0.11.x dropped it: discarded, and the entry on the older version. */
async function droppedEdit(): Promise<{ readonly entryId: string; readonly versionId: string }> {
  const first = await files.write("/notes/a.md", "The older text.")
  await processUntilIdle(fixture.engine)
  const edit = await files.write("/notes/a.md", "The newer text.")
  await processUntilIdle(fixture.engine)
  await fixture.admin.query("UPDATE versions SET status = 'discarded', error = 'canceling statement due to statement timeout' WHERE id = $1", [edit.version_id])
  await fixture.admin.query("UPDATE entries SET latest_version_id = $2 WHERE id = $1", [first.entry.id, first.version_id])
  return { entryId: first.entry.id, versionId: edit.version_id }
}

const latestVersion = async (entryId: string): Promise<unknown> =>
  (await fixture.admin.query<{ readonly id: string }>("SELECT latest_version_id AS id FROM entries WHERE id = $1", [entryId])).rows[0]?.id

const updatesReported = async (entryId: string): Promise<number> => Number((await fixture.admin.query<{ readonly n: string }>(
  "SELECT count(*)::text AS n FROM space_change_events WHERE entry_id = $1 AND op = 'update'", [entryId])).rows[0]?.n)

/** Nothing that a command prints is a secret. */
function expectNoSecret(env: Env, ...results: readonly Run[]): void {
  const known = { ...env }
  applySecrets(known, secrets)
  const values = Object.entries(known).filter(([name]) => /(?:_KEY|_KEYS|_SECRET)$/u.test(name)).map(([, value]) => value ?? "").filter((value) => value !== "")
  expect(values.length).toBeGreaterThan(2)
  for (const { out, err } of results) for (const value of values) expect(out + err).not.toContain(value)
}

// A downstream build has commands of its own for its schema edition; these open the default one.
describe.skipIf(schemaEdition() !== OPEN_EDITION)("operator commands in the shipped deployments", () => {
  test.each([
    ["the quickstart", quickstart], ["the all-in-one container", allInOne], ["a pod of the Helm chart", () => helm()],
  ])("dropped-edits lists and repairs in %s", async (_, deployment) => {
    const env = deployment()
    const { entryId, versionId } = await droppedEdit()
    const before = await updatesReported(entryId)
    const listed = await run(env, "dropped-edits")
    expect(lines(listed)).toMatchObject([{ entryId, versionId, repaired: false }, { found: 1, repaired: 0, applied: false }])
    expect(await latestVersion(entryId)).not.toBe(versionId)

    const applied = await run(env, "dropped-edits", "--apply")
    expect(lines(applied)).toMatchObject([{ entryId, versionId, repaired: true }, { found: 1, repaired: 1, applied: true }])
    expect(await latestVersion(entryId)).toBe(versionId)
    // The change feed and webhooks hear of it, as of any other write.
    expect(await updatesReported(entryId)).toBe(before + 1)
    expectNoSecret(env, listed, applied)
  })

  test("dropped-edits lists with the database alone, and does not change anything without the key its events need", async () => {
    const { entryId, versionId } = await droppedEdit()
    expect(lines(await run({ NODE_ENV: "production", ...database }, "dropped-edits")).at(-1)).toMatchObject({ found: 1 })
    const { MIRABASE_API_KEY: _, ...env } = helm()
    expect(lines(await run(env, "dropped-edits")).at(-1)).toMatchObject({ found: 1 })
    const refused = await run(env, "dropped-edits", "--apply")
    expect(refused).toMatchObject({ code: 1, out: "" })
    expect(refused.err).toContain("MIRABASE_API_KEY is not set")
    expect(await latestVersion(entryId)).not.toBe(versionId)
    expect(existsSync(join(storage, "pod"))).toBe(false)
  })

  test.each([["the quickstart", quickstart], ["the all-in-one container", allInOne]])("reconcile-projection --all runs in %s", async (_, deployment) => {
    await files.write("/notes/a.md", "A note.")
    await processUntilIdle(fixture.engine)
    expect(lines(await run(deployment(), "reconcile-projection", "--all")).at(-1)).toMatchObject({ summary: { tenants: 1, failed: 0 } })
  })

  test("reconcile-projection queues what the vector index lacks in a pod of the Helm chart", async () => {
    const qdrant = await requireTestQdrant()
    const collections = { points: testCollectionName("operator"), centroids: testCollectionName("operator_centroid") }
    try {
      await files.write("/notes/a.md", "A note.")
      await processUntilIdle(fixture.engine)
      const env = helm(collections)
      const all = await run(env, "reconcile-projection", "--all")
      expect(lines(all)).toMatchObject([{ tenant: TREE_TENANT, scheduled: 1 }, { summary: { tenants: 1, failed: 0, scheduled: 1 } }])
      expect((await fixture.admin.query("SELECT 1 FROM jobs WHERE stage = 'projection' AND status = 'queued'")).rows).toHaveLength(1)
      expect(lines(await run(env, "reconcile-projection", "--tenant", TREE_TENANT))).toMatchObject([{ tenant: TREE_TENANT }])
      expect(lines(await run(env, "reconcile-projection"))).toMatchObject([{ outcome: "succeeded", tenants: 1 }])
      expectNoSecret(env, all)
    } finally {
      for (const name of Object.values(collections)) await dropTestCollection(qdrant, name)
    }
  })

  test.each([["the quickstart", quickstart], ["the all-in-one container", allInOne]])("unreferenced-objects reads the store of %s", async (_, deployment) => {
    const env = deployment()
    expect(lines(await run(env, "unreferenced-objects"))).toMatchObject([{ totals: { listed: { objects: 0 } } }])
    await files.write("/notes/a.md", "A note.")
    const listed = await run(env, "unreferenced-objects")
    expect(lines(listed)).toMatchObject([{ totals: { listed: { objects: 1 }, referenced: { objects: 1 }, unknown_tenant: { objects: 0 } } }])
    expectNoSecret(env, listed)
  })

  test("the commands for the owner's connection run in the quickstart and the all-in-one container", async () => {
    for (const env of [quickstart(), allInOne()]) {
      expect(lines(await run(env, "column-backfill", "captures"))).toMatchObject([{ applied: false }])
      expect(lines(await run(env, "lexical-index", "status"))).toHaveLength(1)
    }
  })

  test("a plain docker exec in the all-in-one container is told how to run each command", async () => {
    const commands = [
      ["dropped-edits"], ["reconcile-projection", "--all"], ["unreferenced-objects"], ["column-backfill", "captures"],
      ["lexical-index", "status"], ["models-check"],
    ] as const
    for (const [command, ...args] of commands) {
      const result = await run(bareAllInOne(), command, ...args)
      expect(result, command).toMatchObject({ code: 1, out: "" })
      expect(result.err, command).toContain("put /opt/mirabase/all-in-one/start.sh run in front of the command")
    }
  })
})
