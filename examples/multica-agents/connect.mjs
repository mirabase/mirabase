import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";

const usage = `node connect.mjs (--agent ID ... | --all) --space SPACE
  (--admin-key-file FILE | --dry-run) [--read-only] [--rotate] [--replace-mcp]
Set MIRABASE_API_URL to the engine URL (default http://127.0.0.1:4010).`;
const dir = join(homedir(), ".config", "mirabase");
const stateFile = join(dir, "multica-agents.json");
const lock = stateFile + ".lock";
const validId = (id) => typeof id === "string" && /^[\w][\w-]*$/.test(id);

class SetupError extends Error {}
function check(ok, message) {
  if (!ok) throw new SetupError(message);
}

function options() {
  let values;
  try {
    ({ values } = parseArgs({ options: {
      agent: { type: "string", multiple: true, default: [] }, all: { type: "boolean" },
      space: { type: "string" }, "admin-key-file": { type: "string" },
      "dry-run": { type: "boolean" }, "read-only": { type: "boolean" },
      "replace-mcp": { type: "boolean" }, rotate: { type: "boolean" }, help: { type: "boolean" },
    } }));
  } catch {
    throw new SetupError(usage);
  }
  if (values.help) return values;
  check(Boolean(values.all) !== (values.agent.length > 0) && values.space?.trim() &&
    ![".", ".."].includes(values.space) && !/[\p{Cc}\p{Cf}]/u.test(values.space) &&
    (values["dry-run"] || values["admin-key-file"]), usage);
  const url = new URL(process.env.MIRABASE_API_URL || "http://127.0.0.1:4010");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  check(!url.username && !url.password && !url.search && !url.hash &&
    (url.protocol === "https:" || (local && url.protocol === "http:")),
    "Use an HTTPS engine URL or HTTP on loopback, without credentials, query or fragment.");
  return { ...values, api: url.href.replace(/\/+$/, ""), role: values["read-only"] ? "viewer" : "editor" };
}

// The CLI can include every server's credentials in either output stream, even on failure.
function multica(action, ...args) {
  const update = action === "update";
  const result = spawnSync("multica", ["agent", action, ...args, "--output", update ? "table" : "json"], {
    encoding: "utf8", stdio: ["ignore", update ? "ignore" : "pipe", "ignore"], timeout: 30_000,
  });
  check(result.status === 0, `multica agent ${action} failed. Check the CLI, login and workspace.`);
  if (!update) return JSON.parse(result.stdout);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readAgent(id, replace) {
  const agent = multica("get", id);
  check(agent.id === id && typeof agent.name === "string" && agent.name.trim(), "Unexpected Multica agent.");
  if (agent.mcp_config_redacted) {
    check(replace, `${id}: MCP configuration hidden. Use --replace-mcp only to discard all hidden servers.`);
    return { id, name: agent.name, config: {} };
  }
  const config = agent.mcp_config ?? {};
  check(isObject(config) && (config.mcpServers === undefined || isObject(config.mcpServers)),
    `${id}: cannot safely merge this MCP configuration.`);
  return { id, name: agent.name, config };
}

function install(agent, api, token) {
  const mirabase = { type: "http", url: api + "/mcp", headers: { Authorization: "Bearer " + token } };
  const config = { ...agent.config, mcpServers: { ...agent.config.mcpServers, mirabase } };
  const temp = mkdtempSync(join(tmpdir(), "mirabase-mcp-"));
  try {
    const file = join(temp, "config.json");
    writeFileSync(file, JSON.stringify(config), { mode: 0o600, flag: "wx" });
    multica("update", agent.id, "--mcp-config-file", file);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function client(options) {
  const key = readFileSync(options["admin-key-file"], "utf8").trim();
  check(key && !/\s/.test(key), "The administrator key file must contain one raw key.");
  return async (method, path, body) => {
    const response = await fetch(options.api + "/v2/" + path, {
      method, redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { Authorization: "Bearer " + key, ...(body && { "Content-Type": "application/json" }) },
      body: JSON.stringify(body),
    });
    check(response.ok, `${method} ${path} failed (HTTP ${response.status}).`);
    if (method === "GET" || method === "POST") {
      const data = await response.json();
      check(validId(data.id), `Missing or invalid id from ${path}.`);
      return data;
    }
  };
}

// Serialize local runs and rename a private file so an interrupted save cannot truncate existing connections.
function save(records) {
  const next = join(lock, "next.json");
  writeFileSync(next, JSON.stringify(Object.fromEntries(records), null, 2) + "\n", { mode: 0o600 });
  renameSync(next, stateFile);
}

async function provision(agent, options, spaceId, request, records) {
  const { id, name } = agent;
  const { role, api, space } = options;
  const viewer = role === "viewer";
  const grant_capabilities = viewer ? ["knowledge:read"] : ["knowledge:read", "knowledge:write", "memory:candidate"];
  let record = records.get(id);
  if (!record) {
    const principal = await request("POST", "principals", { kind: "agent", display_name: name, grant_capabilities });
    record = { api, space, spaceId, role, principalId: principal.id };
    records.set(id, record);
    save(records);
  }
  const revoke = async () => {
    await request("DELETE", "api-keys/" + encodeURIComponent(record.revoke));
    delete record.revoke;
    save(records);
  };
  if (record.revoke) {
    await revoke();
    console.log(`${id}: finished pending revocation. Run again for any further changes.`);
    return;
  }
  if (!record.keyId) {
    await request("PUT", `spaces/${spaceId}/members/${record.principalId}`, viewer ? { role } : { role, write_mode: "direct" });
  }
  const key = await request("POST", "api-keys", {
    actor_id: record.principalId, name, grant_capabilities, allowed_space_ids: [spaceId],
  });
  try {
    check(typeof key.token === "string" && key.token, "Missing agent key.");
    // An update replaces the whole config. Preserve servers added since the batch preflight.
    const current = readAgent(id, options["replace-mcp"]);
    check(current.name === name && isDeepStrictEqual(current.config.mcpServers?.mirabase,
      agent.config.mcpServers?.mirabase), `${id}: agent changed during setup. Run again.`);
    install(current, api, key.token);
  } catch (error) {
    record.revoke = key.id;
    save(records);
    await revoke();
    throw error;
  }
  // If revoking the old key fails, the next run retries only that step.
  record.revoke = record.keyId;
  record.keyId = key.id;
  save(records);
  if (record.revoke) await revoke();
  console.log(`${id}: connected as ${record.principalId} (${role}).`);
}

async function run(options) {
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
  check(isObject(state), "Invalid connection state.");
  const records = new Map(Object.entries(state));
  const agents = multica("list");
  const ids = new Set(options.all ? agents.map((agent) => agent.id) : options.agent);
  check(ids.size, "No Multica agents in the current workspace.");
  const selected = [];
  for (const id of ids) {
    check(validId(id) && agents.some((a) => a.id === id),
      "Choose an agent id from multica agent list in this workspace.");
    const record = records.get(id);
    check(!records.has(id) || (isObject(record) && validId(record.principalId) && validId(record.spaceId) &&
      (record.keyId === undefined || validId(record.keyId)) && (record.revoke === undefined || validId(record.revoke))),
      `${id}: invalid connection state.`);
    check(!record || (record.api === options.api && record.space === options.space && record.role === options.role),
      `${id}: engine, Space or role differs from the saved connection. Check the state file.`);
    if (record?.revoke) {
      console.log(`${id}: retry revocation.`);
      selected.push({ id });
      continue;
    }
    if (record?.keyId && !options.rotate) {
      console.log(`${id}: skip saved connection.`);
      continue;
    }
    const agent = readAgent(id, options["replace-mcp"]);
    const existing = agent.config.mcpServers?.mirabase;
    check(!existing || (record?.keyId && existing.url === options.api + "/mcp") || options["replace-mcp"],
      `${id}: unmanaged mirabase server. Use --replace-mcp to replace it.`);
    const action = record?.keyId ? "rotate" : "connect";
    console.log(`${id}: ${action} (${options.role}) in ${options.space}.`);
    selected.push(agent);
  }
  if (options["dry-run"]) return;
  const request = client(options);
  const space = await request("GET", "spaces/" + encodeURIComponent(options.space));
  // A reused external ID or a different default can split a team across Spaces. Include agents
  // skipped above and teammates connected in separate runs, before the first change in this batch.
  for (const record of records.values()) {
    if (record?.api === options.api && record.space === options.space) {
      check(record.spaceId === space.id, "The Space id changed. Check the saved connections before continuing.");
    }
  }
  for (const agent of selected) {
    await provision(agent, options, space.id, request, records);
  }
}

async function main() {
  const opts = options();
  if (opts.help) return console.log(usage);
  if (opts["dry-run"]) return run(opts);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch {
    throw new SetupError(`Cannot acquire ${lock}. Check for another run.`);
  }
  try {
    await run(opts);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

main().catch((error) => {
  // Raw fetch, parse and CLI errors can contain secrets.
  console.error(error instanceof SetupError ? error.message : "Setup failed. Check the URL, files and CLI responses.");
  process.exitCode = 1;
});
