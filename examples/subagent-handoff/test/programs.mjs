// Starts the real Claude Code or Codex in a checkout, with the scripted model and a home folder of its own: your settings,
// sign-in and history are neither read nor changed.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startModel } from "./scripted-model.mjs";

export function version(program) {
  try {
    return execFileSync(program, ["--version"], { encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
}

// Opens the program in a terminal, types a prompt after 8 seconds, and prints what the terminal showed.
const TERMINAL = `
import fcntl, os, pty, select, signal, struct, sys, termios, time
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 200, 0, 0))
keys = [(8, b"Ask a subagent to look at the code."), (9, b"\\r")]
start = time.time()
while time.time() - start < 25:
    if select.select([fd], [], [], 0.2)[0]:
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        sys.stdout.buffer.write(data)
        if b"\\x1b[6n" in data:
            os.write(fd, b"\\x1b[1;1R")
    if keys and time.time() - start > keys[0][0]:
        os.write(fd, keys.pop(0)[1])
os.kill(pid, signal.SIGTERM)
for _ in range(25):  # it writes to its home folder until it has ended
    if os.waitpid(pid, os.WNOHANG)[0]:
        break
    time.sleep(0.2)
else:
    os.kill(pid, signal.SIGKILL)
`;

/** With `terminal`, the interactive program as a person sees it. Without, `claude -p` or `codex exec`. */
export async function run(program, checkout, report, { terminal = false } = {}) {
  const model = await startModel(report);
  const home = mkdtempSync(join(tmpdir(), "subagent-handoff-home-"));
  const codexHome = join(home, "codex");
  mkdirSync(codexHome);
  writeFileSync(
    join(codexHome, "config.toml"),
    `model = "gpt-5.6-sol"
model_provider = "scripted"
check_for_update_on_startup = false
[features]
plugins = false # they are fetched from GitHub in the background, and the fetch outlives this run
[notice.model_migrations]
"gpt-5.6-sol" = "gpt-6-sol"
[model_providers.scripted]
name = "scripted"
base_url = "${model.url}/v1"
wire_api = "responses"
env_key = "SCRIPTED_KEY"
[projects.${JSON.stringify(checkout.dir)}]
trust_level = "trusted"
`,
  );
  // The answers to the questions of a first start.
  const claudeHome = join(home, "claude");
  mkdirSync(claudeHome);
  const trusted = { [checkout.dir]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } };
  const accepted = { approved: ["scripted"], rejected: [] };
  writeFileSync(
    join(claudeHome, ".claude.json"),
    JSON.stringify({ hasCompletedOnboarding: true, theme: "dark", customApiKeyResponses: accepted, projects: trusted }),
  );
  const interactive = program === "claude" ? ["--model", "claude-sonnet-4-5"] : ["--dangerously-bypass-hook-trust"];
  const args =
    program === "claude"
      ? ["-p", "Ask a subagent to look at the code.", "--model", "claude-sonnet-4-5"]
      : // Codex asks a person to trust new hooks once (/hooks). This home folder is new, and the hooks are the ones above.
        ["exec", "--dangerously-bypass-hook-trust", "Ask a subagent to look at the code."];
  const child = spawn(terminal ? "python3" : program, terminal ? ["-c", TERMINAL, program, ...interactive] : args, {
    cwd: checkout.dir,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TERM: "xterm-256color",
      CLAUDE_CONFIG_DIR: claudeHome,
      CODEX_HOME: codexHome,
      ANTHROPIC_BASE_URL: model.url,
      ANTHROPIC_API_KEY: "scripted",
      SCRIPTED_KEY: "scripted",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
    },
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const timer = setTimeout(() => child.kill(), 90_000);
  const code = await new Promise((resolve) => child.on("close", resolve));
  clearTimeout(timer);
  model.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  if (terminal) output = output.replace(/\x1b\[[0-9;?<>=]*[A-Za-z]|\x1b[\]P][^\x07\x1b]*(\x07|\x1b\\)|\x1b./g, " ").replace(/\s+/g, " ");
  return { code, output, received: model.seen.join("\n") };
}
