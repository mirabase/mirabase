# SDKs and CLI

Use Mirabase from TypeScript, Python, Go, the command line and Claude Code. The SDKs and the CLI use the `/v2` API; the Claude Code plugin connects over `/mcp`. All of them see the same files and versions. They read a tenant API key from `MIRABASE_API_KEY` and the address from `MIRABASE_API_URL`; the TypeScript and Python SDKs also take both as options (`apiKey` / `api_key`, `baseUrl` / `base_url`). The released SDKs install with `npm install @mirabase/sdk`, `pip install mirabase` and `go get github.com/mirabase/mirabase/sdk-go@v0.11.3`; the steps below build them from this checkout instead.
For the [starter](self-hosting.md#starter), run `eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"` from the repository root in the shell that runs your client (`http://127.0.0.1:4010`); for the one-machine Compose stack, `eval "$(./scripts/self-host.sh client-env)"` (`http://127.0.0.1:4010`); for the source stack, `eval "$(scripts/dev/stack.sh env)"` (`http://127.0.0.1:4379`).

## TypeScript

Source in `sdk/`; Node.js 20.3 or newer, ESM only, no runtime dependencies.

In the repository (building needs Node.js 24 and pnpm, as in [CONTRIBUTING.md](../CONTRIBUTING.md#set-up-your-environment)):

```bash
corepack enable pnpm
pnpm install && pnpm --filter @mirabase/sdk build
export MIRABASE_SDK_DIR="$PWD/sdk"
```

Then, from your project directory in the same shell:

```bash
npm install "$MIRABASE_SDK_DIR"
```

```ts
import { Mirabase } from "@mirabase/sdk";

const mb = new Mirabase(); // reads MIRABASE_API_KEY and MIRABASE_API_URL
await mb.files.write("/notes/plan.md", "# Plan\n\nWe ship on Friday.\n");
const hits = await mb.search("when do we ship?");
```

The full guide, including streaming answers, conversations and memory, is [sdk/README.md](../sdk/README.md).

## Python

Source in `sdk-python/`; Python 3.11 or newer, no dependencies. From the repository root (from another directory, give the path to `sdk-python`):

```bash
python3 -m venv .venv && . .venv/bin/activate
python -m pip install ./sdk-python
```

```python
from mirabase import Mirabase

mb = Mirabase()  # reads MIRABASE_API_KEY and MIRABASE_API_URL
mb.files.write("/notes/plan.md", "# Plan\n\nWe ship on Friday.\n")
hits = mb.search("when do we ship?")
```

The full guide is [sdk-python/README.md](../sdk-python/README.md).

## Go

Source in `sdk-go/`; Go 1.23 or newer, standard library only. It covers files, Spaces, entries, retrieval, conversations and memories, but not yet branches, versions or proposals. Installation and the list of what it covers are in [sdk-go/README.md](../sdk-go/README.md).

## CLI

`clients/mirabase-cli` is the `mirabase` command, a Go program for macOS and Linux. It reads main without creating a branch (`mirabase ls`, `cat` and `pull`; a key that can only read is enough), syncs a directory with a Space without FUSE (`mirabase sync`, then `mirabase drain` to wait until every local write is uploaded), mounts a Space as a directory (`mirabase mount` and `unmount`), manages branches (`mirabase branch create|list|get|rename|extend|diff|checkpoint|checkpoints|rollback|merge|abandon`), saves a Git repository into a Space and restores it (`mirabase git save|restore|worktree`), and adds the MCP endpoint to an agent host (`mirabase connect <host>`, which writes no key). `mirabase help` prints the usage, `mirabase <command> --help` a command's flags, and `mirabase completion bash|zsh|fish` a shell completion script. On Windows, install and run it inside WSL 2: the npm command below installs the Linux binary there, `sync` needs nothing more, and a mount needs `fuse3` in the WSL distribution (not tested). [clients/mirabase-cli/README.md](../clients/mirabase-cli/README.md) has the commands, the exit codes of `drain` and the FUSE requirements.

Install it one of these ways:

- npm, for macOS and Linux (arm64 and x64, Node.js 18 or newer): `npm install -g @mirabase/cli`.
- Homebrew, on macOS and Linux: `brew install mirabase/tap/mirabase`. It installs the shell completions too.
- An archive from a [GitHub release](https://github.com/mirabase/mirabase/releases): `mirabase_<version>_<darwin|linux>_<amd64|arm64>.tar.gz`, checked against `mirabase_<version>_SHA256SUMS` and its provenance attestation ([docs/self-hosting.md](https://github.com/mirabase/mirabase/blob/main/docs/self-hosting.md)). It holds the completion scripts in `completions/`. The macOS binaries are not notarized yet: a download from a browser is blocked by Gatekeeper until `xattr -d com.apple.quarantine mirabase`.
- Go 1.27.3 or newer: `go install github.com/mirabase/mirabase/clients/mirabase-cli/cmd/mirabase@latest`. It installs the newest version the release workflow has tagged (tags named clients/mirabase-cli/vX.Y.Z, so `@vX.Y.Z` pins one), or the newest commit of `main` before the first such tag.
- From a checkout of this repository: `cd clients/mirabase-cli && go build -o bin/mirabase ./cmd/mirabase`.

There is no Windows build; on Windows, `npx @mirabase/mcp install` connects agent hosts, and the SDKs work.

It reads `MIRABASE_API_KEY` (required, except for `connect` and `completion`), `MIRABASE_API_URL` (Mirabase Cloud unless set), `MIRABASE_SPACE` and `MIRABASE_STATE_DIR`. With the engine's address and key loaded as above, sync a directory with the `default` Space. `sync` needs nothing else: it pulls the Space, then watches the directory and pushes your changes (`--once` stops after the first pass). It pushes to a branch, which it opens unless you pass `--branch`; the changes reach main when you merge that branch (below):

```bash
mirabase sync ~/mirabase --space default
```

A mount needs FUSE: fuse3 (`fusermount3`) on Linux, macFUSE on macOS. FUSE-T is not supported, and mounting has not been tested on macOS yet. Like `sync`, it works on a branch:

```bash
mirabase branch list --space default
mirabase mount ~/mirabase-branch --space default   # runs until you unmount; opens a branch unless --branch is given
```

The mount logs the branch it works on. Stop it with Ctrl-C, or with `mirabase unmount ~/mirabase-branch` from another shell. To bring the changes to main, run `mirabase branch merge <branch> --message "..." --space default`. A binary built from the checkout is `bin/mirabase` in `clients/mirabase-cli`.

### The console

`mirabase web` opens the Mirabase console at `http://127.0.0.1:4011`: the application Mirabase Cloud serves as its console, built without accounts, teams and billing. It reads `MIRABASE_API_URL` and `MIRABASE_API_KEY` (or the saved configuration) as every other command does, so it works with a self-hosted engine and with Mirabase Cloud.

| Page | What it shows |
|---|---|
| Overview | What is stored and connected in a Space: files, searchable sources, memories, context requests |
| Files | The tree of a Space, each file's processing state, versions and differences, the memories made from it, trash |
| Memory | Memories with the file each came from, their history, and what was forgotten on request |
| Context | What an agent receives for a question, and plain retrieval |
| API keys | Keys of the tenant, and **Connect an agent**: a key for one agent, limited to one Space, with the prompt to paste into the agent ([the same recipe by hand](mcp.md)) |
| Spaces | Create, rename and delete Spaces |
| Request logs | Recent API requests (metadata only) |
| Processing | The queue, and per Space how many files are queued, searchable, indexed or failed |

The page never holds the API key. `mirabase web` listens on this machine only (`--addr` takes a loopback address and port; the default is `127.0.0.1:4011`), gives each page it serves a one-time token without which its `/api/` paths answer 403, checks the `Host` and `Origin` of every request, and adds the key to the requests it forwards to the engine; cookies are not forwarded. Stop it with Ctrl-C.

The console is compiled into the CLI. From a checkout, build it first (Node.js 24 and npm):

```bash
cd clients/mirabase-cli
node scripts/build-console.mjs && go build -o bin/mirabase ./cmd/mirabase
```

A binary built without that step (a plain `go build` or `go install`) serves a smaller dashboard instead (queue and usage, agent hosts and keys, Spaces and files, retrieval), which `mirabase web --classic` also opens.

### What sync leaves out

`sync` and a mount keep some paths on your machine only, so that an imported folder holds what somebody wrote and nothing else:

| Left out by default | Patterns |
|---|---|
| Version control, dependencies, caches | `.git/`, `node_modules/`, `.venv/`, `__pycache__/` |
| App and operating-system state | `.obsidian/` and `.trash/` (an Obsidian vault's settings and trash), `.DS_Store`, `Thumbs.db`, `desktop.ini` |
| Temporary, swap, lock and backup files | `*.tmp`, `*.temp`, `*.swp`, `*.swo`, `*~`, `.#*`, `~$*`, `.~lock.*#` |
| Likely secrets | `.env` and `.env.*` (not `.env.example`), private keys (`*.pem`, `*.p12`, `id_rsa`, …), credential files (`.netrc`, `.npmrc`, `.aws/`, `credentials.json`, …) |

To change the list, put a `.mirabaseignore` file at the top of the directory. It uses `.gitignore` syntax, is read after the defaults, and can bring one back with `!`:

```gitignore
# .mirabaseignore: comments go on their own lines
# leave these out too
attachments/raw/
*.psd
# upload the vault's settings after all
!.obsidian/
```

The file itself is synced, so every machine that syncs the Space follows the same rules. Two files with the same bytes at two paths are two files; `sync` does not merge them.

## Agent plugin

The Claude Code plugin lives in its own repository, [mirabase/skills](https://github.com/mirabase/skills): the MCP server, skills that tell the agent what to store and when, and hooks that save the conversation so that memories can be distilled from it. Add it from Claude Code with `/plugin marketplace add mirabase/skills`, then `/plugin install mirabase@mirabase`. It needs Node.js 18 or newer on `PATH` for the hooks, and reads the address and the key from the environment Claude Code starts in: for a self-hosted engine set both `MIRABASE_API_URL` (without it the plugin talks to Mirabase Cloud) and `MIRABASE_API_KEY`, the agent's own key and not the root key. [MCP](mcp.md#claude-code) has the steps. For Codex, paste the section in its [codex/AGENTS.md](https://github.com/mirabase/skills/blob/main/codex/AGENTS.md) into your project's `AGENTS.md`.

## Framework integrations

Integrations for the Vercel AI SDK, LangChain and LangGraph (TypeScript and Python), LlamaIndex, the OpenAI Agents SDK (TypeScript and Python), Mastra and CrewAI, and MCP install assets, are in `integrations/`. They are released with the SDKs under the same version and take the SDK of their own minor version. They are on npm (`@mirabase/vercel-ai`, `@mirabase/langchain`, `@mirabase/langgraph`, `@mirabase/mastra`, `@mirabase/openai-agents`, `@mirabase/mcp`, `@mirabase/migrate`) and PyPI (`mirabase-langchain`, `mirabase-langgraph`, `mirabase-llamaindex`, `mirabase-crewai`, `mirabase-openai-agents`); [integrations/README.md](../integrations/README.md) says how to install each and how to build them from this repository. Runnable projects that use them are in [examples/](../examples/README.md), with a stand-in model so that answers and memory work without a model key.
