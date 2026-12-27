import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { Past } from "../src/agents/past.js";
import { StateLog, type StateRecord, writeState } from "../src/index.js";

/** The bytes the disk still takes. A write past it stores what fits and fails, as a full disk does. */
const disk = vi.hoisted(() => ({ room: Number.POSITIVE_INFINITY }));

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const limited =
    (write: typeof fs.appendFileSync): typeof fs.appendFileSync =>
    (path, data, options) => {
      const bytes = Buffer.from(data as string);
      if (bytes.length <= disk.room) {
        disk.room -= bytes.length;
        return write(path, bytes, options);
      }
      write(path, bytes.subarray(0, disk.room), options);
      disk.room = 0;
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    };
  const linkSync: typeof fs.linkSync = (from, to) => {
    if (links.refused) throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" });
    fs.linkSync(from, to);
  };
  const renameSync: typeof fs.renameSync = (from, to) => {
    const { target, run } = beforeRename;
    if (run !== undefined && to === target) {
      beforeRename.run = undefined;
      run();
    }
    fs.renameSync(from, to);
  };
  const fsyncSync: typeof fs.fsyncSync = (fd) => {
    fs.fsyncSync(fd);
    afterSync.shift()?.();
  };
  return { ...fs, fsyncSync, linkSync, renameSync, appendFileSync: limited(fs.appendFileSync), writeFileSync: limited(fs.writeFileSync) };
});

const header = { source: "mem0", destination: { api: "https://api.mirabase.io", placement: "default" } };
const record = (k: string): StateRecord => ({ k, d: "1111111111111111", t: "memory", sp: "", id: `mem_${k}`, o: "Zoë" });
const keys = (log: StateLog) => [...log.records()].map((item) => item.k);

/** File systems without hard links refuse them, as exFAT does. */
const links = vi.hoisted(() => ({ refused: false }));

/** What another process does in the last moment before `target` is put into place. */
const beforeRename = vi.hoisted((): { target: string; run: (() => void) | undefined } => ({ target: "", run: undefined }));

/** What another process does after each file this one saves to disk, in order. */
const afterSync = vi.hoisted((): (() => void)[] => []);

describe("a state file on a full disk, or cut off by a power loss", () => {
  let folder = "";
  let file = "";
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "mirabase-migrate-damage-"));
    file = join(folder, "state");
  });
  afterEach(() => {
    disk.room = Number.POSITIVE_INFINITY;
    links.refused = false;
    beforeRename.run = undefined;
    afterSync.length = 0;
    rmSync(folder, { recursive: true, force: true });
  });

  test("a record that did not fit leaves the file as it was, and the import goes on when there is room", () => {
    const log = StateLog.open(file, header);
    log.record(record("a"));
    const before = readFileSync(file, "utf8");
    disk.room = 20;
    expect(() => log.record(record("b"))).toThrow("ENOSPC");
    expect(() => log.appendUndone("a")).toThrow("ENOSPC");
    disk.room = Number.POSITIVE_INFINITY;
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(keys(log)).toEqual(["a"]);
    log.record(record("b"));
    expect(keys(StateLog.read(file))).toEqual(["a", "b"]);
  });

  test("a new file whose header did not fit is not left behind", () => {
    disk.room = 20;
    expect(() => StateLog.open(file, header)).toThrow("ENOSPC");
    disk.room = Number.POSITIVE_INFINITY;
    expect(readdirSync(folder)).toEqual([]);
    expect(StateLog.open(file, header).size).toBe(0);
  });

  test.each([["with hard links", false], ["without hard links", true]])("of two imports that start on the same new file, the second one stops and the first keeps its records (%s)", (_name, refused) => {
    links.refused = refused;
    // `now` is asked after the look for an existing file and before the new one is written.
    const meanwhile = (): Date => {
      StateLog.open(file, header).record(record("a"));
      return new Date();
    };
    expect(() => StateLog.open(file, header, meanwhile)).toThrow("Another import");
    expect(keys(StateLog.read(file))).toEqual(["a"]);
    expect(readdirSync(folder)).toEqual(["state"]);
  });

  const VERSION_1 = JSON.stringify({ version: 1, done: ["old"] });

  test("of two imports that upgrade the same version 1 file, the second one stops, and the backup is the version 1 file", () => {
    writeFileSync(file, VERSION_1);
    const meanwhile = (): Date => {
      StateLog.open(file, header).record(record("a"));
      return new Date();
    };
    expect(() => StateLog.open(file, header, meanwhile)).toThrow("Another import");
    expect(keys(StateLog.read(file))).toEqual(["old", "a"]);
    expect(readFileSync(`${file}.v1.bak`, "utf8")).toBe(VERSION_1);
    expect(readdirSync(folder)).toEqual(["state", "state.v1.bak"]);
  });

  test.each([
    ["a new file, without hard links", undefined, true, ["b"]],
    ["a file cut off within its header", '{"mirabase_migrate_state":2,', false, ["b"]],
    ["a version 1 file", VERSION_1, false, ["old", "b"]],
  ])("only one import goes on when another one starts in the last moment before the file is put into place (%s)", (_name, start, refused, left) => {
    links.refused = refused;
    if (start !== undefined) writeFileSync(file, start);
    let other: unknown;
    Object.assign(beforeRename, {
      target: file,
      run: () => {
        try {
          StateLog.open(file, header).record(record("a"));
        } catch (error) {
          other = error;
        }
      },
    });
    StateLog.open(file, header).record(record("b"));
    expect(String(other)).toContain("Another import");
    expect(keys(StateLog.read(file))).toEqual(left);
    expect(readdirSync(folder)).toEqual(start === VERSION_1 ? ["state", "state.v1.bak"] : ["state"]);
  });

  test.each([
    ["before the new log is written", 0],
    ["after the new log is written", 1],
    ["after the backup is written", 2],
  ])("an upgrade stops when version 0.11.7 adds a key to the version 1 file %s", (_name, saves) => {
    writeFileSync(file, VERSION_1);
    const add = (): void => writeState(file, new Set(["old", "added"]));
    if (saves > 0) afterSync.push(...Array<() => void>(saves - 1).fill(() => undefined), add);
    const now = (): Date => {
      if (saves === 0) add();
      return new Date();
    };
    expect(() => StateLog.open(file, header, now)).toThrow("Another import");
    expect(readdirSync(folder)).toEqual(["state"]);
    expect(keys(StateLog.open(file, header))).toEqual(["old", "added"]);
  });

  test("a lock file left by an import that was killed is named, and nothing is changed", () => {
    writeFileSync(file, VERSION_1);
    writeFileSync(`${file}.lock`, "");
    expect(() => StateLog.open(file, header)).toThrow(`${file}.lock`);
    expect(readFileSync(file, "utf8")).toBe(VERSION_1);
    rmSync(`${file}.lock`);
    expect(keys(StateLog.open(file, header))).toEqual(["old"]);
  });

  test("wherever the last record was cut off, the next run and undo write on a line of their own", () => {
    const log = StateLog.open(file, header);
    log.record(record("a"));
    const kept = statSync(file).size;
    log.record(record("b"));
    const whole = readFileSync(file);
    for (let end = kept; end <= whole.length; end += 1) {
      for (const append of ["record", "undone"] as const) {
        writeFileSync(file, whole);
        truncateSync(file, end);
        // The record is whole when only its line break is missing.
        const left = end >= whole.length - 1 ? ["a", "b"] : ["a"];
        const next = append === "record" ? StateLog.open(file, header) : StateLog.read(file);
        expect(keys(next)).toEqual(left);
        if (append === "record") next.record(record("c"));
        else next.appendUndone("a");
        expect(keys(StateLog.read(file)), `${append} after a cut at byte ${String(end)}`).toEqual(append === "record" ? [...left, "c"] : left.slice(1));
      }
    }
  });

  test("a file saved with a byte order mark keeps every byte", () => {
    StateLog.open(file, header).record(record("a"));
    const saved = Buffer.concat([Buffer.from("\uFEFF"), readFileSync(file)]);
    writeFileSync(file, saved);
    StateLog.open(file, header).record(record("b"));
    expect(readFileSync(file).subarray(0, saved.length).equals(saved)).toBe(true);
    expect(keys(StateLog.read(file))).toEqual(["a", "b"]);
  });

  test("a file cut off within its header starts again", () => {
    StateLog.open(file, header);
    const whole = readFileSync(file);
    for (const text of ["", "\0\0\0", whole.subarray(0, 12), whole.subarray(0, 40), whole.subarray(0, whole.length - 3)]) {
      writeFileSync(file, text);
      expect(() => StateLog.read(file)).toThrow("no import is recorded in this file");
      const log = StateLog.open(file, header);
      log.record(record("a"));
      expect(keys(StateLog.read(file))).toEqual(["a"]);
    }
  });

  test("a damaged line in the middle, or another file, is still refused and left alone", () => {
    const log = StateLog.open(file, header);
    appendFileSync(file, '{"k":"a","t":"mem\n');
    log.record(record("b"));
    const damaged = readFileSync(file, "utf8");
    expect(() => StateLog.open(file, header)).toThrow("line 2 is not valid JSON");
    expect(readFileSync(file, "utf8")).toBe(damaged);
    for (const other of ["notes", '{"memories":['] as const) {
      writeFileSync(file, other);
      expect(() => StateLog.open(file, header)).toThrow("expected valid UTF-8 JSON");
      expect(readFileSync(file, "utf8")).toBe(other);
    }
  });

  test("the agents' import starts again from a log cut off within its header", () => {
    const past = Past.open(folder, header.destination);
    past.record(record("a"));
    truncateSync(past.file, 15);
    expect(Past.found(folder, header.destination.api)).toEqual([]);
    const again = Past.open(folder, header.destination);
    again.record(record("b"));
    expect(existsSync(again.file)).toBe(true);
    expect(keys(StateLog.read(again.file))).toEqual(["b"]);
  });
});
