// Runs smoke.mjs and ../quickstart.sh against addresses the key must not reach: no engine, no request leaves this machine.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const KEY = "mb_agent_should_not_leak";
const REFUSED = [
  "http://kb.example.com",
  "http://10.0.0.5:4010",
  "http://127.0.0.1.example.com",
  "http://localhost@kb.example.com",
  "ftp://127.0.0.1",
];
const ALLOWED = ["https://kb.example.com", "http://localhost:4010", "http://127.0.0.2:4010", "http://[::1]:4010/"];

/** Runs a command to its end; it never rejects, because a non-zero exit is what most of these tests expect. */
const run = (command, args, env) =>
  new Promise((resolve) => {
    execFile(command, args, { env: { ...process.env, ...env }, encoding: "utf8", timeout: 20_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code : 0, output: stdout + stderr });
    });
  });

// Replaces fetch before smoke.mjs runs: each request is printed instead of sent.
const PRINT_FETCH = `data:text/javascript,${encodeURIComponent('globalThis.fetch = async (url) => { console.log("REQUEST " + url); throw new Error("offline"); };')}`;
const smokeOffline = (url) => run(process.execPath, ["--import", PRINT_FETCH, join(here, "smoke.mjs")], { MIRABASE_API_URL: url, AGENT_KEY: KEY });

test("smoke.mjs sends the key only to https or to plain http on this machine", async () => {
  for (const url of [...REFUSED, "not a url", "https://user:pw-secret@kb.example.com", "https://kb.example.com/?token=pw-secret", "https://kb.example.com#"]) {
    const { code, output } = await smokeOffline(url);
    assert.equal(code, 1, url);
    assert.match(output, /MIRABASE_API_URL (?:must|is not)/u, url);
    assert.doesNotMatch(output, /REQUEST|pw-secret|mb_agent/u, url);
  }
  for (const url of ALLOWED) {
    assert.ok((await smokeOffline(url)).output.includes(`REQUEST ${url.replace(/\/$/u, "")}/mcp\n`), url);
  }
});

async function smokeAgainst({
  redirected, location, written = "ver-12", read = "ver-12", head = "ver-12", status = 200,
  text, conflict, proposal, citations, kind = "agent", key = { allowed_space_ids: ["col_test"] },
}) {
  const seen = [];
  const writes = [];
  const targets = [];
  const tools = ["mira.files.write", "mira.files.read", "mira.search", "mira.whoami"].map((name) => ({ name }));
  if (citations) tools.push({ name: "mira.answer" });
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const message = raw ? JSON.parse(raw) : { method: req.method };
    seen.push(message.params?.name ?? message.method);
    if (message.method === redirected) return res.writeHead(307, { location }).end();
    if (req.method === "HEAD") targets.push(req.url);
    if (message.params?.name === "mira.files.write" || message.params?.name === "mira.files.read") targets.push(message.params.arguments.space_id);
    if (message.params?.name === "mira.answer") targets.push(message.params.arguments.space_ids);
    if (req.method === "HEAD") return res.writeHead(status, head === null ? {} : { "mirabase-version-id": head }).end();
    let result = {};
    if (message.method === "tools/list") result = { tools };
    if (message.params?.name === "mira.files.write") {
      writes.push(message.params.arguments);
      result = conflict
        ? { isError: true, _meta: { "dev.mirabase/error": { status: 412, code: "precondition_failed", current_version_id: conflict } } }
        : { structuredContent: { version_id: written, applied: !proposal } };
    }
    if (message.params?.name === "mira.files.read") {
      result = { structuredContent: { version_id: read, text: text ?? writes[0]?.content.trimEnd() } };
    }
    if (message.params?.name === "mira.whoami") {
      result = { structuredContent: { principal: { kind }, key, effective_capabilities: citations ? ["knowledge:answer"] : [] } };
    }
    if (message.params?.name === "mira.answer") result = { structuredContent: { status: "answered", answer: "See /mcp-smoke/decision.md", citations } };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const env = { MIRABASE_API_URL: `http://127.0.0.1:${server.address().port}`, AGENT_KEY: KEY };
    return { ...await run(process.execPath, [join(here, "smoke.mjs")], env), seen, writes, targets };
  } finally {
    server.close();
  }
}

test("smoke.mjs follows no redirect with the key, over MCP or REST", async () => {
  for (const redirected of ["initialize", "HEAD"]) {
    const elsewhere = [];
    const other = http.createServer((req, res) => {
      elsewhere.push(`${req.method} ${req.url}`);
      res.end("{}");
    });
    await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve));
    try {
      const { code, seen } = await smokeAgainst({ redirected, location: `http://127.0.0.1:${other.address().port}/elsewhere` });
      assert.equal(code, 1, redirected);
      assert.equal(seen.at(-1), redirected);
      assert.deepEqual(elsewhere, [], redirected);
    } finally {
      other.close();
    }
  }
});

test("smoke.mjs stops before writing unless the agent key is limited to one Space", async () => {
  const invalidScopes = [[], ["col_a", "col_b"], ["  "], [null], "x"];
  const badKeys = invalidScopes.map((allowed_space_ids) => ({ key: { allowed_space_ids } }));
  for (const options of [{ kind: "human" }, { key: {} }, ...badKeys]) {
    const { code, output, seen } = await smokeAgainst(options);
    assert.equal(code, 1);
    assert.match(output, /agent key limited to one Space/u);
    assert.deepEqual(seen, ["initialize", "tools/list", "mira.whoami"]);
  }
});

test("smoke.mjs accepts the same version in the write receipt, read and HEAD", async () => {
  const { code, output, seen, writes } = await smokeAgainst({});
  assert.equal(code, 0, output);
  assert.equal(writes[0].create_only, true);
  assert.ok(seen.includes("HEAD"));
  assert.match(output, /smoke passed/u);
});

test("smoke.mjs only reuses its own sample and never overwrites or prints another file", async () => {
  for (const text of [undefined, "private note"]) {
    const { code, output, writes } = await smokeAgainst({ conflict: "ver-12", text });
    assert.equal(writes.length, 1);
    assert.equal(writes[0].create_only, true);
    assert.doesNotMatch(output, /private note/u);
    if (text === undefined) {
      assert.equal(code, 0, output);
      assert.match(output, /Reused existing sample/u);
    } else {
      assert.equal(code, 1);
      assert.match(output, /separate test Space/u);
      assert.doesNotMatch(output, /smoke passed/u);
    }
  }
});

test("smoke.mjs requires the path and version in the same citation when answers are enabled", async () => {
  const sample = { path: "/mcp-smoke/decision.md", version_id: "ver-12" };
  const stale = await smokeAgainst({ citations: [{ ...sample, version_id: "ver-11" }, { ...sample, path: "/other.md" }] });
  assert.equal(stale.code, 1);
  assert.match(stale.output, /cite/u);
  const fresh = await smokeAgainst({ citations: [sample] });
  assert.equal(fresh.code, 0, fresh.output);
  assert.deepEqual(fresh.seen, ["initialize", "tools/list", "mira.whoami", "mira.files.write", "mira.files.read", "HEAD", "mira.answer"]);
  assert.deepEqual(fresh.targets, ["col_test", "col_test", "/v2/spaces/col_test/files?path=%2Fmcp-smoke%2Fdecision.md", ["col_test"]]);
});

for (const [reason, options, error] of [
  ["HEAD fails despite a matching header", { status: 404 }, /HTTP 404/u],
  ["version header is missing", { head: null, text: "null" }, /version/iu],
  ["all three version IDs are empty", { written: "", read: "", head: "" }, /version/iu],
  ["only the file text matches the receipt and HEAD", { read: "ver-99", text: "See ver-12" }, /version/iu],
  ["only part of the read version matches", { head: "ver-1" }, /version/iu],
  ["another writer intervenes before the read", { written: "ver-10" }, /version/iu],
  ["a pre-existing version changes before the read", { conflict: "ver-10" }, /version/iu],
  ["the write is a proposal", { proposal: true }, /direct write/u],
]) {
  test(`smoke.mjs fails when ${reason}`, async () => {
    const { code, output } = await smokeAgainst(options);
    assert.equal(code, 1);
    assert.match(output, error);
    assert.doesNotMatch(output, /smoke passed/u);
  });
}

test("quickstart.sh sends the key only to https or to plain http on this machine", { skip: process.platform === "win32" }, async () => {
  const bin = mkdtempSync(join(tmpdir(), "quickstart-"));
  const log = join(bin, "requests");
  try {
    // A curl that records its arguments instead of sending anything.
    writeFileSync(join(bin, "curl"), `#!/bin/sh\necho "$@" >>"${log}"\nexit 22\n`);
    chmodSync(join(bin, "curl"), 0o755);
    const quickstart = (url) =>
      run("bash", [join(here, "..", "quickstart.sh")], { PATH: `${bin}${delimiter}${process.env.PATH}`, MIRABASE_API_URL: url, MIRABASE_API_KEY: KEY });
    for (const url of REFUSED) {
      const { code, output } = await quickstart(url);
      assert.equal(code, 1, url);
      assert.match(output, /MIRABASE_API_URL must be https/u, url);
      assert.ok(!existsSync(log), url);
    }
    for (const url of ALLOWED) {
      await quickstart(url);
      assert.ok(readFileSync(log, "utf8").includes(`${url}/v2/spaces/default/files`), url);
      rmSync(log);
    }
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});
