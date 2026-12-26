// A git checkout with the files of project/, and a function that runs a hook the way Claude Code and Codex do.
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function makeCheckout(name, space, options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "subagent-handoff-"))); // Codex compares real paths
  const dir = join(root, name);
  mkdirSync(dir);
  cpSync(new URL("../project/", import.meta.url), dir, { recursive: true });
  const keyFile = join(root, "agent.env");
  writeFileSync(keyFile, `export MIRABASE_API_URL='${space.url}'\nexport AGENT_KEY='${space.key}'\n`, { mode: 0o600 });
  const settings = { space: space.space, folder: "/subagents", key_file: keyFile, reports: 5, max_characters: 6000, ...options };
  writeFileSync(join(dir, "scripts/subagent-handoff.json"), JSON.stringify(settings));
  const git = (...args) => execFileSync("git", ["-c", "user.name=demo", "-c", "user.email=demo@example.com", ...args], { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "--no-gpg-sign", "-m", "start");
  return { dir, root, remove: () => rmSync(root, { recursive: true, force: true }) };
}

/** The environment of a hook that runs one day from now. */
export const TOMORROW = {
  NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent("const now = Date.now; Date = class extends Date { constructor() { super(now() + 864e5); } };")}`,
};

/** Runs the command that the project's hook file names for this event, with the event on stdin. */
export async function fire(checkout, client, event, env = {}) {
  const file = client === "Codex" ? ".codex/hooks.json" : ".claude/settings.json";
  const groups = JSON.parse(readFileSync(join(checkout.dir, file), "utf8")).hooks[event.hook_event_name] ?? [];
  const group = groups.find(({ matcher }) => !matcher || matcher === event.tool_name);
  if (!group) return undefined;
  const child = spawn("sh", ["-c", group.hooks[0].command], {
    cwd: checkout.dir,
    env: { ...process.env, CLAUDE_PROJECT_DIR: checkout.dir, HOME: checkout.root, ...env },
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  child.stdin.end(JSON.stringify({ session_id: "session-1", transcript_path: null, cwd: checkout.dir, ...event }));
  const code = await new Promise((resolve) => child.on("close", resolve));
  const output = out === "" ? undefined : JSON.parse(out);
  return { code, err, warning: output?.systemMessage, context: output?.hookSpecificOutput?.additionalContext, output };
}
