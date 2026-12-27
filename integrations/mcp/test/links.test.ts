import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, test } from "vitest";

import { writeWhole } from "../src/files.js";
import { type InstallEnvironment, install } from "../src/install.js";
import { describeStep } from "../src/interactive.js";
import { makeChange } from "../src/journal.js";
import { describeUndo, undo } from "../src/undo.js";

// Configuration files that are links, or lie in a folder that is one. Every test works in temporary folders.

let base: string;
let home: string;
let cwd: string;
let elsewhere: string;
let environment: InstallEnvironment;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mirabase-links-")));
  [home, cwd, elsewhere] = ["home", "repository", "elsewhere"].map((name) => join(base, name)) as [string, string, string];
  for (const folder of [home, join(cwd, ".git"), elsewhere]) mkdirSync(folder, { recursive: true });
  environment = { home, platform: "darwin", env: {}, cwd };
});

const text = (path: string) => readFileSync(path, "utf8");
function seed(path: string, content: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}
function link(target: string, path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
  return path;
}

describe("install --project", () => {
  test("a file that is a link out of the repository is a manual step", () => {
    const outside = seed(join(elsewhere, "settings.json"), '{"a":1}');
    link(outside, join(cwd, ".mcp.json"));
    for (const dryRun of [true, false]) {
      const [step] = install(environment, { project: true, hosts: ["claude-code"], dryRun });
      expect(step).toMatchObject({ status: "manual", file: join(cwd, ".mcp.json"), real: outside });
      expect(step?.lines).toBeUndefined();
      expect(JSON.parse(step?.snippet ?? "")).toHaveProperty("mcpServers.mirabase");
      const shown = describeStep(step as NonNullable<typeof step>);
      expect(shown).toContain(`${join(cwd, ".mcp.json")} -> ${outside}`);
      expect(shown).toContain(`outside ${cwd}`);
    }
    expect(text(outside)).toBe('{"a":1}');
    expect(readdirSync(elsewhere)).toEqual(["settings.json"]);
    expect(readdirSync(cwd).sort()).toEqual([".git", ".mcp.json"]);
  });

  test("so is a file in a linked folder, and one whose target is not there yet", () => {
    link(elsewhere, join(cwd, ".cursor"));
    link(elsewhere, join(cwd, ".codex"));
    link(join(elsewhere, "new", "mcp.json"), join(cwd, ".devin", "mcp_config.json"));
    link(join("..", "elsewhere", "opencode.json"), join(cwd, "opencode.json"));
    const steps = install(environment, { project: true, hosts: ["cursor", "codex", "windsurf", "opencode"] });
    expect(steps.map((step) => [step.status, step.real])).toEqual([
      ["manual", join(elsewhere, "mcp.json")],
      ["manual", join(elsewhere, "config.toml")],
      ["manual", join(elsewhere, "new", "mcp.json")],
      ["manual", join(elsewhere, "opencode.json")],
    ]);
    for (const step of steps) expect(step.note).toContain(`outside ${cwd}`);
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  test("a linked folder outside is not used for the backup either", () => {
    link(elsewhere, join(cwd, ".cursor"));
    const inside = seed(join(cwd, "shared.json"), '{"a":1}');
    link(inside, join(elsewhere, "mcp.json"));
    expect(install(environment, { project: true, hosts: ["cursor"] })[0]?.status).toBe("manual");
    expect(text(inside)).toBe('{"a":1}');
    expect(readdirSync(elsewhere)).toEqual(["mcp.json"]);
  });

  test("the entry VS Code no longer needs stays in a file outside", () => {
    const old = '{"servers":{"mirabase":{"type":"http","url":"https://api.mirabase.io/mcp"}}}';
    const outside = seed(join(elsewhere, "mcp.json"), old);
    link(outside, join(cwd, ".vscode", "mcp.json"));
    const steps = install(environment, { project: true, hosts: ["vscode"] });
    expect(steps.map((step) => [step.status, step.snippet === undefined])).toEqual([["written", true], ["manual", true]]);
    expect(steps[1]?.note).toContain("mirabase");
    expect(text(outside)).toBe(old);
  });

  test("a link within the repository is followed, also from a folder further in; undo takes it back", () => {
    const shared = seed(join(cwd, "shared", "mcp.json"), '{"a":1}');
    const inner = join(cwd, "packages", "one");
    const path = link(shared, join(inner, ".mcp.json"));
    environment = { ...environment, cwd: inner };
    const [plan] = install(environment, { project: true, hosts: ["claude-code"], dryRun: true });
    expect(describeStep(plan as NonNullable<typeof plan>)).toContain(`${path} -> ${shared}`);
    expect(install(environment, { project: true, hosts: ["claude-code"] })[0]?.status).toBe("written");
    expect(text(shared)).toContain("mcpServers");
    const [back] = undo(environment, { project: true, dryRun: true });
    expect(describeUndo(back as NonNullable<typeof back>)).toContain(`${path} -> ${shared}`);
    expect(undo(environment, { project: true })[0]?.action).toBe("restore");
    expect(text(shared)).toBe('{"a":1}');
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
  });

  test("a link that goes up from a linked folder is read as the system reads it", () => {
    mkdirSync(join(elsewhere, "deep"));
    link(join(elsewhere, "deep"), join(cwd, "deep"));
    link("deep/../settings.json", join(cwd, ".mcp.json"));
    // Without the linked folder the same words would name this file.
    const near = seed(join(cwd, "settings.json"), "{}");
    const outside = join(elsewhere, "settings.json");
    for (const there of [false, true]) {
      if (there) seed(outside, '{"a":1}');
      expect(install(environment, { project: true, hosts: ["claude-code"] })[0]).toMatchObject({ status: "manual", real: outside });
      expect(existsSync(outside)).toBe(there);
      expect(text(near)).toBe("{}");
    }
    expect(readdirSync(cwd).sort()).toEqual([".git", ".mcp.json", "deep", "settings.json"]);
  });

  test("a backup's name that is a link is passed over", () => {
    const file = seed(join(cwd, ".mcp.json"), "{}");
    const same = seed(join(elsewhere, "same.json"), "{}");
    chmodSync(same, 0o644);
    link(same, `${file}.mirabase-backup`);
    link(join(elsewhere, "none.json"), `${file}.mirabase-backup-2`);
    expect(install(environment, { project: true, hosts: ["claude-code"] })[0]?.status).toBe("written");
    expect(text(`${file}.mirabase-backup-3`)).toBe("{}");
    expect(statSync(same).mode & 0o777).toBe(0o644);
    expect(readdirSync(elsewhere)).toEqual(["same.json"]);
    expect(undo(environment, { project: true })[0]?.action).toBe("restore");
    expect(text(file)).toBe("{}");
  });

  test("without a Git repository, the folder itself is the limit", () => {
    rmSync(join(cwd, ".git"), { recursive: true });
    link(join(elsewhere, "a.json"), join(cwd, ".mcp.json"));
    // A name beside the folder that starts the same is outside too.
    link(join(`${cwd}-two`, "b.json"), join(cwd, ".cursor", "mcp.json"));
    expect(install(environment, { project: true, hosts: ["claude-code", "cursor"] }).map((step) => step.status)).toEqual(["manual", "manual"]);
    // What a file in the folder is called or leads to does not move the limit.
    link(join(elsewhere, "x"), join(cwd, "x"));
    mkdirSync(join(elsewhere, ".git"));
    expect(install(environment, { project: true, hosts: ["claude-code"] })[0]?.status).toBe("manual");
  });
});

describe("a link that changes", () => {
  test("between the plan and the change: nothing is written outside", () => {
    const outside = seed(join(elsewhere, "settings.json"), "{}");
    const file = link(outside, join(cwd, ".mcp.json"));
    const change = { host: "claude-code" as const, file, before: "{}", after: '{"b":1}', places: [], secret: false, project: cwd };
    expect(() => makeChange(environment, change)).toThrow("outside");
    expect(() => writeWhole(file, "x", undefined, cwd)).toThrow("outside");
    expect(text(outside)).toBe("{}");
    expect(readdirSync(cwd).sort()).toEqual([".git", ".mcp.json"]);
  });

  test("after the install: undo leaves the file outside alone and says where it is", () => {
    const file = join(cwd, ".mcp.json");
    install(environment, { project: true, hosts: ["claude-code"] });
    const outside = join(elsewhere, "settings.json");
    renameSync(file, outside);
    link(outside, file);
    const written = text(outside);
    for (const dryRun of [true, false]) {
      const [step] = undo(environment, { project: true, dryRun });
      expect(step).toMatchObject({ action: "failed", real: outside });
      expect(step?.lines).toBeUndefined();
      expect(describeUndo(step as NonNullable<typeof step>)).toContain(`outside ${cwd}`);
    }
    expect(text(outside)).toBe(written);
    expect(existsSync(file)).toBe(true);
  });

  test("after the install, to a file that is not there: nothing is left to undo", () => {
    const file = join(cwd, ".mcp.json");
    install(environment, { project: true, hosts: ["claude-code"] });
    rmSync(file);
    link(join(elsewhere, "none.json"), file);
    for (const dryRun of [true, false]) expect(undo(environment, { project: true, dryRun })[0]?.action).toBe("nothing");
    expect(undo(environment, { project: true })).toEqual([]);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
  });
});

describe("the real path in the plan", () => {
  test("of a link in the home directory, which is followed", () => {
    const real = seed(join(elsewhere, "dotfiles", "mcp.json"), "{}");
    const file = link(real, join(home, ".cursor", "mcp.json"));
    const [plan] = install(environment, { hosts: ["cursor"], dryRun: true });
    expect(describeStep(plan as NonNullable<typeof plan>)).toContain(`will update  ${file} -> ${real}`);
    expect(install(environment, { hosts: ["cursor"] })[0]).toMatchObject({ status: "written", real });
    expect(text(real)).toContain("mirabase");
    expect(undo(environment)[0]).toMatchObject({ action: "restore", real });
  });

  test("not when only a folder above the home directory or the project is a link", () => {
    const way = link(base, join(realpathSync(mkdtempSync(join(tmpdir(), "mirabase-links-way-"))), "way"));
    environment = { ...environment, home: join(way, "home"), cwd: join(way, "repository") };
    for (const project of [false, true]) {
      const [step] = install(environment, { project, hosts: ["cursor"] });
      expect(step).toMatchObject({ status: "written" });
      expect(step).not.toHaveProperty("real");
      expect(undo(environment, { project })[0]).not.toHaveProperty("real");
    }
  });

  test.runIf(process.platform === "darwin")("not for the links macOS has at the root", () => {
    const folder = mkdtempSync("/tmp/mirabase-links-");
    try {
      const [step] = install({ ...environment, env: { CODEX_HOME: folder } }, { hosts: ["codex"], dryRun: true });
      expect(step?.status).toBe("would-write");
      expect(step).not.toHaveProperty("real");
    } finally {
      rmSync(folder, { recursive: true });
    }
  });

  test("without characters that act on the terminal", () => {
    link(join(elsewhere, "a\u001b[2K\nb.json"), join(cwd, ".mcp.json"));
    const [step] = install(environment, { project: true, hosts: ["claude-code"], dryRun: true });
    expect(describeStep(step as NonNullable<typeof step>).split("\n")[0]).toContain("a?[2K?b.json");
  });
});
