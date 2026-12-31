import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../connect.mjs", import.meta.url));
const secrets = /admin-secret|agent-secret|other-secret/;
const other = { type: "http", url: "https://example.org/mcp", headers: { Authorization: "Bearer other-secret" } };
const writer = { id: "front", name: "Frontend", mcp_config: { mcpServers: { other } } };
const reviewer = { id: "review", name: "Reviewer" };

// Share one ordered trace with the API so that the tests can check when a key was revoked.
const multica = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const [group, action, id] = args;
const option = (flag) => args[args.indexOf(flag) + 1];
const agents = JSON.parse(fs.readFileSync("agents.json"));
const agent = agents.find((a) => a.id === id);
if (group !== "agent") process.exit(2);
if (action === "update") {
  const file = require("node:path").resolve(option("--mcp-config-file"));
  const config = JSON.parse(fs.readFileSync(file));
  const mode = fs.statSync(file).mode & 0o777;
  fs.appendFileSync("trace", JSON.stringify({ action, args, id, file, mode, config }) + "\\n");
  if (fs.existsSync("fail-update")) {
    console.error(JSON.stringify(config));
    process.exit(1);
  }
  agent.mcp_config = config;
  fs.writeFileSync("agents.json", JSON.stringify(agents));
  console.log(option("--output") === "table" ? agent.name : JSON.stringify(agent));
} else {
  if (option("--output") !== "json") process.exit(2);
  if (action === "list") console.log(JSON.stringify(agents.map(({ id, name }) => ({ id, name }))));
  else if (action === "get" && agent) console.log(JSON.stringify(agent));
  else process.exit(2);
}
`;

async function setup(t, agents = [writer, reviewer]) {
  const home = mkdtempSync(join(tmpdir(), "multica-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = join(home, ".config/mirabase/multica-agents.json");
  const trace = join(home, "trace");
  writeFileSync(trace, "");
  writeFileSync(join(home, "multica"), multica, { mode: 0o700 });
  writeFileSync(join(home, "agents.json"), JSON.stringify(agents));
  writeFileSync(join(home, "admin"), "admin-secret\n", { mode: 0o600 });
  const events = () => readFileSync(trace, "utf8").split("\n").filter(Boolean).map((row) => JSON.parse(row));

  let principals = 0;
  let keys = 0;
  let spaceId = "col_acme";
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const part of req) text += part;
    const action = `${req.method} ${decodeURIComponent(req.url)}`;
    if (req.headers.authorization !== "Bearer admin-secret") return res.writeHead(401).end();
    res.setHeader("Content-Type", "application/json");
    if (action === "GET /v2/spaces/ext:acme-web") return res.end(JSON.stringify({ id: spaceId }));
    appendFileSync(trace, `${JSON.stringify({ action, body: text && JSON.parse(text) })}\n`);
    if (action === "POST /v2/principals") return res.writeHead(201).end(JSON.stringify({ id: `prn_${++principals}` }));
    if (action === "POST /v2/api-keys") return res.writeHead(201).end(JSON.stringify({ id: `key_${++keys}`, token: `agent-secret-${keys}` }));
    if (action.startsWith(`PUT /v2/spaces/${spaceId}/members/`)) return res.end("{}");
    if (action.startsWith("DELETE /v2/api-keys/")) {
      if (existsSync(join(home, "fail-revoke"))) return res.writeHead(503).end("admin-secret");
      return res.end(JSON.stringify({ id: req.url.split("/").at(-1) }));
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const env = { PATH: `${home}:${process.env.PATH}`, HOME: home, TMPDIR: home, MIRABASE_API_URL: url };
  async function run(args, success = true) {
    const flags = args.includes("--dry-run") ? [] : ["--admin-key-file", join(home, "admin")];
    const result = await new Promise((resolve) => {
      execFile(process.execPath, [script, "--space", "ext:acme-web", ...flags, ...args], { cwd: home, env }, (error, out, err) => {
        resolve({ code: error?.code ?? 0, output: out + err });
      });
    });
    assert.doesNotMatch(result.output, secrets);
    assert.equal(result.code === 0, success, result.output);
    if (existsSync(state)) {
      assert.equal(statSync(state).mode & 0o777, 0o600);
      assert.doesNotMatch(readFileSync(state, "utf8"), secrets);
    }
    for (const update of events().filter((event) => event.action === "update")) {
      assert.equal(update.mode, 0o600);
      assert.equal(existsSync(update.file), false);
      assert.doesNotMatch(JSON.stringify(update.args), secrets);
    }
    return result.output;
  }
  return { home, state, events, run, url, pointSpaceAt(id) { spaceId = id; } };
}

test("each agent gets its own named key for the resolved Space and keeps other servers", async (t) => {
  const { run, state, events, url } = await setup(t);
  await run(["--all"]);
  const calls = events();
  const bodies = (action) => calls.filter((e) => e.action === action).map((e) => e.body);
  const caps = ["knowledge:read", "knowledge:write", "memory:candidate"];
  const names = ["Frontend", "Reviewer"];
  assert.deepEqual(bodies("POST /v2/principals"), names.map((display_name) => ({ kind: "agent", display_name, grant_capabilities: caps })));
  assert.deepEqual(bodies("POST /v2/api-keys"), names.map((name, i) => ({
    actor_id: `prn_${i + 1}`, name, grant_capabilities: caps, allowed_space_ids: ["col_acme"],
  })));
  const updates = calls.filter((e) => e.action === "update");
  assert.deepEqual(updates.map((u) => u.id), ["front", "review"]);
  for (const [i, update] of updates.entries()) {
    assert.deepEqual(bodies(`PUT /v2/spaces/col_acme/members/prn_${i + 1}`), [{ role: "editor", write_mode: "direct" }]);
    assert.deepEqual(update.config.mcpServers.mirabase, {
      type: "http", url: `${url}/mcp`, headers: { Authorization: `Bearer agent-secret-${i + 1}` },
    });
  }
  assert.deepEqual(updates[0].config.mcpServers.other, other);
  const saved = readFileSync(state, "utf8");
  for (const id of ["front", "review", "prn_1", "prn_2", "key_1", "key_2"]) assert.ok(saved.includes(id));
  await run(["--agent", "front", "--agent", "review"]);
  assert.deepEqual(events(), calls);
  assert.match(await run(["--agent", "front", "--read-only", "--rotate"], false), /role/);
  assert.deepEqual(events(), calls);
});

test("dry run shows only the chosen agents and needs no administrator key", async (t) => {
  const { run, state, events, home } = await setup(t, [writer, reviewer, { id: "docs", name: "Docs" }]);
  rmSync(join(home, "admin"));
  const plan = await run(["--agent", "review", "--agent", "docs", "--dry-run"]);
  assert.match(plan, /review/i);
  assert.match(plan, /docs/i);
  assert.doesNotMatch(plan, /front/i);
  assert.deepEqual(events(), []);
  assert.equal(existsSync(state), false);
});

test("a redacted config requires explicit replacement, even for a viewer", async (t) => {
  const { run, events } = await setup(t, [{ ...reviewer, mcp_config_redacted: true }]);
  const args = ["--agent", "review", "--read-only"];
  assert.match(await run(args, false), /--replace-mcp/);
  assert.deepEqual(events(), []);
  await run([...args, "--replace-mcp"]);
  const body = (action) => events().find((e) => e.action === action).body;
  assert.deepEqual(body("POST /v2/principals").grant_capabilities, ["knowledge:read"]);
  assert.deepEqual(body("POST /v2/api-keys").grant_capabilities, ["knowledge:read"]);
  assert.deepEqual(body("PUT /v2/spaces/col_acme/members/prn_1"), { role: "viewer" });
  assert.equal(events().find((e) => e.action === "update").id, "review");
});

test("an existing unmanaged Mirabase entry stops the whole batch before the first write", async (t) => {
  const { run, events } = await setup(t, [writer, { ...reviewer, mcp_config: { mcpServers: { mirabase: other } } }]);
  assert.match(await run(["--all"], false), /--replace-mcp/);
  assert.deepEqual(events(), []);
});

test("a reused Space reference stops the batch before any change, even when a new agent comes first", async (t) => {
  const { run, state, events, pointSpaceAt } = await setup(t, [reviewer, writer]);
  await run(["--agent", "front"]);
  const before = readFileSync(state, "utf8");
  const calls = events();
  pointSpaceAt("col_other");
  for (const args of [["--all"], ["--all", "--rotate"], ["--agent", "front"], ["--agent", "review", "--read-only"]]) {
    assert.match(await run(args, false), /Space id changed/);
    assert.deepEqual(events(), calls);
    assert.equal(readFileSync(state, "utf8"), before);
  }
  pointSpaceAt("col_acme");
  await run(["--all"]);
  assert.deepEqual(events().filter((e) => e.action === "update").map((e) => e.id), ["front", "review"]);
});

test("rotation revokes the replacement on failure and the old key only after a successful update", async (t) => {
  const { run, events, home, state } = await setup(t);
  const args = ["--agent", "front"];
  await run(args);
  const before = events().length;
  const fail = join(home, "fail-update");
  writeFileSync(fail, "");
  await run([...args, "--rotate"], false);
  assert.deepEqual(events().slice(before).map((e) => e.action), ["POST /v2/api-keys", "update", "DELETE /v2/api-keys/key_2"]);
  assert.match(readFileSync(state, "utf8"), /key_1/);
  rmSync(fail);
  await run([...args, "--rotate"]);
  const rotated = events().slice(before + 3);
  assert.deepEqual(rotated.map((e) => e.action), ["POST /v2/api-keys", "update", "DELETE /v2/api-keys/key_1"]);
  assert.equal(rotated[0].body.actor_id, "prn_1");
  assert.equal(rotated[1].config.mcpServers.mirabase.headers.Authorization, "Bearer agent-secret-3");
  assert.deepEqual(rotated[1].config.mcpServers.other, other);
  assert.match(readFileSync(state, "utf8"), /key_3/);
});

test("a failed revocation resumes without issuing or installing another key", async (t) => {
  const { run, events, home, state } = await setup(t);
  const args = ["--agent", "front"];
  await run(args);
  const fail = join(home, "fail-revoke");
  writeFileSync(fail, "");
  assert.match(await run([...args, "--rotate"], false), /503/);
  assert.equal(events().at(-1).action, "DELETE /v2/api-keys/key_1");
  rmSync(fail);
  const before = events().length;
  await run(args);
  await run(args);
  assert.deepEqual(events().slice(before).map((e) => e.action), ["DELETE /v2/api-keys/key_1"]);
  assert.match(readFileSync(state, "utf8"), /key_2/);
});
