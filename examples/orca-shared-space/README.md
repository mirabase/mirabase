# Every Orca worktree joins one Space

[Orca](https://github.com/stablyai/orca) makes a git worktree for each task and runs an agent in it. With the
[orca.yaml](orca.yaml) in this folder, each new worktree joins one Mirabase Space before its agent starts. The agent then
begins with the handoffs of the others, and what it writes carries its role.

The work is done by [`mirabase-team`](https://github.com/mirabase/skills#several-agents-in-roles), a script without
dependencies that also sets up the hooks of Claude Code and Codex.

## See it run, without Orca

You need Node.js 22 or later, Git and Docker. From the repository root, start the
[starter](../../docs/self-hosting.md#starter), get the script, and run the example:

```sh
docker compose -f compose.quickstart.yml up -d --wait
eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"
git clone --depth 1 https://github.com/mirabase/skills ~/.local/share/mirabase-skills
MIRABASE_TEAM=~/.local/share/mirabase-skills/bin/mirabase-team.mjs node examples/orca-shared-space/try.mjs
```

[try.mjs](try.mjs) takes about 15 seconds. It makes a repository and two worktrees in a temporary folder, and runs the
scripts from `orca.yaml` in Bash with the variables that Orca sets. Then it plays one session in each worktree by
starting the hooks that Claude Code would start, and prints what the second agent reads first:

```text
### /handoffs/worker@fix-total/2027-01-01-sessionf.md
...
## Files edited
- checkout.js (edited 1 time)
```

It checks each step and stops at the first one that fails. With `--codex` at the end, it does the same with the hooks of
Codex. It uses an empty home folder, so your own settings are not
read or changed. A Space named `ext:orca-example-…` stays on the starter. Its two keys end after a day.

**What was not run:** the Orca app, and a real Claude Code or Codex session. The names of the `orca.yaml` keys, the
variables and the order of the steps come from Orca's documentation and source of 31 December 2026
([`5e001ff`](https://github.com/stablyai/orca/tree/5e001ff8db11bed6a7fb28adaa93ef752fe902b0)).

## Use it in your repository

1. **Get the script** on each computer where Orca runs agents, with the `git clone` above. `orca.yaml` looks for it in
   `~/.local/share/mirabase-skills`. For another place, such as the folder of the installed plugin, set `MIRABASE_TEAM` to
   the path of its `bin/mirabase-team.mjs` where Orca's Setup terminal sees it.
2. **Set up the Space once**, in the main checkout: the folder you added to Orca. This makes the Space and a key per
   role, valid for 90 days, and joins the main checkout as `lead`:

   ```sh
   node ~/.local/share/mirabase-skills/bin/mirabase-team.mjs init --space ext:shop --roles lead,worker \
     --admin-key-file ~/.config/mirabase/admin.key --api-url http://127.0.0.1:4010
   ```

   The file holds an administrator's key and nothing else, and only you can read it (`chmod 600`). For the starter, that
   is the key in `MIRABASE_API_KEY` after the `eval` above:
   `(umask 077; mkdir -p ~/.config/mirabase; printf '%s\n' "$MIRABASE_API_KEY" > ~/.config/mirabase/admin.key)`.
   If you use Codex, add `--codex`: in a worktree, Codex runs only the hooks of the main checkout.
   For Mirabase Cloud, leave out `--api-url` and use a key that an Owner or Admin made in the
   [console](https://console.mirabase.io) with all capabilities. Setup does not need the file later: delete it, or keep
   it for `rotate` and `revoke`.
3. **Commit [orca.yaml](orca.yaml)** at the root of the repository, or add its keys to yours. It holds no key and no
   Space id: `assign` takes the Space from the main checkout.
4. **Create a worktree in Orca.** Orca asks before it runs a setup script that came with the repository. Allow it. The
   Setup terminal then ends with a line like `worker@fix-total in Space col_…`.

The agent appears as `worker@<worktree folder>`. To check a worktree at any time:

```sh
node ~/.local/share/mirabase-skills/bin/mirabase-team.mjs status --dir <worktree>
```

All worktrees use the `worker` key. `GET /v2/spaces/{space_id}/activity` therefore names `lead` and `worker`, and the
folder in `/handoffs/` tells the worktrees apart. A `worker` changes files that others wrote by
[proposal](../../docs/access-and-reviews.md#reviews).

## Good to know

- **Codex.** Add `--codex` in two places: to `init` in step 2, and to the `assign` line in `orca.yaml`. Without the first,
  Codex runs no Mirabase hooks in a worktree, and its agent gets no handoffs. Codex asks once whether you trust the hooks.
  They find the key by themselves, but the `mira.*` tools take it from the environment. For the tools, open a terminal in
  the worktree instead of letting Orca start Codex, and run
  `node ~/.local/share/mirabase-skills/bin/mirabase-team.mjs run -- codex` there.
- **Is `assign` needed?** For Claude Code with the Mirabase plugin, not strictly: once the main checkout has joined, a
  worktree joins in its first session. With `assign`, the MCP entry is there before the agent starts, it works without the
  plugin, and it can set up Codex.
- **Files in the worktree.** `assign` writes `.mcp.json`, `.claude/settings.local.json` and `.mirabase/`. They name the key
  file and never hold the key, and git ignores them on this computer. If your repository tracks one of them, it shows up
  as changed.
- **A `mirabase` server in Orca's own list.** `assign` adds one to the worktree. If Orca's list (Settings → MCP servers)
  has one too, turn that one off for this repository in Project Settings → MCP servers. Otherwise an agent can write with
  the key from Orca's list instead of its role's.
- **Removing a worktree.** `scripts.archive` takes the folder off this computer's list of joined folders and tells the
  Space that nobody edits its files any more. Orca reads this script from the main checkout. Orca's own command line runs it only when you add
  `--run-hooks` to `orca worktree rm`. Without it nothing breaks,
  but the list keeps folders that are gone. What the agent wrote stays in the Space.
- **Folder workspaces** in Orca are not git worktrees. This example is for worktrees.
- **Ending access.** `mirabase-team revoke --role worker --admin-key-file <file>` in the main checkout ends the key for all
  worktrees at once.
