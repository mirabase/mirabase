import { describe, expect, test } from "vitest";

import { editToml, readToml, restoreToml } from "../src/toml.js";

const URL = "https://api.mirabase.io/mcp/lean";
const TABLE = `[mcp_servers.mirabase]\nurl = "${URL}"\nbearer_token_env_var = "MIRABASE_API_KEY"\n`;
const SIGN_IN = `[mcp_servers.mirabase]\nurl = "${URL}"\n`;
const text = (before: string | undefined, table = TABLE) => editToml(before, "mirabase", table)?.text;

describe("Codex's config.toml as text", () => {
  test("a table for the same server keeps the person's settings, sub-tables and comments", () => {
    const before = `# top
[mcp_servers.mirabase] # mine
url = "https://api.mirabase.io/mcp" # the full list
# slow network
tool_timeout_sec = 90
enabled_tools = [
  "mira.search", # one
  "mira.read",
]

[mcp_servers.mirabase.tools."mira.search"]
approval_mode = "approve"

[profiles.work]
model = "x"
`;
    const after = text(before) as string;
    expect(after).toBe(before.replace('url = "https://api.mirabase.io/mcp" # the full list', `url = "${URL}"\nbearer_token_env_var = "MIRABASE_API_KEY"`));
    expect(text(after)).toBe(after);
  });

  test("a key in the file gives way to a variable, and a variable to sign-in, also as a table of headers", () => {
    const inline = `[mcp_servers.mirabase]\nurl = "${URL}"\nhttp_headers = { Authorization = "Bearer k" }\nstartup_timeout_sec = 5\n`;
    expect(text(inline)).toBe(`[mcp_servers.mirabase]\nurl = "${URL}"\nbearer_token_env_var = "MIRABASE_API_KEY"\nstartup_timeout_sec = 5\n`);
    const table = `a = 1\n\n${SIGN_IN}\n[mcp_servers.mirabase.http_headers]\nAuthorization = "Bearer k"\n\n[mcp_servers.mirabase.tools.x]\napproval_mode = "approve"\n\n[z]\nb = 2\n`;
    expect(text(table)).toBe(`a = 1\n\n${TABLE}\n[mcp_servers.mirabase.tools.x]\napproval_mode = "approve"\n\n[z]\nb = 2\n`);
    expect(text(TABLE, SIGN_IN)).toBe(SIGN_IN);
    // Headers of the person's own stay.
    const team = `${SIGN_IN}http_headers = { "X-Team" = "a" }\n`;
    expect(text(team, SIGN_IN)).toBe(team);
  });

  test("oauth_resource alone is a repair", () => {
    const edit = editToml(`${SIGN_IN}oauth_resource = "${URL}"\n`, "mirabase", SIGN_IN);
    expect(edit).toEqual({ text: SIGN_IN, existing: true, repair: true });
    expect(editToml(TABLE, "mirabase", SIGN_IN)?.repair).toBe(false);
  });

  test("brackets inside strings and lists are not tables", () => {
    const before = `notify = """\n[mcp_servers.mirabase]\nurl = "no"\n"""\nmatrix = [\n[1, 2], # ]\n["[mcp_servers.mirabase]"],\n]\npath = 'C:\\'\n`;
    expect(text(before)).toBe(`${before}\n${TABLE}`);
  });

  test.each([
    ["an inline table", `mcp_servers.mirabase = { url = "u" }\n`],
    ["a dotted key", `[mcp_servers]\nmirabase.url = "u"\n`],
    ["an inline table of servers", `mcp_servers = { mirabase = { url = "u" } }\n`],
    ["the table twice", `${TABLE}\n${TABLE}`],
    ["a list of tables", `[[mcp_servers.mirabase]]\nurl = "u"\n`],
    ["a string without an end", `a = """\nx\n`],
    ["a list without an end", "a = [\n1,\n"],
  ])("%s is not edited", (_, before) => {
    expect(editToml(before, "mirabase", TABLE)).toBeUndefined();
  });

  test("line endings of Windows stay", () => {
    const before = `model = "x"\r\n\r\n[mcp_servers.mirabase]\r\nurl = "https://api.mirabase.io/mcp"\r\nenabled = true\r\n\r\n[z]\r\nb = 1\r\n`;
    const after = text(before) as string;
    expect(after.replaceAll("\r\n", "")).not.toContain("\n");
    expect(after).toContain(`url = "${URL}"\r\nbearer_token_env_var = "MIRABASE_API_KEY"\r\nenabled = true\r\n\r\n[z]`);
    expect(text(`a = 1\r\n`)).toBe(`a = 1\r\n\r\n${TABLE.replaceAll("\n", "\r\n")}`);
  });

  test("taking the table out, or putting the earlier one back, leaves the rest as it is", () => {
    const rest = `# top\nmodel = "x"\n\n# servers\n[mcp_servers.other]\ncommand = "o"\n`;
    expect(restoreToml(text(rest) as string, "mirabase", undefined)).toBe(rest);
    const later = `${text(rest) as string}\n# added later\n[projects."/w"]\ntrust_level = "trusted"\n`;
    expect(restoreToml(later, "mirabase", undefined)).toBe(`${rest}\n# added later\n[projects."/w"]\ntrust_level = "trusted"\n`);

    const old = `a = 1\n\n[mcp_servers.mirabase]\nurl = "https://old.example/mcp" # old\n\n[mcp_servers.mirabase.http_headers]\nX = "1"\n\n[z]\nb = 2\n`;
    const replaced = text(old) as string;
    expect(replaced).not.toContain("old.example");
    expect(restoreToml(replaced, "mirabase", old)).toBe(old);
    expect(restoreToml(replaced.replace("a = 1", "a = 3"), "mirabase", old)).toBe(old.replace("a = 1", "a = 3"));
    expect(readToml(replaced, "mirabase")).toBe(TABLE.trimEnd());
    expect(readToml(rest, "mirabase")).toBe("");
  });

  test("a name with a closing quote missing does not hold the installer up", () => {
    expect(text(`"${"x".repeat(5000)}\nurl = "u"\n`)).toContain(TABLE);
    expect(text(`["${"x".repeat(5000)}\nurl = "u"\n`)).toBeUndefined();
  });

  describe("the person's own headers stay", () => {
    const KEYED = `[mcp_servers.mirabase]\nurl = "${URL}"\nhttp_headers = { Authorization = "Bearer new" }\n`;
    const head = `[mcp_servers.mirabase]\nurl = "${URL}"\n`;
    test("on one line", () => {
      const before = `${head}http_headers = { "X-Team" = "a, }", Authorization = "Bearer old" } # mine\n`;
      expect(text(before, KEYED)).toBe(`${head}http_headers = { "X-Team" = "a, }", Authorization = "Bearer new" }\n`);
      expect(text(text(before, KEYED), KEYED)).toBe(text(before, KEYED));
      expect(text(before, SIGN_IN)).toBe(`${head}http_headers = { "X-Team" = "a, }" }\n`);
      expect(text(`${head}env_http_headers = { X = "Y", authorization = "Z" }\n`)).toBe(
        `${head}bearer_token_env_var = "MIRABASE_API_KEY"\nenv_http_headers = { X = "Y" }\n`,
      );
    });
    test("in a table of their own", () => {
      const table = '\n[mcp_servers.mirabase.http_headers]\n"X-Team" = "a" # mine\n';
      const before = `${head}${table}Authorization = "Bearer old"\n\n[x]\ny = 1\n`;
      expect(text(before, SIGN_IN)).toBe(`${head}${table}\n[x]\ny = 1\n`);
      expect(text(before, KEYED)).toBe(`${head}${table}Authorization = "Bearer new"\n\n[x]\ny = 1\n`);
      expect(text(`${head}${table}`, KEYED)).toBe(`${head}${table}Authorization = "Bearer new"\n`);
      expect(text(`${head}\n[mcp_servers.mirabase.http_headers]\nAuthorization = "Bearer old"\n`, SIGN_IN)).toBe(head);
    });
    test("written as http_headers.Name, the file is left to the person", () => {
      expect(text(`${head}http_headers.Authorization = "Bearer old"\n`, KEYED)).toBeUndefined();
    });
  });

  test("a file with Windows line endings and none at its end stays valid", () => {
    const before = '[mcp_servers.mirabase]\r\nurl = "https://other.example/mcp"\r\nenabled = true';
    const after = text(before) as string;
    expect(after.endsWith('"')).toBe(true);
    expect(restoreToml(after, "mirabase", before)).toBe(before);
    const last = `[mcp_servers.mirabase]\r\nurl = "${URL}"\r\nenabled = true\r\n[mcp_servers.mirabase.http_headers]\r\nAuthorization = "a"`;
    expect(text(last, SIGN_IN)).not.toMatch(/\r(?!\n)/u);
  });
});
