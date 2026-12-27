/** Importing a changed file again: over the import's own version only, with the key of a person or of an agent. */
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { Past, review, scan, stateFolder } from "../src/agents/index.js";
import { agentsCommand } from "../src/agents/command.js";
import type { SpaceSource } from "../src/agents/space.js";
import { digestOf, type Plan, type PlanItem, type Source } from "../src/plan.js";
import { applyPlan, type Target, undoImport } from "../src/run.js";
import { StateLog, type StateRecord } from "../src/state.js";
import { apiError, engine } from "./agents-engine.js";
import { homeWith, put, removeFolders } from "./agents-home.js";

const folders: string[] = [];
function folder(): string {
  const made = mkdtempSync(join(tmpdir(), "mirabase-migrate-again-"));
  folders.push(made);
  return made;
}
afterEach(() => {
  for (const made of folders.splice(0)) rmSync(made, { recursive: true, force: true });
  removeFolders();
  vi.restoreAllMocks();
});

const quick = { sleep: async () => undefined };
const PATH = "/imports/notes/a.md";
const fileItem = (text: string, path = PATH): PlanItem => ({ type: "file", key: `generic:file:${path}`, digest: digestOf(text), path, text, sourceId: path.split("/").at(-1) as string });
const planOf = (items: PlanItem[], source: Source = "generic"): Plan => ({ source, read: items.length, items, skipped: [], notes: [] });

function setUp(kind: Parameters<ReturnType<typeof engine>["as"]>[0] = "agent") {
  const mirabase = engine();
  mirabase.as(kind);
  const file = join(folder(), "state.json");
  const log = () => StateLog.open(file, { source: "generic", destination: { api: "https://mirabase.test", placement: "default" } });
  const run = (...items: PlanItem[]) => applyPlan(mirabase.target, planOf(items), { ...quick, state: log() });
  const undo = () => {
    const state = StateLog.read(file);
    return undoImport(mirabase.target, state.records(), { ...quick, onUndone: (key) => state.appendUndone(key) });
  };
  /** Makes the log one of 0.12.0, which did not name the version of a file. */
  const forgetVersions = () => writeFileSync(file, readFileSync(file, "utf8").replace(/,"v":"[^"]*"/gu, ""));
  return { mirabase, run, undo, log, forgetVersions };
}

describe.each(["person", "agent", "proposing agent"] as const)("a changed file, with the key of a %s", (kind) => {
  it("is written over the import's own version, as often as it changes", async () => {
    const { mirabase, run } = setUp(kind);
    for (const [index, text] of ["one", "two", "three", "two"].entries()) {
      expect(await run(fileItem(text))).toMatchObject(index === 0 ? { written: 1, failed: [], leftOut: [] } : { failed: [], leftOut: [], alreadyDone: 0 });
      expect(mirabase.fileAt(PATH)).toBe(text);
    }
    expect(mirabase.files).toHaveLength(1);
    expect(mirabase.files[0]?.versions).toHaveLength(4);
  });

  it("is written over the import's own version when the log is one of 0.12.0", async () => {
    const { mirabase, run, forgetVersions, log } = setUp(kind);
    await run(fileItem("one"));
    forgetVersions();
    expect(log().recordOf(fileItem("one"))?.v).toBeUndefined();
    expect(await run(fileItem("two"))).toMatchObject({ failed: [], leftOut: [] });
    expect(mirabase.fileAt(PATH)).toBe("two");
  });

  it.each([false, true])("is kept as somebody changed it in Mirabase, and said again each time (log of 0.12.0: %s)", async (old) => {
    const { mirabase, run, forgetVersions } = setUp(kind);
    await run(fileItem("one"));
    if (old) forgetVersions();
    mirabase.person.write(PATH, "one, and what a colleague added");
    for (let time = 0; time < 2; time += 1) {
      const report = await run(fileItem("two"), fileItem("new", "/imports/notes/b.md"));
      expect(report).toMatchObject({ updated: 0, failed: [], leftOut: [{ reason: "changed_in_mirabase", count: 1 }], kept: [{ path: PATH, reason: "changed_in_mirabase" }] });
      expect(report.stopped).toBeUndefined();
      expect(mirabase.fileAt(PATH)).toBe("one, and what a colleague added");
      expect(mirabase.fileAt("/imports/notes/b.md")).toBe("new");
    }
  });

  it("is no conflict when somebody made the same change in Mirabase", async () => {
    const { mirabase, run, undo } = setUp(kind);
    await run(fileItem("one"));
    mirabase.person.write(PATH, "two");
    expect(await run(fileItem("two"))).toMatchObject({ alreadyDone: 1, failed: [], leftOut: [] });
    // The next change of the source goes over it, and undo leaves it.
    expect(await run(fileItem("three"))).toMatchObject({ written: 1, failed: [], leftOut: [] });
    expect(await undo()).toMatchObject({ deleted: 0, keptPreexisting: 1 });
    expect(mirabase.fileAt(PATH)).toBe("three");
  });

  it("stays where somebody moved it, and no second file is made", async () => {
    const { mirabase, run } = setUp(kind);
    await run(fileItem("one"));
    (mirabase.files[0] as { path: string }).path = "/projects/a.md";
    expect(await run(fileItem("two"))).toMatchObject({ failed: [], kept: [{ path: PATH, reason: "moved_in_mirabase", movedTo: "/projects/a.md" }] });
    expect(mirabase.files.map((file) => file.path)).toEqual(["/projects/a.md"]);
  });

  it("is made again when it was deleted in Mirabase", async () => {
    const { mirabase, run } = setUp(kind);
    await run(fileItem("one"));
    (mirabase.files[0] as { trashed: boolean }).trashed = true;
    expect(await run(fileItem("two"))).toMatchObject({ written: 1, failed: [], leftOut: [] });
    expect(mirabase.fileAt(PATH)).toBe("two");
    expect(await run(fileItem("three"))).toMatchObject({ written: 1, failed: [], leftOut: [] });
  });

  it("is taken back by undo, except when somebody changed it since", async () => {
    const { mirabase, run, undo } = setUp(kind);
    const other = "/imports/notes/b.md";
    await run(fileItem("one"), fileItem("one", other));
    await run(fileItem("two"), fileItem("two", other));
    mirabase.person.write(other, "mine now");
    expect(await undo()).toMatchObject({ deleted: 1, failed: [], keptChanged: ["b.md"] });
    expect(mirabase.fileAt(PATH)).toBeUndefined();
    expect(mirabase.fileAt(other)).toBe("mine now");
    // The log still knows the file, so an import after the undo does not write over it either.
    expect(await run(fileItem("three", other))).toMatchObject({ kept: [{ path: other, reason: "changed_in_mirabase" }] });
  });

  it("is taken back by undo from a log of 0.12.0 too, except when somebody changed it since", async () => {
    const { mirabase, run, undo, forgetVersions } = setUp(kind);
    const other = "/imports/notes/b.md";
    await run(fileItem("one"), fileItem("one", other));
    forgetVersions();
    mirabase.person.write(other, "mine now");
    expect(await undo()).toMatchObject({ deleted: 1, failed: [], keptChanged: ["b.md"] });
    expect(mirabase.fileAt(PATH)).toBeUndefined();
    expect(mirabase.fileAt(other)).toBe("mine now");
  });

  it("is not written, read or recorded again when neither side changed", async () => {
    const { mirabase, run, log } = setUp(kind);
    await run(fileItem("one"));
    const size = log().recordCount(fileItem("one"));
    mirabase.calls.length = 0;
    expect(await run(fileItem("one"))).toMatchObject({ written: 0, updated: 0, alreadyDone: 1, failed: [], leftOut: [] });
    expect(mirabase.calls).toEqual([]);
    expect(log().recordCount(fileItem("one"))).toBe(size);
  });

  it("sends the same request again after a lost answer, and does not take its own write for somebody else's", async () => {
    const { mirabase, run } = setUp(kind);
    await run(fileItem("one"));
    const write = mirabase.target.files.write;
    let lost = false;
    mirabase.target.files.write = async (...args) => {
      const answer = await write(...args);
      if (lost) return answer;
      lost = true;
      throw new Error("socket hang up");
    };
    expect(await run(fileItem("two"))).toMatchObject({ written: 1, failed: [], leftOut: [] });
    expect(mirabase.files[0]?.versions).toHaveLength(2);
  });
});

describe("a file that is in Mirabase before the first import", () => {
  it("is not written over with an agent's key, and one with the same contents is no conflict", async () => {
    const { mirabase, run, undo } = setUp("agent");
    mirabase.person.write(PATH, "what a colleague wrote");
    mirabase.person.write("/imports/notes/b.md", "same");
    expect(await run(fileItem("one"), fileItem("same", "/imports/notes/b.md"))).toMatchObject({ alreadyDone: 1, failed: [], kept: [{ path: PATH, reason: "file_exists" }] });
    expect(mirabase.fileAt(PATH)).toBe("what a colleague wrote");
    expect(await undo()).toMatchObject({ deleted: 0, keptPreexisting: 1 });
  });
});

describe("a log of 0.12.0, with an agent's key", () => {
  it("undo takes back a file that a person's key imported, in the Space of the record", async () => {
    const { mirabase, log, undo, forgetVersions } = setUp("person");
    const pinned: string[] = [];
    const { read } = mirabase.target.files;
    const inSpace: Target = { ...mirabase.target };
    Object.assign(mirabase.target, { space: (id: string) => (pinned.push(id), inSpace) });
    await applyPlan(mirabase.target, planOf([fileItem("one")]), { ...quick, state: log(), space: "spc_team" });
    forgetVersions();
    // The path is not in the default Space.
    Object.assign(mirabase.target, { files: { ...mirabase.target.files, read: async () => Promise.reject(apiError(404, "not_found")) } });
    Object.assign(inSpace, { files: { ...inSpace.files, read } });
    // Somebody else than this agent wrote the latest version, so the engine wants to know which one is meant.
    for (const file of mirabase.files) file.by = "person";
    mirabase.as("agent");
    pinned.length = 0;
    expect(await undo()).toMatchObject({ deleted: 1, failed: [] });
    expect(pinned).toEqual(["spc_team"]);
    expect(mirabase.fileAt(PATH)).toBeUndefined();
  });

  it("does not say that a file was changed when the key cannot read it", async () => {
    const { mirabase, run, undo, forgetVersions } = setUp("agent");
    await run(fileItem("one"));
    forgetVersions();
    for (const file of mirabase.files) file.by = "person";
    mirabase.target.files.read = async () => Promise.reject(apiError(403, "insufficient_permissions"));
    const report = await run(fileItem("two"));
    expect(report).toMatchObject({ written: 0, leftOut: [], failed: [{ status: 428, code: "precondition_required" }] });
    expect(report.kept).toBeUndefined();
    const undone = await undo();
    expect(undone).toMatchObject({ deleted: 0, failed: [{ key: `generic:file:${PATH}` }] });
    expect(undone.keptChanged).toBeUndefined();
    expect(mirabase.fileAt(PATH)).toBe("one");
  });
});

describe("an agent that has to propose changes to other people's files", () => {
  it("fails that file only, says why, and goes on", async () => {
    const { mirabase, run, undo } = setUp("proposing agent");
    const theirs = Array.from({ length: 6 }, (_, index) => `/imports/notes/${String(index)}.md`);
    for (const path of theirs) mirabase.person.write(path, "theirs");
    const report = await run(...theirs.map((path) => fileItem("one", path)), fileItem("one"));
    expect(report).toMatchObject({ written: 1, notAttempted: 0 });
    expect(report.stopped).toBeUndefined();
    expect(report.failed).toHaveLength(6);
    expect(report.failed[0]).toMatchObject({ code: "proposal_required", message: expect.stringContaining("was kept") });
    expect(theirs.map(mirabase.fileAt)).toEqual(theirs.map(() => "theirs"));
    // A file another key imported: undo cannot take it back either, and goes on with the rest.
    const own = mirabase.files.find((file) => file.path === PATH) as { owner: string };
    own.owner = "person";
    expect(await undo()).toMatchObject({ deleted: 0, failed: [{ message: expect.stringContaining("was kept") }] });
  });
});

it("a memory, with a key that can only propose changes, stops the import and says what helps", async () => {
  const { mirabase, run } = setUp("proposing agent");
  const memory: PlanItem = { type: "memory", key: "generic:m", digest: digestOf("Two spaces"), text: "Two spaces", memoryKind: "fact" };
  const report = await run(memory, fileItem("one"));
  expect(report).toMatchObject({ written: 0, notAttempted: 1, stoppedBy: "not_allowed", stopped: expect.stringContaining("can only propose changes to memories") });
  expect(mirabase.current()).toEqual([]);
});

it("a text that shrank into a memory says so when the old text could not go to the trash", async () => {
  const { mirabase, log } = setUp("agent");
  const removed: unknown[] = [];
  const target: Target = {
    ...mirabase.target,
    entries: {
      ...mirabase.target.entries,
      ingest: async () => ({ entry_id: "ent_text", version_id: "ver_text" }),
      delete: async (...args) => {
        removed.push(args);
        throw apiError(412, "precondition_failed");
      },
    },
  };
  const text: PlanItem = { type: "text", key: "generic:1", digest: digestOf("long"), text: "long", title: "Long" };
  const short: PlanItem = { type: "memory", key: "generic:1", digest: digestOf("short"), text: "short", memoryKind: "fact" };
  await applyPlan(target, planOf([text]), { ...quick, state: log() });
  const report = await applyPlan(target, planOf([short]), { ...quick, state: log() });
  expect(removed).toEqual([["ent_text", { ifMatch: "ver_text" }]]);
  expect(report.notes.join()).toContain("except 1 that could not be and is still in Mirabase");
});

describe("the built command, over HTTP", () => {
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

  it.each(["markdown", "generic"])("%s: names the file it kept, and sends If-Match", async (source) => {
    const mirabase = engine();
    mirabase.as("agent");
    const { target } = mirabase;
    const conditions: (string | undefined)[] = [];
    const server = createServer((request, response) => {
      const parts: Buffer[] = [];
      request.on("data", (part: Buffer) => parts.push(part));
      request.on("end", () => {
        const url = new URL(request.url ?? "", "http://127.0.0.1");
        const path = url.searchParams.get("path") ?? "";
        const json = (status: number, value: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
        const ifMatch = request.headers["if-match"]?.replaceAll('"', "");
        const answer = async () => {
          if (url.pathname === "/v2/spaces/default") return json(200, { id: "spc_default", name: "Default", is_default: true });
          if (url.pathname.startsWith("/v2/entries/")) return json(200, await target.entries.get?.(url.pathname.slice(12)));
          if (!url.pathname.endsWith("/files")) return json(404, { error: { code: "not_found", message: "no route" } });
          if (request.method === "PUT") {
            conditions.push(ifMatch);
            return json(200, await target.files.write(path, Buffer.concat(parts).toString("utf8"), { idempotencyKey: request.headers["idempotency-key"] as string, ...(ifMatch === undefined ? {} : { ifMatch }) }));
          }
          const { bytes, stat } = (await target.files.read?.(path)) as { bytes: Uint8Array; stat: { entryId: string; versionId: string } };
          return response.writeHead(200, { "content-type": "text/plain", etag: `"${stat.versionId}"`, "mirabase-entry-id": stat.entryId, "mirabase-version-id": stat.versionId }).end(bytes);
        };
        answer().catch((error: { status?: number; code?: string; message: string }) => json(error.status ?? 500, { error: { code: error.code ?? "internal", message: error.message } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const notes = join(folder(), "Notes");
      mkdirSync(notes);
      const run = (...args: string[]) =>
        new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
          const env = { PATH: process.env.PATH ?? "", MIRABASE_API_KEY: "mb_test_local_only", MIRABASE_API_URL: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}` };
          execFile(process.execPath, [cli, ...args], { encoding: "utf8", env, timeout: 10_000 }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : 1, stdout, stderr }));
        });
      writeFileSync(join(notes, "a.md"), "# One\n");
      expect(await run(source, notes, "--apply")).toMatchObject({ code: 0, stdout: expect.stringContaining("written 1") });
      const path = mirabase.files[0]?.path as string;
      const version = mirabase.files[0]?.versions[0]?.id;
      writeFileSync(join(notes, "a.md"), "# Two\n");
      expect(await run(source, notes, "--apply")).toMatchObject({ code: 0, stdout: expect.stringContaining("written 1") });
      expect(conditions).toEqual([undefined, version]);
      expect(mirabase.fileAt(path)).toBe("# Two\n");

      mirabase.person.write(path, "# Theirs\n");
      writeFileSync(join(notes, "a.md"), "# Three\n");
      const kept = await run(source, notes, "--apply");
      expect(kept.code).toBe(0);
      expect(kept.stdout).toContain("written 0");
      expect(kept.stdout).toContain("Left out now: files changed in Mirabase since the last import (kept unchanged): 1");
      expect(kept.stdout).toContain(`Kept: ${path}: changed in Mirabase since the last import`);
      expect(mirabase.fileAt(path)).toBe("# Theirs\n");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("agents", () => {
  const NOTE = ".codex/memories/extensions/ad_hoc/notes/release.md";
  const steps = (last: string) => `1. Build\n2. Tag\n3. ${last}\n`;
  function computerWith() {
    const computer = homeWith({ [NOTE]: steps("Publish"), ".codex/AGENTS.md": "- Two spaces, no tabs" });
    const mirabase = engine();
    mirabase.as("agent");
    const spaces = [
      { id: "col_team", name: "Team", is_default: false, access_role: "editor", external_id: "team" },
      { id: "col_me", name: "Me", is_default: true, access_role: "owner", external_id: "user-42" },
    ];
    const source: SpaceSource = {
      whoami: async () => ({ principal: { kind: "agent" }, effective_capabilities: ["knowledge:read", "knowledge:write", "memory:confirm"] }),
      spaces: { list: async function* () { yield* spaces; }, members: { list: async function* () { yield {}; } } },
    };
    const pinned: string[] = [];
    const target = { ...mirabase.target, ...source, space: (id: string) => (pinned.push(id), mirabase.target) } as Target & SpaceSource;
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    const run = async (positional: string[], switches: string[], space?: string) => {
      lines.length = 0;
      const code = await agentsCommand(
        { positional, switches: new Set(switches), values: new Map(space === undefined ? [] : [["--space", space]]) },
        { api: "https://mirabase.test", origin: "https://mirabase.test", usage: (message) => new Error(message), connect: async () => target, beforeWriting: () => undefined, progress: () => () => undefined, signal: new AbortController().signal, computer },
      );
      return { code, text: lines.join("\n") };
    };
    return { computer, mirabase, run, pinned };
  }

  it("a longer text that changed is written again with an agent's key, and undo puts the earlier one back", async () => {
    const { computer, mirabase, run } = computerWith();
    expect((await run([], ["--apply"], "col_me")).code).toBe(0);
    expect(mirabase.currentFiles()).toEqual([steps("Publish")]);
    put(computer.home, { [NOTE]: steps("Announce") });
    expect(await run([], ["--apply"], "col_me")).toMatchObject({ code: 0, text: expect.stringContaining("1 already there, 0 failed") });
    expect(mirabase.currentFiles()).toEqual([steps("Announce")]);
    expect(await run(["undo"], ["--apply"], "col_me")).toMatchObject({ code: 0, text: expect.stringContaining("1 item with the earlier text") });
    expect(mirabase.currentFiles()).toEqual([steps("Publish")]);
  });

  it("a longer text somebody changes between the look and the write is kept, and named", async () => {
    const { computer, mirabase, run } = computerWith();
    await run([], ["--apply"], "col_me");
    const path = mirabase.files[0]?.path as string;
    put(computer.home, { [NOTE]: steps("Announce") });
    let done = false;
    mirabase.refuse((method) => {
      if (method !== "files.write" || done) return;
      done = true;
      mirabase.person.write(path, "theirs");
    });
    expect((await run([], ["--apply"], "col_me")).text).toContain(`Kept: ${path}: changed in Mirabase since the last import`);
    expect(mirabase.fileAt(path)).toBe("theirs");
  });

  it("does not advise to try again with a key that can only propose changes", async () => {
    const { mirabase, run } = computerWith();
    mirabase.as("proposing agent");
    const { code, text } = await run([], ["--apply"], "col_me");
    expect(code).toBe(1);
    expect(text).toContain("Stopped early: This agent key can only propose changes to memories");
    expect(text).not.toContain("Run the same command again");
    mirabase.as("agent");
    await run([], ["--apply"], "col_me");
    mirabase.as("proposing agent");
    for (const file of mirabase.files) (file as { owner: string }).owner = "person";
    const undone = await run(["undo"], ["--apply"], "col_me");
    expect(undone.code).toBe(1);
    expect(undone.text).toContain("Failed: This agent key can only modify files it created");
    expect(undone.text).not.toContain("Run the same command again");
    expect(mirabase.currentFiles()).toEqual([steps("Publish")]);
  });

  it("takes ext: names for --space, as the other sources do, and keeps one log for the Space", async () => {
    const { computer, mirabase, run, pinned } = computerWith();
    const first = await run([], ["--apply", "--json"], "ext:user-42");
    expect(first.code).toBe(0);
    expect(JSON.parse(first.text).space.id).toBe("col_me");
    expect(new Set(pinned)).toEqual(new Set(["col_me"]));
    // By its name or its id, with a key or without: it is the same Space.
    for (const name of ["ext:user-42", "col_me"]) {
      expect((await run([], ["--text"], name)).text).toContain("0 new, 0 changed, 2 already imported");
      expect((await run([], ["--apply"], name)).text).toContain("0 new, 0 changed, 2 already there");
      expect((await run(["undo"], [], name)).text).toContain("2 items would be removed");
    }
    expect(Past.found(stateFolder(computer), "https://mirabase.test")).toHaveLength(1);
    expect((await run(["undo"], ["--apply"], "ext:user-42")).text).toContain("Taken back: 2 items removed");
    expect(mirabase.current()).toEqual([]);
    expect(mirabase.currentFiles()).toEqual([]);
  });

  it("says so when an ext: name reaches no Space, or is not known without a key", async () => {
    const { run } = computerWith();
    await expect(run([], ["--apply"], "ext:nobody")).rejects.toThrow("This key does not reach the Space ext:nobody.");
    await run([], ["--apply"], "col_me");
    expect((await run([], ["--text"], "ext:user-42")).text).toContain("cannot identify the Space without a key");
    await expect(run(["undo"], [], "ext:user-42")).rejects.toThrow("cannot identify the Space without a key");
    expect((await run(["undo"], ["--apply"], "ext:user-42")).text).toContain("Taken back: 2 items removed");
  });

  it("does not take the name of the Space for something that was imported", async () => {
    const { computer, run } = computerWith();
    await run([], ["--apply"], "ext:user-42");
    const past = Past.named(stateFolder(computer), "https://mirabase.test", "ext:user-42") as Past;
    expect([...past.items()].map((record: StateRecord) => record.t).sort()).toEqual(["file", "memory"]);
    expect(review(await scan(computer), past).texts.map((text) => text.state)).toEqual(["known"]);
  });
});
