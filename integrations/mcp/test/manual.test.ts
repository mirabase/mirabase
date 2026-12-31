import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const cloud = "https://api.mirabase.io/mcp";
let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "mira-manual-")); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

// Fail the subprocess on key reads or HTTP probes, including when --yes or --write-key was passed.
const guard = "data:text/javascript," + encodeURIComponent(`
  process.env = new Proxy(process.env, {get(target, prop) {
    if (["MIRABASE_API_KEY", "MIRABASE_AUTH", "SYNTHETIC_AUTH"].includes(prop)) process.exit(41);
    return Reflect.get(target, prop);
  }});
  globalThis.fetch = () => process.exit(42);
`);
function run(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, ["--import", guard, cli, "install", ...args], {
    cwd: home, encoding: "utf8",
    env: { HOME: home, USERPROFILE: home, PATH: dirname(process.execPath), SYNTHETIC_AUTH: "never-print", ...env },
  });
  expect(result.stderr + result.stdout).not.toContain("never-print");
  expect(result.stdout).not.toContain("Done:");
  return result;
}

test("generic gives separate instructions with no automatic install or credential lookup", () => {
  const result = run(["--host", "generic", "--yes"]);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Manual setup only");
  expect(result.stdout).toContain("Streamable HTTP");
  expect(result.stdout.split("\n")).toContain(cloud);
  expect(result.stdout).toContain("Browser sign-in");
  expect(result.stdout).toContain("Authorization: Bearer <agent API key>");
  expect(readdirSync(home)).toEqual([]);
});

test("OAuth for stdio is a pinned third-party command and separate arguments, including the exact URL", () => {
  const result = run(["--host", "generic", "--auth", "oauth", "--tools", "full"]);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Command: npx");
  expect(result.stdout).toContain('Arguments: ["-y","mcp-remote@0.16.6","' + cloud + '/full","--transport","http-only"]');
  expect(result.stdout).toContain("caches authorization");
  expect(result.stdout).not.toMatch(/Authorization:|MIRABASE_AGENT_AUTH/u);
  expect(readdirSync(home)).toEqual([]);
});

test("explicit endpoint and agent-key instructions win over settings, even with a detected client", () => {
  mkdirSync(join(home, ".cursor"));
  const file = join(home, ".cursor", "mcp.json");
  writeFileSync(file, "{}");
  const url = "https://tools.example.com/custom/mcp?toolsets=core,memory";
  const result = run(["--host", "generic", "--auth", "key", "--key-env", "SYNTHETIC_AUTH", "--write-key", "--yes", "--url", url],
    { MIRABASE_API_URL: "invalid" });
  expect(result.status).toBe(0);
  expect(result.stdout.split("\n")).toContain(url);
  expect(result.stdout).toContain("node /absolute/path/mirabase-stdio.mjs");
  expect(result.stdout).toContain("MIRABASE_MCP_URL=" + url);
  expect(result.stdout).toContain("MIRABASE_AGENT_AUTH");
  expect(result.stdout).not.toMatch(/OAuth|mcp-remote/u);
  expect(readFileSync(file, "utf8")).toBe("{}");
  expect(readdirSync(home, { recursive: true })).toHaveLength(2);
});

test.each(["emacs", "cursor,emacs", "cursor,generic"])("unknown or mixed selection %s never installs a subset", (hosts) => {
  const result = run(["--hosts", hosts, "--yes", "--api-url", "http://127.0.0.1:4010/local/", "--tools", "lean"]);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain(hosts.includes("emacs") ? "Unknown host: emacs" : "on its own");
  expect(result.stdout.split("\n")).toContain("http://127.0.0.1:4010/local/mcp/lean");
  expect(result.stdout).not.toContain("OAuth");
  expect(readdirSync(home)).toEqual([]);
});

test("without detected clients, explain how to configure the self-hosted endpoint before any key checks", () => {
  const result = run(["--auth", "key", "--yes"], { MIRABASE_API_URL: "https://example.com/staging/" });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("No supported agent host was found");
  expect(result.stdout.split("\n")).toContain("https://example.com/staging/mcp");
  expect(readdirSync(home)).toEqual([]);
});

test.each(["https://name:never-print@example.com/mcp", "https://example.com/mcp?key=never-print",
  "https://example.com/mcp#never-print", "https://example.com/mb_live_never-print/mcp"])("refuse private URLs without logging them", (url) => {
  expect(run(["--host", "generic", "--url", url]).status).toBe(2);
  expect(readdirSync(home)).toEqual([]);
});

test("manual display rules do not reject a named client's preconfigured custom endpoint", () => {
  const url = "https://tools.example.com/mcp?workspace=sample";
  const result = run(["--host", "cursor", "--auth", "key", "--key-env", "UNUSED", "--no-verify", "--dry-run", "--url", url]);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain(url);
  expect(readdirSync(home)).toEqual([]);
});
