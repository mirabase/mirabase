import { describe, expect, test } from "vitest";

import { canonicalJson, copyMember, isEmptyAt, memberAt, readJson, removeMember, setMember } from "../src/jsonc.js";

const ENTRY = { url: "https://api.mirabase.io/mcp/lean", headers: { Authorization: "Bearer ${env:MIRABASE_AUTH}" } };
const PATH = ["mcpServers", "mirabase"];

const FILES: Record<string, string> = {
  plain: '{\n  "mcpServers": {\n    "other": {\n      "url": "https://example.com/mcp"\n    }\n  },\n  "theme": "dark"\n}\n',
  "tabs, no final line break": '{\n\t"mcpServers": {\n\t\t"other": { "url": "https://example.com/mcp" }\n\t}\n}',
  "four spaces and Windows line ends": '{\r\n    "mcpServers": {\r\n        "other": {}\r\n    }\r\n}\r\n',
  comments: '// mine\n{\n  /* servers */\n  "mcpServers": {\n    // "old": {},\n    "other": { "url": "https://example.com//mcp" } // keep, "x": {\n    // after\n  }\n}\n// end\n',
  "trailing commas": '{\n  "mcpServers": {\n    "other": { "a": [1, 2,], }, // note\n  },\n}\n',
  "one line": '{"mcpServers":{"a":{"url":"x"},"other":{"url":"https://example.com"}},"n":12345678901234567890}',
  "one line with spaces": '{ "mcpServers": { "a": { "url": "x" }, "other": {} } }\n',
  "a byte order mark": '\ufeff{\n  "mcpServers": {\n    "other": {}\n  }\n}\n',
  "an escaped quote and a key like ours": '{\n  "a\\"b": "}\\\\",\n  "mcpServers": {\n    "mirabase2": {}\n  }\n}\n',
};

describe("setting and removing one member", () => {
  for (const [name, text] of Object.entries(FILES)) {
    test(`${name}: only the entry is added, and taking it out gives the file back`, () => {
      const added = setMember(text, PATH, ENTRY) as string;
      expect(memberAt(readJson(added), PATH)).toEqual(ENTRY);
      const before = readJson(text) as { mcpServers: object };
      expect(readJson(added)).toEqual({ ...before, mcpServers: { ...before.mcpServers, mirabase: ENTRY } });
      expect(added.includes("\r\n")).toBe(text.includes("\r\n"));
      expect(added.replaceAll("\r\n", "").includes("\n")).toBe(text.replaceAll("\r\n", "").includes("\n"));
      expect(setMember(added, PATH, ENTRY)).toBe(added);
      expect(removeMember(added, PATH)).toBe(text);
    });
  }

  test("the new entry follows the file's indentation, below the comment on the last line", () => {
    expect(setMember(FILES.comments, PATH, { url: "u" })).toBe(
      '// mine\n{\n  /* servers */\n  "mcpServers": {\n    // "old": {},\n    "other": { "url": "https://example.com//mcp" }, // keep, "x": {\n    "mirabase": {\n      "url": "u"\n    }\n    // after\n  }\n}\n// end\n',
    );
  });

  test("a section that is not there is added, in an empty file too", () => {
    expect(setMember(undefined, PATH, { url: "u" })).toBe('{\n  "mcpServers": {\n    "mirabase": {\n      "url": "u"\n    }\n  }\n}\n');
    expect(setMember(" \n", PATH, { url: "u" })).toBe(setMember(undefined, PATH, { url: "u" }));
    expect(readJson(setMember("{}\n", PATH, ENTRY) as string)).toEqual({ mcpServers: { mirabase: ENTRY } });
    const noted = '{\n  // nothing yet\n}\n';
    const added = setMember(noted, PATH, ENTRY) as string;
    expect(added).toContain("// nothing yet\n");
    expect(removeMember(added, ["mcpServers"])).toContain("// nothing yet");
  });

  test("a change inside the entry leaves its comments and its other settings", () => {
    const text = '{\n  "mcpServers": {\n    "mirabase": {\n      // my server\n      "url": "https://api.mirabase.io/mcp/lean",\n      "headers": { "Authorization": "Bearer ${env:OLD}" }, // key\n      "disabled": false\n    }\n  }\n}\n';
    expect(setMember(text, PATH, { ...ENTRY, disabled: false })).toBe(text.replace("OLD", "MIRABASE_AUTH"));
  });

  test("the first, middle and last member go without a trace; the others stay", () => {
    const text = '{\n  "s": {\n    "a": 1, // one\n    "b": 2,\n    "c": 3 // three\n  }\n}\n';
    expect(removeMember(text, ["s", "b"])).toBe('{\n  "s": {\n    "a": 1, // one\n    "c": 3 // three\n  }\n}\n');
    for (const key of ["a", "b", "c"]) {
      const { [key]: _, ...rest } = { a: 1, b: 2, c: 3 } as Record<string, number>;
      expect(readJson(removeMember(text, ["s", key]) as string)).toEqual({ s: rest });
      expect(readJson(removeMember('{"s":{"a":1,"b":2,"c":3}}', ["s", key]) as string)).toEqual({ s: rest });
    }
    expect(removeMember(text, ["s", "x"])).toBe(text);
    expect(removeMember(text, ["x", "y"])).toBe(text);
  });

  test("what cannot be edited is refused", () => {
    for (const text of ["{ not json", "[]", '"text"', '{"mcpServers": []}', '{"mcpServers": null}', '{"a":1}}', "{,}", '{"a":1 /* open']) expect(setMember(text, PATH, ENTRY), text).toBeUndefined();
  });

  test("a value is copied as it is written, comments included, and an item goes back into its list", () => {
    const from = '{\n  "servers": {\n    "a": {}, // first\n    "mirabase": {\n      // mine\n      "url": "u",\n    },\n  },\n  "inputs": [\n    { "id": "x" }, // x\n    { "id": "y" }\n  ]\n}\n';
    const without = removeMember(removeMember(from, ["servers", "mirabase"]) as string, ["inputs", "1"]) as string;
    expect(readJson(without)).toEqual({ servers: { a: {} }, inputs: [{ id: "x" }] });
    expect(without).toContain("// x\n");
    const back = copyMember(without, ["servers", "mirabase"], from) as string;
    expect(copyMember(back, ["inputs", "1"], from)).toBe(from);
  });

  test("empty means no member and no comment", () => {
    expect(isEmptyAt("{ }\n", [])).toBe(true);
    expect(isEmptyAt("// mine\n{}\n", [])).toBe(false);
    expect(isEmptyAt('{"a":{}}', ["a"])).toBe(true);
    expect(isEmptyAt('{"a":{/* x */}}', ["a"])).toBe(false);
    expect(isEmptyAt('{"a":1}', [])).toBe(false);
  });

  test("the order of keys does not make a difference, the values do", () => {
    expect(canonicalJson({ b: [1, { d: 1, c: 2 }], a: null })).toBe(canonicalJson({ a: null, b: [1, { c: 2, d: 1 }] }));
    expect(canonicalJson({ a: [1, 2] })).not.toBe(canonicalJson({ a: [2, 1] }));
  });

  // With a pattern that has more than one way to match, this took hours: each character doubled the time.
  test("a file with a closing quote missing is refused at once", () => {
    const broken = `{"mcpServers": {"a": "${"x".repeat(5000)}\n}}`;
    expect(readJson(broken)).toBeUndefined();
    expect(setMember(broken, ["mcpServers", "mirabase"], {})).toBeUndefined();
  });
});
