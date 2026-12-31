/**
 * Runs the scripts in orca.yaml the way Orca does, without Orca and without a model: a repository, two worktrees, and
 * one session in each. The sessions are played: this script starts the hooks that Claude Code would start.
 * With --codex, the sessions are of Codex: `init` and the setup script get the --codex that README.md asks for, and the
 * hooks are the ones Codex would start. README.md has the commands. Everything local is made in a temporary folder and removed at the end.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const codex = process.argv.includes("--codex");
const { MIRABASE_API_URL: api, MIRABASE_API_KEY: adminKey, MIRABASE_TEAM } = process.env;
const team = resolve(MIRABASE_TEAM ?? "");
if (!api || !adminKey || !MIRABASE_TEAM || !existsSync(team)) {
  console.error("Set MIRABASE_API_URL, MIRABASE_API_KEY and MIRABASE_TEAM first (see README.md).");
  process.exit(2);
}
if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(api).hostname)) {
  console.error("This script makes a Space and keys to try things with, so it runs only against an engine on this computer.");
  process.exit(2);
}

const space = `ext:orca-example-${randomUUID().slice(0, 8)}`;
const work = realpathSync(mkdtempSync(join(tmpdir(), "orca-shared-space-")));
const home = join(work, "home");
const main = join(work, "shop");
mkdirSync(home);
mkdirSync(main);
/** Your own Claude Code, Codex and Mirabase settings stay out of it, and so does the administrator's key. */
const env = { PATH: process.env.PATH, HOME: home, MIRABASE_TEAM: team, GIT_CONFIG_GLOBAL: "/dev/null" };
const run = (command, args, options = {}) => execFileSync(command, args, { env, encoding: "utf8", ...options });
const git = (dir, ...args) => run("git", ["-C", dir, "-c", "user.name=Example", "-c", "user.email=example@example.com", ...args]);
const step = (title) => console.log(`\n== ${title}`);
const print = (text) => console.log(text.trimEnd().replaceAll(work, "<temporary folder>"));
const expect = (holds, what) => {
  if (!holds) throw new Error(`Expected: ${what}`);
  console.log(`ok: ${what}`);
};

/** One script of orca.yaml: the lines below its key that are indented further. */
function hook(name) {
  const lines = readFileSync(join(main, "orca.yaml"), "utf8").split("\n");
  const start = lines.indexOf(`  ${name}: |`) + 1;
  if (start === 0) throw new Error(`orca.yaml has no script "${name}"`);
  const end = lines.findIndex((line, i) => i >= start && !line.startsWith("    "));
  return lines.slice(start, end).map((line) => line.slice(4)).join("\n");
}

/** As Orca runs it: Bash with `set -e`, in the worktree, with the variables Orca sets. */
function orca(name, worktree) {
  const variables = { ORCA_ROOT_PATH: main, ORCA_WORKTREE_PATH: join(work, worktree), ORCA_WORKSPACE_NAME: worktree };
  const script = codex ? hook(name).replace(" assign ", " assign --codex ") : hook(name);
  const out = run("bash", ["-c", `set -e\n${script} 2>&1`], { cwd: join(work, worktree), env: { ...env, ...variables } });
  print(out);
  return out;
}

/** Starts the hooks that `assign` wrote for one event, and returns what the agent would get to read. */
function session(worktree, event, input) {
  const cwd = join(work, worktree);
  // In a worktree, Codex runs the hooks of the main checkout.
  const settings = codex ? join(main, ".codex/hooks.json") : join(cwd, ".claude/settings.local.json");
  const { hooks } = JSON.parse(readFileSync(settings, "utf8"));
  const stdin = JSON.stringify({ session_id: `session-${worktree}`, cwd, hook_event_name: event, ...input });
  return hooks[event].flatMap((group) => group.hooks).map(({ command }) => {
    const { status, stdout, stderr } = spawnSync("bash", ["-c", command], { cwd, env, input: stdin, encoding: "utf8" });
    if (status !== 0) throw new Error(`${event} ended with ${status}: ${stderr}`);
    return stdout;
  }).join("\n");
}

async function get(path) {
  const answer = await fetch(new URL(path, api), { headers: { authorization: `Bearer ${adminKey}` } });
  if (!answer.ok) throw new Error(`GET ${path}: ${answer.status}`);
  return answer.json();
}

try {
  step("Once: the main checkout makes the Space and one key per role");
  git(work, "init", "-q", "-b", "main", main);
  writeFileSync(join(main, "orca.yaml"), readFileSync(new URL("orca.yaml", import.meta.url)));
  writeFileSync(join(main, "checkout.js"), "export const total = (items) => items.length;\n");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "Start");
  const keyFile = join(home, "admin.key");
  writeFileSync(keyFile, `${adminKey}\n`, { mode: 0o600 });
  print(run("node", [team, "init", "--space", space, "--api-url", api, "--admin-key-file", keyFile, "--roles", "lead,worker", "--expires-days", "1", "--dir", main, ...(codex ? ["--codex"] : [])]));

  const worktrees = ["fix-total", "add-tax"];
  for (const name of worktrees) {
    step(`Orca creates the worktree ${name} and runs scripts.setup`);
    git(main, "worktree", "add", "-q", join(work, name));
    const said = orca("setup", name);
    if (codex) expect(!said.includes("no Mirabase hooks"), `Codex has its hooks in ${name}`);
  }

  step("A session in fix-total edits a file and stops");
  session("fix-total", "SessionStart", { source: "startup" });
  const file = join(work, "fix-total/checkout.js");
  const edit = { tool_name: "Write", tool_input: { file_path: file, content: "" } };
  session("fix-total", "PreToolUse", edit);
  writeFileSync(file, "export const total = (items) => items.reduce((sum, { price }) => sum + price, 0);\n");
  session("fix-total", "PostToolUse", { ...edit, tool_response: {} });
  const transcript = join(home, "fix-total.jsonl");
  writeFileSync(transcript, [
    { type: "user", message: { role: "user", content: "Fix the total." } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "The total adds up the prices now." }] } },
  ].map((line) => JSON.stringify({ sessionId: "session-fix-total", ...line })).join("\n"));
  session("fix-total", "Stop", { transcript_path: transcript });

  step("A session in add-tax starts. This is what its agent reads first");
  const context = session("add-tax", "SessionStart", { source: "startup" });
  print(context);
  console.log();
  expect(context.includes("worker@add-tax"), "the session knows its own name, worker@add-tax");
  expect(context.includes("worker@fix-total") && context.includes("checkout.js"), "it is told what worker@fix-total did, and in which file");

  step("What the Space recorded");
  // The lead writes too, with its own key, so that both roles are in the list.
  const write = `await fetch(${JSON.stringify(new URL(`/v2/spaces/${encodeURIComponent(space)}/files?path=/plan.md`, api))},
    { method: "PUT", headers: { authorization: "Bearer " + process.env.MIRABASE_API_KEY, "content-type": "text/markdown", "if-none-match": "*" }, body: "# Plan\\n" })
    .then((answer) => { if (!answer.ok) throw new Error("PUT /plan.md: " + answer.status); });`;
  run("node", [team, "run", "--dir", main, "--", "node", "--input-type=module", "-e", write]);
  const { id } = await get(`/v2/spaces/${encodeURIComponent(space)}`);
  const activity = JSON.stringify(await get(`/v2/spaces/${id}/activity`));
  expect(["lead", "worker"].every((role) => activity.includes(`"${role}"`)), "GET /v2/spaces/{space_id}/activity names lead and worker");
  for (const name of worktrees) {
    const status = git(join(work, name), "status", "--short");
    expect(status === (name === "fix-total" ? " M checkout.js\n" : ""), `git in ${name} shows none of the files that setup wrote`);
  }

  step("Orca removes both worktrees and runs scripts.archive before that");
  git(join(work, "fix-total"), "commit", "-q", "-am", "Add up the prices");
  for (const name of worktrees) {
    orca("archive", name);
    git(main, "worktree", "remove", join(work, name));
  }
  const checkouts = JSON.parse(readFileSync(join(home, ".config/mirabase/team/checkouts.json"), "utf8"));
  const joined = Object.keys(checkouts).filter((folder) => checkouts[folder].left !== true);
  expect(joined.length === 1 && joined[0] === main, "only the main checkout is still joined, and git could remove both worktrees without --force");
  console.log(`\nIt works. The Space ${space} stays on your starter for you to look at; its two keys end in a day.`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
