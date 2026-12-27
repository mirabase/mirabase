# mirabase CLI

The `mirabase` command: read and search a Mirabase Space, ask it questions, store memories, sync a local directory with
it, mount it as a folder, work on branches, save a Git repository into a Space and connect your coding agent, from any
terminal or CI job. It is a Go program for macOS and Linux (arm64 and x64); there is no Windows build.

## Install

- npm, for macOS and Linux (arm64 and x64, Node.js 18 or newer): `npm install -g @mirabase/cli`.
- Homebrew, on macOS and Linux: `brew tap mirabase/tap && brew trust --tap mirabase/tap && brew install mirabase/tap/mirabase`. It installs the shell completions too. Homebrew 5.1 and later install a cask from a third-party tap only once the tap is trusted; an older Homebrew has no `brew trust`, so leave that step out there.
- An archive from a [GitHub release](https://github.com/mirabase/mirabase/releases): `mirabase_<version>_<darwin|linux>_<amd64|arm64>.tar.gz`, checked against `mirabase_<version>_SHA256SUMS` and its provenance attestation ([docs/self-hosting.md](https://github.com/mirabase/mirabase/blob/main/docs/self-hosting.md)). It holds the completion scripts in `completions/`. The macOS binaries are not notarized yet: a download from a browser is blocked by Gatekeeper until `xattr -d com.apple.quarantine mirabase`.
- Go 1.27.5 or newer: `go install github.com/mirabase/mirabase/clients/mirabase-cli/cmd/mirabase@latest`. It installs the newest version the release workflow has tagged (tags named clients/mirabase-cli/vX.Y.Z, so `@vX.Y.Z` pins one), or the newest commit of `main` before the first such tag. This build has no console: `mirabase web` opens the small classic dashboard.
- From a checkout of this repository: `cd clients/mirabase-cli && node scripts/build-console.mjs && go build -o bin/mirabase ./cmd/mirabase`. The first step builds the console that `mirabase web` serves (Node.js 24 and npm); without it the binary opens the small classic dashboard.

There is no Windows build; on Windows, `npx @mirabase/mcp install` connects agent hosts, and the SDKs work.

Then:

```sh
export MIRABASE_API_KEY=mb_...                    # Mirabase Cloud: a key from https://console.mirabase.io
mirabase version
mirabase sync ./notes --space default --once      # pull, push local changes, exit
```

For a self-hosted server, also set `MIRABASE_API_URL` (for the starter, `eval "$(docker compose -f compose.quickstart.yml
exec -T engine node dist/starter/main.js env)"` in a checkout sets both) and create a key with `POST /v2/api-keys`
([docs/mcp.md](../../docs/mcp.md)).

## Commands

| Command | Does |
| --- | --- |
| `mirabase ls [path] --space <id>` | Lists a folder of main; `-R` for everything below it. A key that can only read is enough |
| `mirabase cat <path> --space <id>` | Prints a file of main; `--text` prints the parsed text, `--offset` and `--max-chars` a part of it |
| `mirabase pull <dir> --space <id>` | Downloads main, or one folder of it (`--path`), and on later runs only what changed. Keeps files you edited unless `--force`; deletes nothing and leaves out `.git`. With `--dry-run`, it lists the files it would download and writes nothing |
| `mirabase search <query> [--space <id>[,<id>]]` | Finds passages in files, pages and conversations of a Space, showing the file, its version and the best-matching sentence. `--memory` includes memories, `--path` filters to one folder, `--limit` sets the result count (10), and `--full` prints whole passages. Requires no server model; a read-only key is enough |
| `mirabase ask <question> [--space <id>[,<id>]]` | Answers a question with numbered sources, each with its file and version. Streams the answer in a terminal. Requires a server model that answers and a key with `knowledge:answer` |
| `mirabase remember <sentence> --space <id>` | Stores one sentence as a memory and prints where it was stored, similar memories, and how to undo it. `-` reads the sentence from standard input. `--scope agent` keeps it for the key's agent; `--scope account` stores it about you for every Space. A key that can only propose memories sends it for approval |
| `mirabase connect <host>` | Adds the MCP endpoint to Claude Code, Codex, Cursor, VS Code, Devin Desktop (formerly Windsurf), Claude Desktop or DeepSeek Harness (since 0.11.5). Needs and writes no key |
| `mirabase web [--addr 127.0.0.1:4011] [--open] [--classic]` | Starts the Mirabase console in the browser, for the server at `MIRABASE_API_URL`. Listens on a loopback address only, and prints a link that works once: the browser that opens it can use the console until the command stops, and nothing else on the machine is served its pages. The API key stays in the CLI process and is never sent to the browser. `--open` opens it in the default browser, `--classic` the small dashboard of earlier versions |
| `mirabase sync <dir> --space <id>` | Pulls, watches and pushes a directory, without FUSE; `--once` for one round |
| `mirabase mount <dir> --space <id>` | Mounts the Space as a folder with FUSE; `--read-only`; `mirabase unmount <dir>` ends it |
| `mirabase drain [dir]` | Waits until every local write is uploaded; `--timeout 5m` limits the wait, `--ack` clears the failure and overwrite reports once printed. When writes of `sync` wait and it is not running, it syncs the directory once, which also downloads |
| `mirabase branch ...` | `create`, `list`, `get`, `rename`, `extend`, `diff`, `checkpoint`, `checkpoints`, `rollback`, `merge`, `abandon` |
| `mirabase git save\|restore\|worktree` | Saves a Git repository into a Space and restores it |
| `mirabase space list\|create\|rename\|delete\|access` | Manages Spaces and who can use them |
| `mirabase key list\|narrow\|revoke` | Manages access keys. `narrow` takes access away without replacing the key |
| `mirabase team add <name> --space <id>[,<id>] --out <file>` | Makes an agent for a team member, lets it use the Spaces and writes its access key to a file only you can read |
| `mirabase feedback [--log <file>\|-]` | Prints your version and system, and with `--log` the warnings and errors of an engine log, to paste when you [tell us what happened](https://github.com/mirabase/mirabase/issues/new?template=01-tried.yml). Leaves out keys, addresses, file names and the text of files and memories. Sends nothing; a self-hosted server is asked for its version |
| `mirabase completion bash\|zsh\|fish` | Prints a shell completion script, for example `eval "$(mirabase completion bash)"` |
| `mirabase version` | Prints the version |

`ls`, `cat`, `pull`, `search` and `ask` read main and create no branch. `sync` and `mount` work on the branch you pass with `--branch`.
Without it they go on with the one the directory was last used with, and open one the first time; when that branch is
merged or gone, they stop and ask for another. What a directory was last used with is kept for each spelling of the
Space: `ext:notes` and its id `col_...` count as two. Main changes only when you merge the branch
(`mirabase branch merge`). The local directory is the root (`/`) of the Space: `<dir>/a/b.md` is `/a/b.md`.
`mirabase help` prints the usage and `mirabase <command> --help` a command's flags.

`drain` and `sync --once` exit with 0 when everything is uploaded, 1 when the server refused a write, sync could not
sync a path, nothing could be sent or authentication was refused, 2 when `--timeout` ran out or the change feed could not be read to its end,
and 3 when a write made here was overwritten by another machine, or a file differed on both sides and sync kept both
(yours as "name (conflict host time).ext"). Each path is printed with the reason. `sync` never overwrites or deletes a
local file whose content is not on the server: it keeps a refused file and sends it again. `sync --once` also names
what your `.mirabaseignore` left out ([its rules](../../docs/sdks.md#what-sync-leaves-out)).

`.mirabaseignore` has to be a regular file, not a link. Its rules hold together with those of the file in the Space, and
[only a change in the directory makes them weaker](../../docs/sdks.md#when-the-rules-here-and-in-the-space-differ): save
the file empty to end them. `sync` and `pull` do not transfer `.git`, and write nothing below a
[link](../../docs/sdks.md#links) in the directory.

A command line that cannot be run as written (a missing argument or `--space`, an unknown `git` subcommand) exits
with 2; other failures, such as a server refusal or a missing `MIRABASE_API_KEY`, exit with 1.

## Search, ask and remember

```sh
mirabase search "refund policy" --space ext:support
mirabase ask "Who approves refunds?" --space ext:support
mirabase remember "We ship on Fridays." --space default
git log -1 --format=%s | mirabase remember - --space ext:web --kind progress
```

Without `--space` or `MIRABASE_SPACE`, `search` and `ask` use every Space the key can read. Both accept multiple
comma-separated Spaces. `remember` requires one, except with `--scope account`.

With a key for an agent in proposal mode, or a key without `memory:confirm`, `remember` prints `waiting for approval`
for project memories (`--scope project`, the default). If the memory is already in effect, it prints
`already remembered` instead. The server saves the sentence as a note, extracts the memory, and chooses its kind. The
memory takes effect once someone confirms it on the console's Memory page. If the server does not create memories from
notes, it keeps only the note; `remember` reports this and exits with 3.

`ask` exits with 3 when the sources do not answer the question. On a server without a model, it exits with 1 and
explains how to connect one; `search` still works. When the model does not finish in time, `ask` also exits with 1.

`--json` prints one JSON object: the server's response for `search` and `ask`, and for `remember` a `status` (`stored`,
`already_stored`, `waiting_for_approval` or `note_only`) with the server's `memory` or `receipt`.

Stored text can contain terminal escape sequences. These commands strip control characters from printed output; `--json`
escapes them.

## Spaces, keys and team members

`space`, `key` and `team` take a management key, which only the account Owner can create (console, Agents). It creates
Spaces and changes who can use them. It reads no content itself, but it can issue keys that do: keep it like a password.
Put it in `MIRABASE_MANAGEMENT_KEY`, or in a file with mode 600 named with `--key-file`; it is never an argument.
`MIRABASE_API_KEY` stays the access key of the other commands.

```sh
mirabase space create "Design" --id design                             # then ext:design names it everywhere
mirabase team add "Lin" --space ext:design,ext:product --out lin.env   # the key goes to the file, not to the screen
mirabase space access ext:design                                       # who can use it
mirabase space access ext:design <member> editor --folder /copy        # they write only in /copy
```

## Git checkpoints

`mirabase git` saves a Git repository into a Space as checkpoints of a branch, and restores it elsewhere, such as in
a fresh sandbox that knows only the checkpoint id. The server stores opaque objects; the CLI does the Git work.

```sh
mirabase git save --space s                                   # in the repository; prints the checkpoint id
mirabase git restore <checkpoint-id> ../copy --space s        # into an empty directory
mirabase git worktree <checkpoint-id> ../review --ref main --space s
```

`mirabase git --help` prints:

```text
Usage:
  mirabase git save [--branch b] [--name n] [--include-ignored] [--dir repo] --space s
  mirabase git restore <checkpoint> <dir> [--branch b] --space s
  mirabase git worktree <checkpoint> <dir> --ref r [--branch b] --space s
```

- **`git save`** stores the history as a Git bundle (every ref but `refs/stash`, and a detached HEAD), the current
  HEAD and branch, the refs, the `origin` URL without credentials, and the working tree's changes from HEAD: modified,
  deleted and untracked files. The index is not saved separately. A shallow clone is refused (run `git fetch --unshallow` first).
  `--name` names the checkpoint (default `git-<UTC time>`), `--dir` points at the repository (default `.`).
- **What is left out.** Untracked `.env` and `.env.*` files in any letter case (except `.env.example`, `.env.sample`
  and `.env.template`) and untracked files Git ignores are left out, and each skipped secrets file that Git does not
  ignore is logged; `--include-ignored` adds them. A file taken out of the index with `git rm --cached` counts as
  untracked. Files in the index, `.env` included, are saved like any other file, and every committed copy stays in the
  history bundle. A symlink is saved as a link and never followed. Git stashes (`refs/stash`) are never saved, even with
  `--include-ignored`, because `git stash -u` keeps untracked files such as `.env` in them; the save logs that it left
  them out. A stash that an earlier version saved stays in the bundle chain of that branch.
- **Which branch.** `git save` uses `--branch`, then `MIRABASE_BRANCH`, then the branch recorded in the repository's
  Git directory (`.git/mirabase-branch` in a normal checkout), and otherwise creates a new `git-<UTC time>` branch.
  Each successful save records the branch it used, so a later plain `git save` goes to the same branch. A save adds
  only what is new since that branch's latest checkpoint, as one more bundle in the chain (none when nothing is new).
- **`git restore <checkpoint> <dir>`** needs an empty or missing `<dir>`. It fetches the bundle chain, sets the refs,
  checks out the saved HEAD, applies the working tree changes, and checks HEAD and a hash of the working tree before
  it reports `verified`. Every change comes back unstaged.
- **`git worktree <checkpoint> <dir> --ref r`** restores the repository to `<dir>.base`, then runs `git worktree add`
  to check out `r` at `<dir>`.
- **Finding the checkpoint.** `<checkpoint>` is an id or a name. Without `--branch` or `MIRABASE_BRANCH`, restore and
  worktree look it up on every branch of the Space. A name that matches more than one checkpoint needs `--branch`,
  which then takes the newest.

## Environment

| Variable | Meaning |
| --- | --- |
| `MIRABASE_API_KEY` | The API key (required, except for `connect` and `completion`) |
| `MIRABASE_API_URL` | The server; Mirabase Cloud when unset. Give its final address: after a redirect to another scheme, host or port, the key is not sent |
| `MIRABASE_SPACE` | The Space when `--space` is not given |
| `MIRABASE_BRANCH` | The branch `git save`, `git restore` and `git worktree` use when `--branch` is not given |
| `MIRABASE_STATE_DIR` | Where the CLI keeps the state of each synced or mounted directory; default `$XDG_STATE_HOME/mirabase`, or `~/.local/state/mirabase` |

## FUSE

`mirabase sync` needs no FUSE. `mirabase mount` does: fuse3 (`fusermount3`) on Linux; macFUSE on macOS, installed
separately. FUSE-T is not supported, and mounting has not been tested on macOS yet.

A mount reads `.mirabaseignore` from the branch when it starts and follows the changes you save in it, but not those of
other machines until you mount again. A change does not affect files that already wait for their upload. Save the file
empty to end the rules; when you delete it, they hold until you mount again.

On a mount, a successful `fsync` means both the content and the write journal are durable locally. If writing the
journal fails, retry `fsync` on the same handle after resolving the error. Use `mirabase drain` to confirm upload.

If another machine replaces an open file, the handle can still read cached bytes of the original version.
When the server can only supply a different version, the read returns `ESTALE`. Reopen the file to read the
new version from the start.

## Develop

Go 1.27.5 or newer, from this folder:

```sh
go build -o bin/mirabase ./cmd/mirabase
go vet ./... && go test ./...
```

Releases are built by GoReleaser ([.goreleaser.yaml](.goreleaser.yaml)) and published by the release workflow, with
the npm packages from [packaging/npm](packaging/npm/) ([docs/releasing.md](../../docs/releasing.md)).

Apache-2.0. The binaries also contain third-party code under BSD-3-Clause; the notices are in
[THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES).
