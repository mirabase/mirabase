import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";
import { oauthInstallAssets } from "../src/index.js";
import { detectHosts, install, type InstallEnvironment } from "../src/install.js";

let home: string;
let file: string;
let env: InstallEnvironment;
const serverUrl = "https://api.mirabase.io/mcp";
const options = { hosts: ["antigravity"], auth: "oauth" } as const;
const read = () => readFileSync(file, "utf8");
function seed(text: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
function run(...args: string[]) {
  return spawnSync(process.execPath, [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), "install", "--host", "antigravity", ...args], {
    cwd: home, env: { HOME: home, USERPROFILE: home, PATH: dirname(process.execPath) }, encoding: "utf8",
  });
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mira-antigravity-"));
  file = join(home, ".gemini", "config", "mcp_config.json");
  env = { home, cwd: join(home, "project"), platform: process.platform, env: {} };
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

test("the CLI installs browser sign-in only when explicitly selected and confirmed", () => {
  expect(run("--auth", "oauth", "--dry-run").stdout).toContain("will update");
  expect(existsSync(file)).toBe(false);
  const first = run("--auth", "oauth", "--yes");
  expect(first.status).toBe(0);
  expect(first.stdout).toContain("Authenticate");
  expect(JSON.parse(read())).toEqual({ mcpServers: { mirabase: { serverUrl } } });
  expect(oauthInstallAssets().antigravity.config).toEqual(JSON.parse(read()));
  expect(detectHosts(env)).not.toContain("antigravity");
  expect(install(env, options)[0]?.status).toBe("unchanged");
  expect(existsSync(file + ".mirabase-backup")).toBe(false);
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
});

test.each([{ serverUrl }, { url: serverUrl + "/full" }, { serverUrl: serverUrl + "/full" }])("retain the actual OAuth audience and client preferences %j", (entry) => {
  const before = JSON.stringify({ mcpServers: { mirabase: { ...entry, disabledTools: ["mira.files.delete"] } }, theme: "dark" });
  seed(before);
  expect(install(env, options)[0]?.status).toBe("unchanged");
  expect(read()).toBe(before);
  expect(existsSync(file + ".mirabase-backup")).toBe(false);
});

test("repair Gemini's unsupported field without replacing other settings, backups or an explicit keep", () => {
  const other = { command: "test" };
  const before = JSON.stringify({ theme: "dark", mcpServers: { other, mirabase: { httpUrl: serverUrl, disabledTools: ["a"] } } });
  seed(before);
  expect(run("--auth", "oauth", "--yes", "--keep-existing").status).toBe(0);
  expect(read()).toBe(before);
  expect(install(env, options)[0]?.status).toBe("written");
  expect(JSON.parse(read())).toEqual({ theme: "dark", mcpServers: { other, mirabase: { serverUrl, disabledTools: ["a"] } } });
  expect(readFileSync(file + ".mirabase-backup", "utf8")).toBe(before);
  if (process.platform !== "win32") expect(statSync(file + ".mirabase-backup").mode & 0o777).toBe(0o600);
});

test.each(["{", '{"mcpServers":[]}', '{"mcpServers":{"mirabase":{"headers":{"authorization":"existing-value"}}}}',
  '{"mcpServers":{"mirabase":{"oauth":{"clientId":"existing-value"}}}}', '{"mcpServers":{"mirabase":{"authProviderType":"google_credentials"}}}'])("leave invalid JSON and conflicting auth untouched", (before) => {
  seed(before);
  const steps = install(env, options);
  expect(steps[0]?.status).toBe("manual");
  expect(JSON.stringify(steps)).not.toContain("existing-value");
  expect(read()).toBe(before);
});

test.each(["", "\n"])("an empty configuration file gets the entry", (before) => {
  seed(before);
  expect(install(env, options)[0]?.status).toBe("written");
  expect(JSON.parse(read())).toEqual({ mcpServers: { mirabase: { serverUrl } } });
});

test("explicit lean setting and project location stay independent of home", () => {
  install(env, { ...options, tools: "lean", project: true });
  const project = join(env.cwd, ".agents", "mcp_config.json");
  expect(JSON.parse(readFileSync(project, "utf8")).mcpServers.mirabase).toEqual({ serverUrl: serverUrl + "/lean" });
  expect(existsSync(file)).toBe(false);
});

test("unsupported key mode gives stdio instructions without asking for a secret or writing a file", () => {
  const result = run("--auth", "key", "--yes", "--no-verify");
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("mirabase-stdio.mjs");
  expect(existsSync(file)).toBe(false);
});

test.skipIf(process.platform === "win32")("does not follow configuration or backup symlinks", () => {
  const target = join(home, "other.json");
  writeFileSync(target, "{}");
  seed("{}");
  symlinkSync(target, file + ".mirabase-backup");
  expect(install(env, options)[0]?.status).toBe("manual");
  expect(readFileSync(target, "utf8")).toBe("{}");
  expect(read()).toBe("{}");
});

test("an existing /mcp sign-in keeps its address when --tools full is requested", () => {
  const before = JSON.stringify({ mcpServers: { mirabase: { serverUrl } } });
  seed(before);
  const result = run("--auth", "oauth", "--tools", "full", "--yes");
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Keeping the existing OAuth address " + serverUrl + ". No URL change is needed.");
  expect(result.stdout).not.toContain("Address: " + serverUrl + "/full");
  expect(read()).toBe(before);
});
