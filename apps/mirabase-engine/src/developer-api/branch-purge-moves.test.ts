import { createHash } from "node:crypto"

import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { eraseEntryFromBranches } from "../branches/erase.js"
import { processUntilIdle } from "../ingest.js"
import { sweepExpiredBranches } from "../lifecycle/branch-retention.js"
import { createMemoryObjectStore } from "../object-store/index.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { branchClient, bytesOf, mainBytes, type BranchClient } from "./branch-test-support.js"
import { FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// A permanent deletion on main follows a file through the moves and edits made on branches: no path the file had there,
// and none of its contents, may remain. Files of anything else must.

let fixture: ApiKeyFixture
let admin: SeededApiKey
let files: FileClient
let branches: BranchClient

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    objectStore: createMemoryObjectStore(), engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  const app = fixture.appWithEnv(FILE_ENV)
  files = fileClient(app, () => admin.token)
  branches = branchClient(() => app, () => admin.token)
})

afterEach(async () => { await fixture.close() })

async function ops(branchId: string, ...operations: readonly Json[]): Promise<void> {
  const response = await branches.ops(branchId, operations)
  expect(response.status, await response.clone().text()).toBe(200)
}

const move = (from: string, to: string): Json => ({ op: "move", from, to })

async function edit(branchId: string, path: string, find: string, replace: string): Promise<void> {
  const text = (await bytesOf(await branches.read(branchId, path))).toString()
  expect(text).toContain(find)
  await branches.write(branchId, path, text.replace(find, replace))
}

async function purge(entryId: string): Promise<void> {
  const purged = await branches.post(`/v2/entries/${entryId}/purge`)
  expect(purged.status, await purged.clone().text()).toBe(202)
  await processUntilIdle(fixture.engine)
  const naming = await fixture.admin.query(
    `SELECT path FROM branch_nodes WHERE base_entry_id = $1 OR $1 = ANY(origin_entry_ids)
     UNION ALL SELECT path FROM branch_checkpoint_nodes WHERE base_entry_id = $1 OR $1 = ANY(origin_entry_ids)`, [entryId],
  )
  expect(naming.rows).toEqual([])
}

type Row = { readonly path: string; readonly op: string }

async function rows(): Promise<readonly string[]> {
  const found = await fixture.admin.query<Row>(
    "SELECT path, op FROM branch_nodes UNION SELECT path, op FROM branch_checkpoint_nodes ORDER BY path, op",
  )
  return found.rows.map((row) => `${row.op} ${row.path}`)
}

async function storedBytes(): Promise<number> {
  const found = await fixture.admin.query<{ used: string }>(
    "SELECT used::text AS used FROM api_usage_counters WHERE space_id = $1 AND metric = 'storage_bytes'", [TREE_SPACE],
  )
  return Number(found.rows[0]?.used ?? 0)
}

const status = async (branchId: string, path: string): Promise<number> => (await branches.read(branchId, path)).status
const text = async (branchId: string, path: string): Promise<string> => (await bytesOf(await branches.read(branchId, path))).toString()

describe("a permanent deletion on main reaches the file wherever a branch took it", () => {
  test.each([
    ["edited, then moved", async (id: string) => { await edit(id, "/secret.md", "one", "two"); await ops(id, move("/secret.md", "/x.md")) }],
    ["moved, then edited", async (id: string) => { await ops(id, move("/secret.md", "/x.md")); await edit(id, "/x.md", "one", "two") }],
    ["edited and moved several times", async (id: string) => {
      await edit(id, "/secret.md", "one", "two"); await ops(id, move("/secret.md", "/x1.md"))
      await edit(id, "/x1.md", "two", "three"); await ops(id, move("/x1.md", "/x2.md"), move("/x2.md", "/x3.md"))
      await edit(id, "/x3.md", "three", "four")
    }],
    ["moved with its folder, then edited", async (id: string) => {
      await ops(id, { op: "mkdir", path: "/f" }, move("/secret.md", "/f/x.md"), move("/f", "/g"))
      await edit(id, "/g/x.md", "one", "two")
      await ops(id, move("/g", "/h"))
    }],
    ["moved, edited, given another mode and deleted", async (id: string) => {
      await ops(id, move("/secret.md", "/x.md")); await edit(id, "/x.md", "one", "two")
      await ops(id, { op: "chmod", path: "/x.md", mode: "755" }, { op: "delete", path: "/x.md" })
    }],
    // How many editors save: the old file goes and the new one takes its name.
    ["moved, then replaced by a new file under the same name", async (id: string) => {
      await ops(id, move("/secret.md", "/x.md"))
      await branches.write(id, "/tmp.md", "secret two")
      await ops(id, { op: "delete", path: "/x.md" }, move("/tmp.md", "/x.md"))
    }],
  ])("%s", async (_name, change) => {
    const secret = await files.write("/secret.md", "secret one")
    await files.write("/other.md", "other")
    const branch = await branches.create("work")
    await branches.write(branch.id, "/mine.md", "mine")
    await edit(branch.id, "/other.md", "other", "other, edited")
    await change(branch.id)

    await purge(secret.entry.id)

    // `/f`, `/g` and `/h` are folders the branch made; they carry nothing of the file.
    const left = (await rows()).filter((row) => !/ \/[fgh]$/u.test(row))
    expect(left.filter((row) => row !== "delete /tmp.md")).toEqual(["put /mine.md", "put /other.md"])
    expect(await text(branch.id, "/mine.md")).toBe("mine")
    expect(await text(branch.id, "/other.md")).toBe("other, edited")
  })

  test("in checkpoints, after a rollback and on a branch opened from the branch", async () => {
    const secret = await files.write("/secret.md", "secret one")
    const branch = await branches.create("work")
    await ops(branch.id, move("/secret.md", "/x.md"))
    await edit(branch.id, "/x.md", "one", "two")
    const checkpoint = await branches.checkpoint(branch.id, "c")
    await ops(branch.id, { op: "delete", path: "/x.md" })
    const rolledBack = await branches.rollback(branch.id, checkpoint.id)
    expect(rolledBack.status, await rolledBack.clone().text()).toBe(200)
    await edit(branch.id, "/x.md", "two", "three")
    const child = await branches.create("child", { from: branch.id })
    await edit(child.id, "/x.md", "three", "four")
    await branches.write(child.id, "/mine.md", "mine")

    await purge(secret.entry.id)

    expect(await rows()).toEqual(["put /mine.md"])
    expect(await status(branch.id, "/x.md")).toBe(404)
    expect(await status(child.id, "/x.md")).toBe(404)
    // The purge gave back every byte but those of the file that stays.
    expect(await storedBytes()).toBe(4)
  })

  test("copies with the bytes the edited file has on the branch go too", async () => {
    const secret = await files.write("/secret.md", "secret one")
    const branch = await branches.create("work")
    await edit(branch.id, "/secret.md", "one", "two")
    await branches.write(branch.id, "/copy.md", "secret two")
    await branches.write(branch.id, "/changed.md", "secret three")
    const child = await branches.create("child", { from: branch.id })
    await purge(secret.entry.id)
    expect(await rows()).toEqual(["put /changed.md"])
    expect(await status(child.id, "/copy.md")).toBe(404)
  })

  // Whose edit the new file is cannot be told: it goes with either.
  test.each(["/secret.md", "/b.md"])("a file written at a path that two main files had: deleted with %s", async (deleted) => {
    const entries = { "/secret.md": await files.write("/secret.md", "secret one"), "/b.md": await files.write("/b.md", "main b") }
    const branch = await branches.create("work")
    await ops(branch.id, { op: "delete", path: "/b.md" }, move("/secret.md", "/b.md"), move("/b.md", "/x.md"))
    await branches.write(branch.id, "/b.md", "a new text")

    await purge(entries[deleted as keyof typeof entries].entry.id)

    expect((await rows()).filter((row) => row.endsWith(" /b.md"))).toEqual([])
  })

  // `sed ... secret.md > tmp && mv tmp secret.md`, where the name of the new file had been in use.
  test.each([
    ["a name another main file passed through", async (id: string) => {
      await ops(id, move("/x.md", "/tmp.md"), move("/tmp.md", "/notes.md"))
      await branches.write(id, "/tmp.md", "secret two")
      await ops(id, { op: "delete", path: "/secret.md" }, move("/tmp.md", "/secret.md"))
    }, "the other file"],
    ["another main file", async (id: string) => {
      await branches.write(id, "/x.md", "secret two")
      await ops(id, { op: "delete", path: "/secret.md" }, move("/x.md", "/secret.md"))
    }, "the other file"],
    ["no name: written over another main file moved there", async (id: string) => {
      await ops(id, { op: "delete", path: "/secret.md" }, move("/x.md", "/secret.md"))
      await branches.write(id, "/secret.md", "secret two")
    }, "the other file"],
    ["a name that was a symlink for a while", async (id: string) => {
      await ops(id, move("/secret.md", "/p.md"), { op: "delete", path: "/p.md" }, { op: "symlink", path: "/p.md", target: "/x.md" }, { op: "delete", path: "/p.md" })
      await branches.write(id, "/p.md", "secret two")
    }, "the other file"],
  ])("an edit saved through %s; the other main file stays on main", async (_name, change, other) => {
    const secret = await files.write("/secret.md", "secret one")
    await files.write("/x.md", other)
    const branch = await branches.create("work")
    await change(branch.id)
    const checkpoint = await branches.checkpoint(branch.id, "c")

    await purge(secret.entry.id)

    const kept = await fixture.admin.query<{ sha256: string }>(
      "SELECT sha256 FROM branch_nodes WHERE kind = 'file' AND op = 'put' UNION ALL SELECT sha256 FROM branch_checkpoint_nodes WHERE kind = 'file' AND op = 'put'",
    )
    const unedited = createHash("sha256").update(other).digest("hex")
    expect(kept.rows.every((row) => row.sha256 === unedited)).toBe(true)
    expect((await branches.rollback(branch.id, checkpoint.id)).status).toBe(200)
    await branches.write(branch.id, "/mine.md", "mine")
    const merged = await branches.merge(branch.id, { message: "merge" })
    expect(merged.status, await merged.clone().text()).toBe(200)
    // On main once: where it was, or where the branch had moved it.
    const found = await Promise.all(["/x.md", "/notes.md"].map(async (path) => (await files.get(path)).status))
    expect(found.sort()).toEqual([200, 404])
    expect((await files.get("/secret.md")).status).toBe(404)
  })

  test("an edit saved in the place of an empty main file, emptied and written again", async () => {
    const secret = await files.write("/secret.md", "secret one")
    await files.write("/e.md", "")
    const branch = await branches.create("work")
    await branches.write(branch.id, "/e.md", "secret two")
    await ops(branch.id, { op: "delete", path: "/secret.md" }, move("/e.md", "/secret.md"))
    await branches.write(branch.id, "/secret.md", "")
    await ops(branch.id, move("/secret.md", "/s2.md"))
    await branches.write(branch.id, "/s2.md", "secret two")
    await purge(secret.entry.id)
    expect(await status(branch.id, "/s2.md")).toBe(404)
  })

  test("bytes of a purge that stops after erasing the branches are deleted later", async () => {
    const secret = await files.write("/secret.md", "secret one")
    const branch = await branches.create("work")
    await edit(branch.id, "/secret.md", "one", "two")
    const stored = (await fixture.admin.query<{ l0_path: string | null; object_ref: string | null }>(
      "SELECT l0_path, object_ref FROM branch_nodes WHERE path = '/secret.md'",
    )).rows
    const tenant = (await fixture.admin.query<{ tenant: string }>("SELECT tenant FROM entries WHERE id = $1", [secret.entry.id])).rows[0]?.tenant ?? ""
    await eraseEntryFromBranches(fixture.engine, tenant, secret.entry.id, "purge-test:")
    expect((await fixture.admin.query("SELECT l0_path, object_ref FROM branch_released_blobs")).rows).toEqual(stored)
    const key = stored[0]?.l0_path ?? ""
    expect((await fixture.engine.l0.getBytes(key)).toString()).toBe("secret two")
    await sweepExpiredBranches(fixture.engine)
    await expect(fixture.engine.l0.getBytes(key)).rejects.toThrow()
    expect((await fixture.admin.query("SELECT 1 FROM branch_released_blobs")).rows).toEqual([])
  })

  test("a path keeps no trace of the file that passed through it: a later deletion of the path's own file reaches it", async () => {
    const secret = await files.write("/secret.md", "secret one")
    const b = await files.write("/b.md", "main b")
    const branch = await branches.create("work")
    await ops(branch.id, { op: "delete", path: "/b.md" }, move("/secret.md", "/b.md"), move("/b.md", "/x.md"))
    await purge(secret.entry.id)
    await branches.write(branch.id, "/b.md", "main b, edited")
    await purge(b.entry.id)
    expect(await rows()).toEqual([])
  })
})

describe("what a permanent deletion leaves on a branch", () => {
  test("a file moved to the place of another main file goes, and the branch shows that file again", async () => {
    const secret = await files.write("/secret.md", "secret one")
    await files.write("/b.md", "main b")
    const branch = await branches.create("work")
    await ops(branch.id, { op: "delete", path: "/b.md" }, move("/secret.md", "/b.md"))
    await edit(branch.id, "/b.md", "one", "two")

    await purge(secret.entry.id)

    expect(await rows()).toEqual([])
    expect(await text(branch.id, "/b.md")).toBe("main b")
    expect(await storedBytes()).toBe("main b".length)
  })

  test("two files that changed places: a merge after the deletion does not take the other file from main", async () => {
    const secret = await files.write("/secret.md", "secret one")
    await files.write("/b.md", "main b")
    const branch = await branches.create("work")
    await ops(branch.id, move("/secret.md", "/tmp.md"), move("/b.md", "/secret.md"), move("/tmp.md", "/b.md"))
    await edit(branch.id, "/b.md", "one", "two")
    await branches.write(branch.id, "/mine.md", "mine")

    await purge(secret.entry.id)

    const merged = await branches.merge(branch.id, { message: "merge" })
    expect(merged.status, await merged.clone().text()).toBe(200)
    expect((await mainBytes(files, "/b.md")).toString()).toBe("main b")
    expect((await mainBytes(files, "/mine.md")).toString()).toBe("mine")
    // The other file stays where the branch had put it too.
    expect((await mainBytes(files, "/secret.md")).toString()).toBe("main b")
  })

  test("files with the bytes of an edit, on another branch or moved from another main file", async () => {
    const secret = await files.write("/secret.md", "secret one")
    await files.write("/licence.md", "common text")
    await files.write("/b.md", "main b")
    const branch = await branches.create("work")
    await branches.write(branch.id, "/secret.md", "common text")
    await ops(branch.id, move("/licence.md", "/l.md"))
    await branches.write(branch.id, "/b.md", "common text")
    const second = await branches.create("second")
    await branches.write(second.id, "/todo.md", "common text")
    await branches.write(second.id, "/secret.md", "")
    await branches.write(second.id, "/empty.md", "")

    await purge(secret.entry.id)

    expect(new Set(await rows())).toEqual(new Set(["delete /licence.md", "put /b.md", "put /empty.md", "put /l.md", "put /todo.md"]))
  })

  describe("another main file that was at the path of the purged one", () => {
    const X = "the other file"
    test.each([
      ["moved there", "/secret.md", async (id: string) => { await ops(id, { op: "delete", path: "/secret.md" }, move("/x.md", "/secret.md")) }],
      ["moved through it", "/q.md", async (id: string) => { await ops(id, { op: "delete", path: "/secret.md" }, move("/x.md", "/secret.md"), move("/secret.md", "/q.md")) }],
      ["moved to where the purged file had been moved, and edited", "/p.md", async (id: string) => {
        await ops(id, move("/secret.md", "/p.md"), { op: "delete", path: "/p.md" }, move("/x.md", "/p.md")); await edit(id, "/p.md", "file", "file, edited")
      }],
      ["moved there and back, and edited", "/x.md", async (id: string) => {
        await ops(id, { op: "delete", path: "/secret.md" }, move("/x.md", "/secret.md"), move("/secret.md", "/x.md")); await edit(id, "/x.md", "file", "file, edited")
      }],
    ])("%s: it stays, and a merge brings it to main", async (name, path, change) => {
      const secret = await files.write("/secret.md", "secret one")
      await files.write("/x.md", X)
      const branch = await branches.create("work")
      await change(branch.id)
      const expected = name.endsWith("edited") ? "the other file, edited" : X

      await purge(secret.entry.id)

      expect(await text(branch.id, path)).toBe(expected)
      const merged = await branches.merge(branch.id, { message: "merge" })
      expect(merged.status, await merged.clone().text()).toBe(200)
      expect((await mainBytes(files, path)).toString()).toBe(expected)
    })
  })

  describe("another main file that was moved to its path and edited there: the edit goes, a merge leaves main's file", () => {
    const arrive = [{ op: "delete", path: "/secret.md" }, move("/x.md", "/secret.md")] as const
    test.each([
      ["another file took its name", 409, async (id: string) => {
        await ops(id, ...arrive, move("/y.md", "/x.md")); await edit(id, "/secret.md", "file x", "file x, edited")
      }],
      ["a folder took its name", 409, async (id: string) => {
        await ops(id, ...arrive, { op: "mkdir", path: "/x.md" }); await branches.write(id, "/x.md/i.md", "inner")
        await edit(id, "/secret.md", "file x", "file x, edited")
      }],
      ["a new file has a name it passed through", 200, async (id: string) => {
        await ops(id, move("/x.md", "/tmp.md"), { op: "delete", path: "/secret.md" }, move("/tmp.md", "/secret.md"))
        await edit(id, "/secret.md", "file x", "file x, edited")
        await branches.write(id, "/tmp.md", "a note")
      }],
      ["another edited file that was at its place moved on", 200, async (id: string) => {
        await ops(id, ...arrive, move("/y.md", "/x.md")); await edit(id, "/secret.md", "file x", "file x, edited")
        await edit(id, "/x.md", "file y", "file y, edited"); await ops(id, move("/x.md", "/z.md"))
      }],
    ])("%s", async (_name, expected, change) => {
      const secret = await files.write("/secret.md", "secret one")
      await files.write("/x.md", "file x")
      await files.write("/y.md", "file y")
      const branch = await branches.create("work")
      await change(branch.id)

      await purge(secret.entry.id)

      const merged = await branches.merge(branch.id, { message: "merge" })
      expect(merged.status, await merged.clone().text()).toBe(expected)
      expect((await mainBytes(files, "/x.md")).toString()).toBe("file x")
    })
  })

  test.each([
    ["an empty file, as the other one once was", "", false, 200],
    ["a file with an old version of the other one", "TODO", false, 200],
    ["an empty file, and another file took the name", "", true, 409],
  ])("%s does not stand in for the main file whose edit went", async (_name, before, taken, expected) => {
    const secret = await files.write("/secret.md", "secret one")
    await files.write("/x.md", before)
    await files.write("/x.md", "file x")
    await files.write("/y.md", "file y")
    const branch = await branches.create("work")
    await branches.write(branch.id, "/keep", before)
    await ops(branch.id, { op: "delete", path: "/secret.md" }, move("/x.md", "/secret.md"), ...(taken ? [move("/y.md", "/x.md")] : []))
    await edit(branch.id, "/secret.md", "file x", "file x, edited")

    await purge(secret.entry.id)

    const merged = await branches.merge(branch.id, { message: "merge" })
    expect(merged.status, await merged.clone().text()).toBe(expected)
    expect((await mainBytes(files, "/x.md")).toString()).toBe("file x")
  })

  test("a folder and a symlink that were at its path and moved on", async () => {
    const secret = await files.write("/secret", "secret one")
    const branch = await branches.create("work")
    await ops(branch.id, { op: "delete", path: "/secret" }, { op: "symlink", path: "/secret", target: "/t.md" }, move("/secret", "/link"),
      { op: "mkdir", path: "/secret" }, move("/secret", "/dir"))
    await purge(secret.entry.id)
    expect(await rows()).toEqual(["put /dir", "put /link"])
  })

  test("a folder at its path, with what the branch put in it", async () => {
    const secret = await files.write("/secret", "secret one")
    const branch = await branches.create("work")
    await ops(branch.id, { op: "delete", path: "/secret" }, { op: "mkdir", path: "/secret" })
    await branches.write(branch.id, "/secret/mine.md", "mine")
    await purge(secret.entry.id)
    expect(await rows()).toEqual(["put /secret", "put /secret/mine.md"])
  })

  test("a deletion of another main file, at a place the purged file passed through", async () => {
    const secret = await files.write("/secret.md", "secret one")
    await files.write("/b.md", "main b")
    const branch = await branches.create("work")
    await ops(branch.id, { op: "delete", path: "/b.md" }, move("/secret.md", "/b.md"), move("/b.md", "/x.md"))
    await edit(branch.id, "/x.md", "one", "two")

    await purge(secret.entry.id)

    expect(await rows()).toEqual(["delete /b.md"])
    expect(await status(branch.id, "/b.md")).toBe(404)
  })

  test("a merge of a moved and edited file works as before, and the merged file is a file of its own", async () => {
    const secret = await files.write("/secret.md", "secret one")
    const branch = await branches.create("work")
    await edit(branch.id, "/secret.md", "one", "two")
    await ops(branch.id, move("/secret.md", "/x.md"))
    const merged = await branches.merge(branch.id, { message: "merge" })
    const body = await merged.json() as { readonly merged_items: readonly Json[] }
    expect(merged.status, JSON.stringify(body)).toBe(200)
    expect(body.merged_items.map((item) => `${String(item["op"])} ${String(item["path"])}`).sort()).toEqual(["create /x.md", "delete /secret.md"])
    await purge(secret.entry.id)
    expect((await mainBytes(files, "/x.md")).toString()).toBe("secret two")
  })
})
