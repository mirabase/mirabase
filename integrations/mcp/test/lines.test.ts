import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, test } from "vitest";

import { type InstallEnvironment, type InstallOptions, install } from "../src/install.js";
import { describeStep } from "../src/interactive.js";
import { changedLines } from "../src/lines.js";
import { describeUndo, undo } from "../src/undo.js";

// What the plan and undo show of a configuration file. All secrets here are made up.

type Format = "json" | "toml" | "cordis";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc-DEF_123";
const SECRET = "q7Zk92mLs";

const added = (text: string, format: Format) =>
  changedLines(undefined, text, { format })
    .slice(1)
    .map((line) => line.slice(2))
    .join("\n");

describe("which lines", () => {
  test("a line that changes stands as it was and as it will be; what is the same is left out", () => {
    const before = "a = true\nb = true\nc = true\nd = true\n";
    const after = "a = true\nb = false\nc = true\nd = true\ne = true\n";
    expect(changedLines(before, after, { format: "toml" })).toEqual(["line 2:", "- b = true", "+ b = false", "line 5:", "+ e = true"]);
    expect(changedLines("a = true\n", undefined, { format: "toml" })).toEqual(["line 1:", "- a = true"]);
  });

  test("a long line is cut to the part that differs", () => {
    const many = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`name-${String(index)}`, true]));
    const one = (extra: object) => JSON.stringify({ ...many, ...extra, last: many });
    const [, gone, come] = changedLines(one({ mcpServers: {} }), one({ mcpServers: { mirabase: true } }), { format: "json" });
    expect((gone as string).length + (come as string).length).toBeLessThan(200);
    expect(come).toContain('"mirabase":true');
    // Also when what differs is hidden.
    const [, , other] = changedLines(one({ "X-Key": "one" }), one({ "X-Key": "two" }), { format: "json" });
    expect((other as string).length).toBeLessThan(200);
    expect(other).toContain('"X-Key":"<hidden>"');
  });

  test("a very long value is read in one pass", () => {
    const before = `- a: x${" ".repeat(200_000)}'`;
    const start = performance.now();
    expect(changedLines(before, `${before}y`, { format: "cordis" }).join("\n")).toContain("<hidden>");
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});

describe("what is shown of a line", () => {
  test.each<[Format, string]>([
    ["json", '{"Authorization": "Bearer ${env:MIRABASE_AUTH}", "url": "https://api.mirabase.io/mcp/lean"}'],
    ["json", '{"headers": {"Authorization": "Bearer {env:AGENT_KEY}", "X-Team": "${TEAM}"}}'],
    ["json", '{"type": "http", "tools": ["*"], "enabled": true, "oauth": false, "timeout": 30000, "url": "http://127.0.0.1:4379/mcp"}'],
    ["json", '{"command": "npx", "args": ["-y", "mcp-remote@latest", "--header", "Authorization:${AUTH_HEADER}"]}'],
    ["toml", 'bearer_token_env_var = "MIRABASE_API_KEY"'],
    ["toml", "startup_timeout_sec = 20"],
    ["toml", "[mcp_servers.mirabase.env_http_headers]"],
    ["toml", 'env_http_headers = { "X-Key" = "MY_KEY" }'],
  ])("%s, all of it: %s", (format, line) => {
    expect(added(line, format)).toBe(line);
  });

  test("of an address, the server and the usual parts of a path", () => {
    expect(added('url = "https://user:pw@h.test/mcp?token=abc#d"', "toml")).toBe('url = "https://<hidden>@h.test/mcp?<hidden>#<hidden>"');
    expect(added('url = "https://h.test/v1/q7Zk92mL/mcp"', "toml")).toBe('url = "https://h.test/v1/<hidden>/mcp"');
  });

  test("the names of the entry and of its fields", () => {
    const entry = (comment: string, value: string) =>
      `{\n  "mcpServers": {\n    // ${comment}\n    "mirabase": { "command": "${value}", "args": ["--pat", "${value}"], "env": { "MY_TOKEN": "${value}" } }\n  }\n}`;
    expect(added(entry(JWT, SECRET), "json")).toBe(entry("<hidden>", "<hidden>"));
    const text = (hidden: string) => `a = """\n${hidden}\n"""  # ${hidden}`;
    expect(added(text(SECRET), "toml")).toBe(text("<hidden>"));
  });
});

describe("nothing else of what the person wrote", () => {
  const cases: [Format, string, string][] = [
    ["json", "a comment", `{\n  // old ${JWT}\n  "url": "https://h.test/mcp" // ${SECRET}\n}`],
    ["json", "a comment of several lines", `{\n  /* old\n  ${SECRET}\n  "token": "${JWT}" */\n  "a": true\n}`],
    ["json", "values after an option", `{ "args": ["-k", "${SECRET}", "-p", "npx", "--pat", "${JWT}", "-p${SECRET}", "--key=${SECRET}", "${SECRET}"] }`],
    ["json", "fields of any name", `{ "bearer": "${SECRET}", "pat": "hunter", "note": "${SECRET}", "pin": 736251, "type": "${SECRET}", "command": "${SECRET}", "list": [["${SECRET}"]] }`],
    ["json", "a name", `{ "${SECRET}": true, "Authorization: Bearer ${SECRET}": true }`],
    ["json", "a variable that is none", `{ "Authorization": "Bearer \${mb_live_${SECRET}}", "a": "\${X:-${SECRET}}", "b": "$${SECRET}", "c": "<${SECRET}>" }`],
    [
      "json",
      "addresses",
      `{ "url": "https://h.test/${SECRET}/mcp", "a": "https://${SECRET}@h.test", "b": "https://u:${SECRET}/x@h.test/", "c": "postgres://u:${SECRET}@h.test/db", "d": "https://h.test/mcp#${SECRET}", "e": "https://${SECRET}.h.test/mcp" }`,
    ],
    ["json", "words that are shown elsewhere", '{ "headers": { "X-Key": "npx" }, "env": { "PASS": "http" }, "api_key": "stdio" }'],
    ["json", "a file that is not JSON", `{ "a": "${SECRET}" "b": ${SECRET} }`],
    ["toml", "comments", `# old ${JWT}\nurl = "https://h.test/mcp" # ${SECRET}\n[a] # ${SECRET}`],
    ["toml", "strings of several lines", `[mcp_servers.mirabase]\nnote = """\nurl = "${SECRET}"\n${SECRET}\n# ${JWT}"""\nother = '''${SECRET}\n[${SECRET}]'''`],
    ["toml", "bare values, names and lists", `pin = 736251\n"${SECRET}" = true\n${SECRET} = 1\na = [\n  "-k", # ${SECRET}\n  "${SECRET}",\n]\nbearer_token_env_var = "${SECRET}"\nb = { pat = '${SECRET}' }`],
    ["toml", "text that is not TOML", `${SECRET}\n= ${SECRET}\na = "${SECRET}" ${SECRET}\nb = ${SECRET} # ${SECRET}`],
    ["toml", "a string without its end", `a = """${SECRET}\nurl = ${SECRET}`],
    ["cordis", "comments and values", `# ${JWT}\n- insert:\n    - id: ${SECRET} # ${SECRET}\n      pat: ${SECRET}\n      k: "${SECRET}"\n      j: '${SECRET}'`],
    [
      "cordis",
      "texts of several lines",
      `- a: |\n    ${SECRET}\n    url: ${SECRET}\n\n    word${SECRET}: x\n  b: !!js >-\n    ${SECRET}\n  c: "x\n    ${SECRET}: y"\n  d: { e: ${SECRET},\n    ${SECRET}: f }\n  g: plain\n    ${SECRET}`,
    ],
  ];
  test.each(cases)("%s: %s", (format, _, content) => {
    for (const lines of [changedLines(undefined, content, { format }), changedLines(content, undefined, { format }), changedLines(content.replaceAll("\n", "\r\n"), undefined, { format })]) {
      const shown = lines.join("\n");
      expect(lines).toHaveLength(content.split("\n").length + 1);
      expect(shown).toContain("<hidden>");
      for (const part of [SECRET, JWT, "eyJ", "736251", "hunter", '"npx"', '"http"', '"stdio"', "\r"]) expect(shown).not.toContain(part);
    }
  });
});

describe("in the plan and in undo", () => {
  let home: string;
  let environment: InstallEnvironment;
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "mirabase-lines-home-")));
    environment = { home, platform: "darwin", env: {}, cwd: home };
  });
  const seed = (path: string, text: string) => {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), text);
  };
  const hosts = ["codex", "copilot-cli", "deepseek-harness"] as const;
  const plan = (options: InstallOptions) =>
    install(environment, { hosts, ...options, dryRun: true })
      .map((step) => describeStep(step))
      .join("\n");

  beforeEach(() => {
    seed(
      ".codex/config.toml",
      `[mcp_servers.mirabase]\n# old key ${SECRET}\ncommand = "npx" # ${JWT}\nargs = ["-k", "${SECRET}"]\n\n[mcp_servers.mirabase.env]\nNOTE = """\n${SECRET}\n"""\n`,
    );
    seed(
      ".copilot/mcp-config.json",
      `{ "mcpServers": {\n  "mirabase": {\n    // ${JWT}\n    "url": "https://old.example/${SECRET}/mcp",\n    "bearer": "${SECRET}", "pat": "${SECRET}"\n  }\n} }\n`,
    );
  });

  test("an entry that is replaced shows its fields and none of its secrets", () => {
    const before = plan({});
    install(environment, { hosts });
    const back = undo(environment, { dryRun: true })
      .map((step) => describeUndo(step))
      .join("\n");
    for (const shown of [before, back]) {
      for (const secret of [SECRET, JWT]) expect(shown).not.toContain(secret);
      for (const part of [
        "# <hidden>",
        'command = "npx"',
        'args = ["-k", "<hidden>"]',
        'NOTE = """',
        '"url": "https://old.example/<hidden>/mcp"',
        '"bearer": "<hidden>", "pat": "<hidden>"',
        'bearer_token_env_var = "MIRABASE_API_KEY"',
        "transport: streamable-http",
        "# >>> mirabase: Mirabase MCP server",
        "process.env.MIRABASE_API_KEY",
      ])
        expect(shown).toContain(part);
    }
  });

  test("what this run writes is shown as it is, whatever names and address were chosen", () => {
    const shown = plan({ keyEnv: "AGENT2024X_KEY", name: "mira-2024a", apiUrl: "https://kb.example/team-9x7" });
    for (const part of [
      '+ bearer_token_env_var = "AGENT2024X_KEY"',
      "+ [mcp_servers.mira-2024a]",
      '"url": "https://kb.example/team-9x7/mcp/lean"',
      '"Authorization": "Bearer ${AGENT2024X_KEY}"',
      "+         serverName: mira-2024a",
      "process.env.AGENT2024X_KEY",
      "+ # >>> mira-2024a: Mirabase MCP server",
    ])
      expect(shown).toContain(part);
  });

  test("a variable's name that does not look like one is not repeated when Cursor's entry is updated", () => {
    const Authorization = `Bearer \${env:mb_live_${SECRET}_KEY}`;
    seed(".cursor/mcp.json", JSON.stringify({ mcpServers: { mirabase: { url: "https://api.mirabase.io/mcp/lean", headers: { Authorization } } } }));
    for (const existing of [undefined, "keep"] as const) expect(plan({ hosts: ["cursor"], existing })).not.toContain(SECRET);
  });
});
