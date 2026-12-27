import { execFile, execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, test } from "vitest";

import { detectHosts, type InstallEnvironment, type InstallOptions, install } from "../src/install.js";
import { describeStep, interactiveInstall, type Prompter, runUndo } from "../src/interactive.js";
import { journalFile, makeChange } from "../src/journal.js";
import { undo } from "../src/undo.js";

// What a run changes, what it shows before that, and taking it back. Every test works in a temporary home directory.

const KEY = "mb_test_secret_0123456789abcdef";
let home: string;
let cwd: string;
let environment: InstallEnvironment;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "mirabase-undo-home-")));
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "mirabase-undo-cwd-")));
  environment = { home, platform: "darwin", env: {}, cwd };
});

const file = (...parts: string[]) => join(home, ...parts);
const text = (path: string) => readFileSync(path, "utf8");
function seed(path: string, content: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  return path;
}
function program(name: string): string {
  const path = seed(file("bin", name), "#!/bin/sh\n");
  chmodSync(path, 0o755);
  return file("bin");
}
/** Every file under the home directory with its text. */
function snapshot(folder = home): Record<string, string> {
  return Object.fromEntries(
    readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? Object.entries(snapshot(join(folder, entry.name))) : [[join(folder, entry.name), text(join(folder, entry.name))]])),
  );
}

const CODEX = `# my settings
model = "gpt-x"  # fast

[mcp_servers.other]
command = "x"

[projects."/work"]
trust_level = "trusted"
`;
const CURSOR = `{
  // servers I use
  "mcpServers": {
    "other": { "command": "x" }, // keep
  },
  "theme": "dark",
}
`;
const OPENCODE = `{
  "$schema": "https://opencode.ai/config.json",
  // my model
  "model": "a/b"
}
`;

describe("what the plan shows", () => {
  test("the exact lines, with their numbers", () => {
    seed(file(".codex", "config.toml"), CODEX);
    const [step] = install(environment, { dryRun: true });
    expect(step?.lines).toEqual(["line 9:", "+ ", "+ [mcp_servers.mirabase]", '+ url = "https://api.mirabase.io/mcp/lean"', '+ bearer_token_env_var = "MIRABASE_API_KEY"']);
    expect(describeStep(step as NonNullable<typeof step>)).toContain('    line 9:\n      + \n      + [mcp_servers.mirabase]\n      + url = "https://api.mirabase.io/mcp/lean"');
    expect(snapshot()).toEqual({ [file(".codex", "config.toml")]: CODEX });
  });

  test("no key, neither the one of this run nor another", () => {
    const secrets = ["sk-live-abcdefgh12345678", "hunter2hunter2", "ghp_abcdefghijklmnop0123456789"];
    seed(
      file(".cursor", "mcp.json"),
      `{"mcpServers":{"mirabase":{"url":"https://api.mirabase.io/mcp","headers":{"Authorization":"Bearer ${secrets[0]}","X-Api-Key":"${secrets[1]}","X-Other":"${secrets[2]}"}}}}`,
    );
    seed(file(".codex", "config.toml"), `[mcp_servers.mirabase]\nurl = "https://old.example/mcp"\nhttp_headers = { Authorization = "Bearer ${secrets[0]}", "X-Token" = "${secrets[1]}" }\n`);
    const plan = install(environment, { dryRun: true, key: KEY });
    expect(plan.map((step) => step.status)).toEqual(["would-write", "would-write"]);
    const shown = plan.map((step) => describeStep(step)).join("\n");
    for (const secret of [...secrets, KEY]) expect(shown).not.toContain(secret);
    expect(shown).toContain("Bearer <hidden>");
    install(environment, { key: KEY });
    const back = JSON.stringify(undo(environment, { dryRun: true }));
    for (const secret of [...secrets, KEY]) expect(back).not.toContain(secret);
  });

  test("a key that looks like a variable, has a name of its own or follows an option is hidden too", () => {
    const secrets = ["pa$Sword123", "ab<c>def", "hunter2a", "hunter2b", "hunter2c", "hunter2d", "realsecret", "abcdefghij0123456789zz"];
    const entry = {
      command: "npx",
      args: ["-y", "srv", "--api-key", secrets[2], "--header", `X-Team: ${secrets[3] ?? ""}`],
      env: { DB_PASS: secrets[4], API_KEY: secrets[0], LOGIN: secrets[1], TOKEN: `\${X:-${secrets[6] ?? ""}}` },
    };
    seed(file(".copilot", "mcp-config.json"), JSON.stringify({ mcpServers: { mirabase: entry } }, null, 2));
    seed(file(".copilot", "config.json"), "{}");
    seed(file(".codex", "config.toml"), `[mcp_servers.mirabase]\nurl = "https://old.example/s/${secrets[7] ?? ""}/mcp"\nhttp_headers = { "X-Auth" = "${secrets[5] ?? ""}" }\n[mcp_servers.mirabase.env]\nLOGIN = '${secrets[1] ?? ""}'\n`);
    const plan = install(environment, { dryRun: true });
    expect(plan.map((step) => step.status)).toEqual(["would-write", "would-write"]);
    const shown = plan.map((step) => describeStep(step)).join("\n");
    for (const secret of secrets) expect(shown).not.toContain(secret);
    expect(shown).toContain('- url = "https://old.example/<hidden>/<hidden>/mcp"');
    expect(shown).toContain('"command": "npx"');
    // What the entry says about variables stays readable.
    const own = install(environment, { dryRun: true, hosts: ["codex", "copilot-cli"], keyEnv: "MYKEY" }).map((step) => describeStep(step)).join("\n");
    expect(own).toContain('+ bearer_token_env_var = "MYKEY"');
    expect(install(environment, { dryRun: true, hosts: ["claude-desktop"] })[0]?.lines?.join("\n")).toContain('"Authorization:${AUTH_HEADER}"');
    expect(own).toContain('"Authorization": "Bearer ${MYKEY}"');
  });
});

describe("where files go", () => {
  test("a folder that is a link into a Git repository gets no key; the variable may go there", () => {
    mkdirSync(file("dotfiles", ".git"), { recursive: true });
    mkdirSync(file("dotfiles", "cursor"));
    symlinkSync(file("dotfiles", "cursor"), file(".cursor"));
    const [step] = install(environment, { hosts: ["cursor"], key: KEY });
    expect(step?.status).toBe("manual");
    expect(step?.note).toContain(file("dotfiles"));
    expect(existsSync(file("dotfiles", "cursor", "mcp.json"))).toBe(false);
    expect(install(environment, { hosts: ["cursor"] })[0]?.status).toBe("written");
  });

  test("a link to a file that is not there yet: undo takes the file away and leaves the link", () => {
    mkdirSync(file(".cursor"));
    symlinkSync(join("..", "dotfiles", "cursor", "mcp.json"), file(".cursor", "mcp.json"));
    install(environment, { hosts: ["cursor"], key: KEY });
    expect(text(file("dotfiles", "cursor", "mcp.json"))).toContain(KEY);
    expect(undo(environment).map((step) => step.action)).toEqual(["remove"]);
    expect(existsSync(file("dotfiles"))).toBe(false);
    expect(lstatSync(file(".cursor", "mcp.json")).isSymbolicLink()).toBe(true);
  });

  test("links that lead in a circle are reported", () => {
    mkdirSync(file(".cursor"));
    symlinkSync(file(".cursor", "b.json"), file(".cursor", "mcp.json"));
    symlinkSync(file(".cursor", "mcp.json"), file(".cursor", "b.json"));
    const [step] = install(environment, { hosts: ["cursor"] });
    expect(step?.status).toBe("skipped");
    expect(step?.note).toContain("Nothing was changed");
  });

  test("a variable for a folder that is set and empty counts as not set", () => {
    environment = { ...environment, env: { CODEX_HOME: "", COPILOT_HOME: "", XDG_CONFIG_HOME: "", DSH_HOME: "" } };
    expect(detectHosts(environment)).toEqual([]);
    const steps = install(environment, { dryRun: true, hosts: ["codex", "windsurf", "vscode", "deepseek-harness", "copilot-cli", "opencode"] });
    for (const step of steps) expect(step.file?.startsWith(home)).toBe(true);
  });
});

describe("runs at the same time, and runs that fail", () => {
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const start = (...args: string[]) =>
    new Promise<string>((resolve) => {
      execFile(process.execPath, [cli, ...args], { cwd, env: { HOME: home, PATH: "/usr/bin" }, encoding: "utf8" }, (_, out, err) => resolve(out + err));
    });

  test("installs started together are all recorded, and undo takes each back", async () => {
    for (const folder of [".codex", ".cursor", ".copilot", join(".config", "opencode")]) mkdirSync(file(folder), { recursive: true });
    await Promise.all(["codex", "cursor", "copilot-cli", "opencode"].map((host) => start("install", "--hosts", host, "--yes")));
    expect(Object.keys(snapshot())).toHaveLength(5);
    expect(JSON.parse(text(journalFile(environment))).files).toHaveLength(4);
    await Promise.all(["codex", "cursor", "copilot-cli", "opencode"].map((host) => start("undo", "--hosts", host, "--yes")));
    expect(snapshot()).toEqual({});
  });

  test("a lock left by a run that was killed is taken over; one of a run that goes on is waited for", () => {
    mkdirSync(file(".codex"));
    const lock = `${journalFile(environment)}.lock`;
    const { pid } = spawnSync(process.execPath, ["-e", ""]);
    seed(lock, String(pid));
    expect(install(environment)[0]?.status).toBe("written");
    expect(existsSync(lock)).toBe(false);
  });

  test("a file that changed between reading and writing is left alone", () => {
    seed(file(".cursor", "mcp.json"), "{}");
    const change = { host: "cursor" as const, file: file(".cursor", "mcp.json"), before: '{"a":1}', after: "{}", places: [], secret: false };
    expect(() => makeChange(environment, change)).toThrow("changed while");
    expect(snapshot()).toEqual({ [file(".cursor", "mcp.json")]: "{}" });
  });

  test("when the record cannot be written, the file stays and no backup is left", () => {
    seed(file(".cursor", "mcp.json"), "{}");
    mkdirSync(file(".config"));
    chmodSync(file(".config"), 0o500);
    const [step] = install(environment);
    chmodSync(file(".config"), 0o700);
    expect(step?.status).toBe("skipped");
    expect(snapshot()).toEqual({ [file(".cursor", "mcp.json")]: "{}" });
  });

  test("Claude Code: when its command fails and nothing changed, undo does not offer to remove the person's entry", async () => {
    const theirs = JSON.stringify({ mcpServers: { mirabase: { type: "http", url: "https://old.example/mcp" } } });
    seed(file(".claude.json"), theirs);
    const prompter: Prompter = { ask: async () => "y", secret: async () => KEY, print: () => {} };
    const run = async () => interactiveInstall({ environment, options: { auth: "oauth", hosts: ["claude-code"] }, prompter, runner: { has: () => true, run: async () => 1 } });
    await run();
    expect(undo(environment, { dryRun: true })[0]?.note).toContain("did not add itself");
  });
});

describe("undo", () => {
  test("files that nobody changed since come back byte for byte, and what was made is removed", () => {
    seed(file(".codex", "config.toml"), CODEX);
    seed(file(".cursor", "mcp.json"), CURSOR);
    chmodSync(file(".cursor", "mcp.json"), 0o644);
    seed(file(".config", "opencode", "opencode.jsonc"), OPENCODE);
    seed(file("Library", "Application Support", "Code", "User", "mcp.json"), '{"servers":{}}');
    mkdirSync(file(".dsh"));
    const before = snapshot();
    const steps = install(environment, { key: KEY });
    expect(steps.map((step) => [step.host, step.status])).toEqual([
      ["codex", "written"],
      ["cursor", "written"],
      ["vscode", "written"],
      ["deepseek-harness", "written"],
      ["opencode", "written"],
    ]);
    expect(text(file(".cursor", "mcp.json"))).toContain('"other": { "command": "x" }, // keep\n');
    expect(text(file(".config", "opencode", "opencode.jsonc"))).toContain("// my model\n");
    // Nothing the installer keeps for itself holds the key or a line of the person's files.
    const journal = text(journalFile(environment));
    expect(journal).not.toContain(KEY);
    expect(journal).not.toContain("gpt-x");
    if (process.platform !== "win32") {
      expect(statSync(journalFile(environment)).mode & 0o777).toBe(0o600);
      expect(statSync(join(journalFile(environment), "..")).mode & 0o777).toBe(0o700);
      for (const step of steps) expect(statSync(step.file as string).mode & 0o777).toBe(0o600);
    }

    const plan = undo(environment, { dryRun: true });
    expect(plan.map((step) => [step.hosts[0], step.action])).toEqual([
      ["codex", "restore"],
      ["cursor", "restore"],
      ["vscode", "remove"],
      ["deepseek-harness", "remove"],
      ["opencode", "restore"],
    ]);
    undo(environment);
    expect(snapshot()).toEqual(before);
    expect(existsSync(file(".copilot"))).toBe(false);
    expect(existsSync(file(".dsh"))).toBe(true);
    if (process.platform !== "win32") expect(statSync(file(".cursor", "mcp.json")).mode & 0o777).toBe(0o644);
    expect(undo(environment)).toEqual([]);
  });

  test("changes the person made since stay, and only the entry goes", () => {
    seed(file(".codex", "config.toml"), CODEX);
    seed(file(".cursor", "mcp.json"), CURSOR);
    mkdirSync(file(".config", "opencode"), { recursive: true });
    install(environment);
    const edit = (path: string, from: string, to: string) => writeFileSync(path, text(path).replace(from, to));
    edit(file(".codex", "config.toml"), 'model = "gpt-x"', 'model = "gpt-y"');
    writeFileSync(file(".codex", "config.toml"), `${text(file(".codex", "config.toml"))}\n# later\n[tui]\ntheme = "x"\n`);
    edit(file(".cursor", "mcp.json"), '"theme": "dark"', '"theme": "light" /* new */');
    edit(file(".config", "opencode", "opencode.json"), "{", '{\n  "model": "c/d",');
    expect(undo(environment).map((step) => step.action)).toEqual(["edit", "edit", "edit"]);
    expect(text(file(".codex", "config.toml"))).toBe(`${CODEX.replace("gpt-x", "gpt-y")}\n# later\n[tui]\ntheme = "x"\n`);
    expect(text(file(".cursor", "mcp.json"))).toBe(CURSOR.replace('"theme": "dark"', '"theme": "light" /* new */'));
    expect(JSON.parse(text(file(".config", "opencode", "opencode.json")))).toEqual({ model: "c/d" });
    expect(undo(environment)).toEqual([]);
  });

  test("an entry that was replaced comes back, also after a second run and later edits", () => {
    const old = `{
  "mcpServers": {
    "mirabase": {
      // the old one
      "url": "https://old.example/mcp",
      "headers": { "Authorization": "Bearer mine" }
    },
    "other": {}
  }
}
`;
    const path = seed(file(".cursor", "mcp.json"), old);
    install(environment);
    install(environment, { tools: "full" });
    writeFileSync(path, text(path).replace('"other": {}', '"other": { "a": 1 }'));
    install(environment, { auth: "oauth" });
    writeFileSync(path, text(path).replace('"a": 1', '"a": 2'));
    expect(undo(environment)[0]?.action).toBe("edit");
    expect(text(path)).toBe(old.replace('"other": {}', '"other": { "a": 2 }'));
  });

  test("an entry the person changed is left alone, unless they say so", () => {
    const path = seed(file(".cursor", "mcp.json"), CURSOR);
    install(environment);
    writeFileSync(path, text(path).replace("/mcp/lean", "/mcp"));
    const mine = text(path);
    expect(undo(environment)).toMatchObject([{ action: "changed", file: path }]);
    expect(text(path)).toBe(mine);
    expect(undo(environment, { changed: new Set([path]) })).toMatchObject([{ action: "edit" }]);
    expect(text(path)).toBe(CURSOR);
    // What they had is in a backup.
    expect(text(`${path}.mirabase-backup-2`)).toBe(mine);
  });

  test("an entry or file that is gone already, a file that cannot be read, a backup that is gone", () => {
    const cursor = seed(file(".cursor", "mcp.json"), CURSOR);
    const codex = seed(file(".codex", "config.toml"), CODEX);
    install(environment);
    writeFileSync(cursor, "{ broken");
    rmSync(codex);
    expect(undo(environment).map((step) => [step.hosts[0], step.action])).toEqual([
      ["codex", "nothing"],
      ["cursor", "failed"],
    ]);
    expect(text(cursor)).toBe("{ broken");
    writeFileSync(cursor, CURSOR);
    expect(undo(environment).map((step) => step.action)).toEqual(["nothing"]);
    expect(undo(environment)).toEqual([]);

    seed(codex, '[mcp_servers.mirabase]\nurl = "https://old.example/mcp"\n');
    install(environment, { hosts: ["codex"] });
    const written = text(codex);
    for (const name of readdirSync(file(".codex"))) if (name.includes("backup")) rmSync(file(".codex", name));
    expect(undo(environment)).toMatchObject([{ action: "failed" }]);
    expect(text(codex)).toBe(written);
  });

  test("VS Code: the entry and the key prompt that moved out of the older file come back", () => {
    const editor = file("Library", "Application Support", "Code", "User", "mcp.json");
    const before = `{
  "servers": {
    // from last year
    "mirabase": { "type": "http", "url": "https://api.mirabase.io/mcp/lean", "headers": { "Authorization": "Bearer \${input:mirabase-api-key}" } },
    "gh": { "type": "http", "url": "https://x" }
  },
  "inputs": [
    { "type": "promptString", "id": "mirabase-api-key", "password": true },
    { "type": "promptString", "id": "other" }
  ]
}
`;
    seed(editor, before);
    install(environment);
    expect(text(editor)).not.toContain("mirabase");
    writeFileSync(editor, text(editor).replace("https://x", "https://y"));
    undo(environment);
    const after = JSON.parse(text(editor).replace("// from last year", ""));
    const was = JSON.parse(before.replace("// from last year", ""));
    expect(after.servers).toEqual({ ...was.servers, gh: { type: "http", url: "https://y" } });
    expect(after.inputs).toHaveLength(2);
    expect(after.inputs).toEqual(expect.arrayContaining(was.inputs));
    expect(existsSync(file(".copilot"))).toBe(false);
  });

  test("one application at a time; an entry two of them share is named for both", () => {
    seed(file(".codex", "config.toml"), CODEX);
    seed(file(".copilot", "config.json"), "{}");
    mkdirSync(file("Library", "Application Support", "Code", "User"), { recursive: true });
    const plan = install(environment, { dryRun: true });
    expect(plan.map((step) => [step.host, step.sharedWith, step.lines === undefined])).toEqual([
      ["codex", undefined, false],
      ["vscode", undefined, false],
      ["copilot-cli", "vscode", true],
    ]);
    expect(install(environment).map((step) => step.status)).toEqual(["written", "written", "unchanged"]);
    expect(undo(environment, { hosts: ["cursor"] })).toEqual([]);
    expect(undo(environment, { hosts: ["copilot-cli"] })).toMatchObject([{ hosts: ["vscode", "copilot-cli"], action: "remove" }]);
    expect(undo(environment)).toMatchObject([{ hosts: ["codex"], action: "restore" }]);
  });

  test("files of a repository are taken back from that repository", () => {
    const options: InstallOptions = { project: true, hosts: ["claude-code", "codex", "opencode"] };
    install(environment, options);
    expect(JSON.parse(text(join(cwd, "opencode.json"))).mcp.mirabase.url).toBe("https://api.mirabase.io/mcp/lean");
    expect(undo(environment)).toEqual([]);
    expect(undo({ ...environment, cwd: home }, { project: true })).toEqual([]);
    expect(undo(environment, { project: true }).map((step) => step.action)).toEqual(["remove", "remove", "remove"]);
    expect(readdirSync(cwd)).toEqual([]);
  });

  test("a record that cannot be read stops the run before anything is written", () => {
    seed(journalFile(environment), "{");
    seed(file(".codex", "config.toml"), CODEX);
    expect(() => install(environment)).toThrow(/connections\.json, cannot be read/u);
    expect(text(file(".codex", "config.toml"))).toBe(CODEX);
  });
});

describe("what is left alone", () => {
  test("with `own`, an entry somebody else wrote stays; one written here and unchanged is updated", () => {
    const foreign = '[mcp_servers.mirabase]\nurl = "https://api.mirabase.io/mcp"\nbearer_token_env_var = "MINE"\n';
    const codex = seed(file(".codex", "config.toml"), foreign);
    mkdirSync(file(".cursor"));
    const [kept, written] = install(environment, { existing: "own" });
    expect(kept).toMatchObject({ host: "codex", status: "skipped", existing: true });
    expect(kept?.note).toContain("--replace-existing");
    expect(written).toMatchObject({ host: "cursor", status: "written" });
    expect(text(codex)).toBe(foreign);

    expect(install(environment, { existing: "own", auth: "oauth" })[1]).toMatchObject({ host: "cursor", status: "written", existing: true });
    const cursor = file(".cursor", "mcp.json");
    writeFileSync(cursor, text(cursor).replace("/mcp/lean", "/mcp"));
    expect(install(environment, { existing: "own" })[1]).toMatchObject({ host: "cursor", status: "skipped" });
    // Adding something elsewhere in the file does not matter.
    writeFileSync(cursor, text(cursor).replace('/mcp"', '/mcp/lean"').replace(/^\{/, '{\n  "x": 1,'));
    expect(install(environment, { existing: "own", tools: "full" })[1]).toMatchObject({ host: "cursor", status: "written" });
    // The line that breaks the sign-in goes without a question.
    seed(codex, '[mcp_servers.mirabase]\nurl = "https://api.mirabase.io/mcp/lean"\noauth_resource = "x"\n');
    expect(install(environment, { existing: "own", auth: "oauth", hosts: ["codex"] })[0]?.status).toBe("written");
    expect(text(codex)).toBe('[mcp_servers.mirabase]\nurl = "https://api.mirabase.io/mcp/lean"\n');
  });

  test("the person's settings in an entry for the same server stay", () => {
    seed(file(".copilot", "mcp-config.json"), '{"mcpServers":{"mirabase":{"type":"http","url":"https://api.mirabase.io/mcp","headers":{"X-Team":"a","authorization":"Bearer old"},"tools":["mira.search"],"timeout":9}}}');
    install(environment, { hosts: ["copilot-cli"] });
    expect(JSON.parse(text(file(".copilot", "mcp-config.json"))).mcpServers.mirabase).toEqual({
      type: "http",
      url: "https://api.mirabase.io/mcp/lean",
      headers: { "X-Team": "a", Authorization: "Bearer ${MIRABASE_API_KEY}" },
      tools: ["mira.search"],
      timeout: 9,
    });
  });

  test("Claude Desktop: the key and the settings the person put into the entry stay", () => {
    const path = seed(file("Library", "Application Support", "Claude", "claude_desktop_config.json"), "{}");
    install(environment);
    const config = JSON.parse(text(path)) as { mcpServers: { mirabase: { env: Record<string, string>; note?: string } } };
    Object.assign(config.mcpServers.mirabase.env, { AUTH_HEADER: "Bearer mine", NODE_OPTIONS: "--use-system-ca" });
    writeFileSync(path, JSON.stringify(config));
    install(environment, { tools: "full" });
    const { env, args } = JSON.parse(text(path)).mcpServers.mirabase;
    expect(env).toEqual({ AUTH_HEADER: "Bearer mine", NODE_OPTIONS: "--use-system-ca" });
    expect(args).toContain("https://api.mirabase.io/mcp");
  });

  test("nothing is written as root; a dry run still shows the plan", () => {
    seed(file(".codex", "config.toml"), CODEX);
    const root = { ...environment, uid: 0 };
    expect(install(root, { dryRun: true })[0]?.status).toBe("would-write");
    expect(() => install(root)).toThrow(/does not write as root/u);
    expect(() => undo(root)).toThrow(/does not write as root/u);
    expect(snapshot()).toEqual({ [file(".codex", "config.toml")]: CODEX });
  });

  test("the key is not written into a file inside a Git repository", () => {
    mkdirSync(file("dotfiles", ".git"), { recursive: true });
    seed(file("dotfiles", "config.toml"), CODEX);
    mkdirSync(file(".codex"));
    symlinkSync(file("dotfiles", "config.toml"), file(".codex", "config.toml"));
    const [step] = install(environment, { key: KEY });
    expect(step).toMatchObject({ host: "codex", status: "manual" });
    expect(step?.note).toContain("Git repository");
    expect(JSON.stringify(step)).not.toContain(KEY);
    expect(text(file("dotfiles", "config.toml"))).toBe(CODEX);
    // With the variable, the file behind the link changes and the link stays.
    install(environment);
    expect(lstatSync(file(".codex", "config.toml")).isSymbolicLink()).toBe(true);
    expect(text(file("dotfiles", "config.toml"))).toContain("[mcp_servers.mirabase]");
    undo(environment);
    expect(lstatSync(file(".codex", "config.toml")).isSymbolicLink()).toBe(true);
    expect(text(file("dotfiles", "config.toml"))).toBe(CODEX);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a file that cannot be written or read does not stop the others, and leaves no trace", () => {
    seed(file(".codex", "config.toml"), CODEX);
    chmodSync(file(".codex"), 0o555);
    writeFileSync(seed(file(".cursor", "mcp.json"), ""), Buffer.from([0x7b, 0xff, 0x7d]));
    mkdirSync(file(".config", "opencode"), { recursive: true });
    const steps = install(environment);
    chmodSync(file(".codex"), 0o755);
    expect(steps.map((step) => [step.host, step.status])).toEqual([
      ["codex", "skipped"],
      ["cursor", "skipped"],
      ["opencode", "written"],
    ]);
    expect(steps[0]?.note).toContain("EACCES");
    expect(steps[1]?.note).toContain("not UTF-8");
    expect(readdirSync(file(".codex"))).toEqual(["config.toml"]);
    expect(undo(environment).map((step) => step.hosts[0])).toEqual(["opencode"]);
  });
});

describe("GitHub Copilot CLI and OpenCode", () => {
  test("found by their programs on the PATH", () => {
    const env = { PATH: program("copilot") };
    program("opencode");
    program("codex");
    expect(detectHosts({ ...environment, env })).toEqual(["codex", "copilot-cli", "opencode"]);
    expect(detectHosts(environment)).toEqual([]);
  });

  test("an application that is named and not found is written, and the plan says it was not found", () => {
    const [step] = install(environment, { hosts: ["opencode"], dryRun: true });
    expect(step).toMatchObject({ status: "would-write", absent: true, file: file(".config", "opencode", "opencode.json") });
    expect(describeStep(step as NonNullable<typeof step>)).toContain("OpenCode was not found on this computer.");
  });

  test("OpenCode: the entry goes where the file keeps its servers", () => {
    const path = seed(file(".config", "opencode", "opencode.json"), '{\n  "mcp": {\n    "servers": {\n      "a": { "type": "local" }\n    }\n  }\n}\n');
    const entry = { type: "remote", url: "https://api.mirabase.io/mcp/lean", oauth: false, headers: { Authorization: "Bearer {env:MIRABASE_API_KEY}" } };
    install(environment);
    expect(JSON.parse(text(path)).mcp.servers).toEqual({ a: { type: "local" }, mirabase: entry });
    // An entry in the earlier form is updated where it is.
    seed(path, JSON.stringify({ mcp: { mirabase: { ...entry, url: "https://api.mirabase.io/mcp", enabled: false } } }));
    install(environment, { auth: "oauth" });
    expect(JSON.parse(text(path))).toEqual({ mcp: { mirabase: { type: "remote", url: "https://api.mirabase.io/mcp/lean", enabled: false } } });
    expect(install(environment, { auth: "oauth" })[0]?.status).toBe("unchanged");
    // XDG_CONFIG_HOME moves the folder.
    expect(install({ ...environment, env: { XDG_CONFIG_HOME: file("x") } }, { hosts: ["opencode"], dryRun: true })[0]?.file).toBe(file("x", "opencode", "opencode.json"));
  });

  test("with sign-in, each says where to sign in", () => {
    const steps = install(environment, { auth: "oauth", hosts: ["copilot-cli", "opencode"] });
    expect(steps[0]?.next).toContain("/mcp auth mirabase");
    expect(steps[1]?.next).toContain("opencode mcp auth mirabase");
    expect(JSON.parse(text(file(".copilot", "mcp-config.json")))).toEqual({ mcpServers: { mirabase: { type: "http", url: "https://api.mirabase.io/mcp/lean", tools: ["*"] } } });
  });
});

describe("the conversation about undo", () => {
  function talk(answers: string[]) {
    const lines: string[] = [];
    const questions: string[] = [];
    const prompter: Prompter = {
      ask: async (question) => {
        questions.push(question);
        const answer = answers.shift();
        if (answer === undefined) throw new Error(`no answer for: ${question}`);
        return answer;
      },
      secret: async () => "",
      print: (line) => lines.push(line),
    };
    return { prompter, print: prompter.print, questions, text: () => lines.join("\n") };
  }

  test("shows the plan and asks; the answer no changes nothing", async () => {
    const path = seed(file(".cursor", "mcp.json"), CURSOR);
    install(environment);
    const written = text(path);
    const no = talk(["n"]);
    expect(await runUndo({ environment, options: {}, prompter: no.prompter, print: no.print, yes: false })).toBe(0);
    expect(no.text()).toContain(path);
    expect(no.text()).toContain('- "mirabase": {'.replace("- ", "-     "));
    expect(text(path)).toBe(written);
    const yes = talk(["y"]);
    expect(await runUndo({ environment, options: {}, prompter: yes.prompter, print: yes.print, yes: false })).toBe(0);
    expect(text(path)).toBe(CURSOR);
    const again = talk([]);
    expect(await runUndo({ environment, options: {}, prompter: again.prompter, print: again.print, yes: false })).toBe(0);
    expect(again.text()).toContain("Nothing to undo");
  });

  test("an entry the person changed is asked about, and kept by default", async () => {
    const path = seed(file(".cursor", "mcp.json"), CURSOR);
    install(environment);
    writeFileSync(path, text(path).replace("/mcp/lean", "/mcp"));
    const mine = text(path);
    const kept = talk([""]);
    await runUndo({ environment, options: {}, prompter: kept.prompter, print: kept.print, yes: false });
    expect(text(path)).toBe(mine);
    const taken = talk(["y", ""]);
    await runUndo({ environment, options: {}, prompter: taken.prompter, print: taken.print, yes: false });
    expect(text(path)).toBe(CURSOR);
  });

  test("Claude Code: the entry its command replaced is kept privately, and undo offers to remove the new one", async () => {
    const earlier = { type: "http", url: "https://old.example/mcp", headers: { Authorization: "Bearer earlier-secret-1" } };
    seed(file(".claude.json"), JSON.stringify({ mcpServers: { mirabase: earlier } }));
    const commands: string[] = [];
    const runner = { has: () => true, run: async (argv: readonly string[]) => (commands.push(argv.join(" ")), 0) };
    const add = talk(["y", "y"]);
    expect(await interactiveInstall({ environment, options: { hosts: ["claude-code"], auth: "oauth" }, prompter: add.prompter, runner })).toBe(0);
    expect(add.text()).toContain("npx @mirabase/mcp undo");
    expect(add.text()).not.toContain("earlier-secret-1");
    const copy = readdirSync(file(".config", "mirabase")).find((name) => name.startsWith("claude-code-")) as string;
    expect(JSON.parse(text(file(".config", "mirabase", copy)))).toEqual(earlier);
    if (process.platform !== "win32") expect(statSync(file(".config", "mirabase", copy)).mode & 0o777).toBe(0o600);

    const back = talk(["y"]);
    expect(await runUndo({ environment, options: {}, prompter: back.prompter, runner, print: back.print, yes: false })).toBe(0);
    expect(commands.at(-1)).toBe("claude mcp remove --scope user mirabase");
    expect(back.text()).toContain("claude mcp add-json --scope user mirabase");
    expect(back.text()).not.toContain("earlier-secret-1");
    seed(file(".claude.json"), "{}");
    expect(undo(environment)).toEqual([]);
  });
});

describe("the command", () => {
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const run = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", cwd, env: { PATH: "", HOME: home, USERPROFILE: home } });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("install shows the lines and what was found, --yes writes, undo takes it back", () => {
    seed(file(".codex", "config.toml"), CODEX);
    const plan = run("install");
    expect(plan).toContain("Found: Codex\nNot found: Claude Code, Cursor,");
    expect(plan).toContain('+ url = "https://api.mirabase.io/mcp/lean"');
    expect(plan).toContain("Nothing was written.");
    expect(snapshot()).toEqual({ [file(".codex", "config.toml")]: CODEX });
    expect(run("install", "--yes")).toContain("npx @mirabase/mcp undo");
    expect(run("install", "--yes")).toContain("already set");
    expect(run("undo")).toContain("Nothing was changed.");
    expect(text(file(".codex", "config.toml"))).not.toBe(CODEX);
    expect(run("undo", "--yes")).toContain("put back as it was");
    expect(snapshot()).toEqual({ [file(".codex", "config.toml")]: CODEX });
    expect(run("undo")).toContain("Nothing to undo");
  });

  test("--yes keeps an entry somebody else wrote; --replace-existing replaces it", () => {
    const foreign = '[mcp_servers.mirabase]\nurl = "https://old.example/mcp"\n';
    seed(file(".codex", "config.toml"), foreign);
    expect(run("install", "--yes")).toContain("--replace-existing");
    expect(text(file(".codex", "config.toml"))).toBe(foreign);
    run("install", "--yes", "--replace-existing");
    expect(text(file(".codex", "config.toml"))).toContain("https://api.mirabase.io/mcp/lean");
  });

  test("--replace-existing also replaces an entry of Cursor's that starts a command; without it, that one is never written over", () => {
    const foreign = '{"mcpServers":{"mirabase":{"command":"mine"}}}';
    seed(file(".cursor", "mcp.json"), foreign);
    run("install", "--yes");
    expect(text(file(".cursor", "mcp.json"))).toBe(foreign);
    run("install", "--yes", "--replace-existing");
    expect(text(file(".cursor", "mcp.json"))).toContain("https://api.mirabase.io/mcp/lean");
    run("undo", "--yes");
    expect(text(file(".cursor", "mcp.json"))).toBe(foreign);
  });

  test("undo --yes says how to take back an entry the person changed", () => {
    mkdirSync(file(".codex"));
    run("install", "--yes");
    const path = file(".codex", "config.toml");
    writeFileSync(path, text(path).replace("lean", "full"));
    expect(run("undo", "--yes")).toContain("run undo in a terminal");
    expect(text(path)).toContain("/mcp/full");
  });
});
