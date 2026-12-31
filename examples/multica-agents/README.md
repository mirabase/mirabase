# Give each Multica agent its own Mirabase identity

When Frontend and Reviewer share an MCP entry, both sets of edits have the same author.
[connect.mjs](connect.mjs) gives each selected [Multica](https://github.com/multica-ai/multica)
agent a principal named after it, membership in one existing Space and a key limited to that Space.
Multica still assigns the work. The agents share only what they put in Mirabase.

## Preview a team

Use Node.js 22 or newer on Linux or macOS and a Multica CLI signed in to the right workspace.
Run these commands from this directory. The preview reads Multica's configuration and local state.
It makes no changes and does not contact Mirabase.

```sh
export MIRABASE_API_URL=http://127.0.0.1:4010
multica agent list --output table
node connect.mjs --space default --all --dry-run
```

The URL must work from both this computer and the agent runtime. The starter on loopback works
when both run on this computer. For a remote runtime use HTTPS. To use a project Space, replace
`default` throughout with its id or an existing external reference such as `ext:acme-web`.

## Connect

Use a private file containing just the [administrator key](../../docs/mcp.md#give-the-agent-its-own-key).
For a local starter, create it in a subshell from the repository root. This keeps the root key out of
the shell that runs the Multica CLI and refuses to overwrite an existing file.

```bash
(
  set -eC
  umask 077
  mkdir -p "$HOME/.config/mirabase"
  eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"
  printf '%s\n' "${MIRABASE_API_KEY:?}" > "$HOME/.config/mirabase/multica-admin"
)
```

Back in this directory, replace the example IDs with IDs from the list. Each command reads the key
from the file. Keep that file outside the checkout and away from the agents.

```sh
ADMIN="$HOME/.config/mirabase/multica-admin"
node connect.mjs --space default --admin-key-file "$ADMIN" --agent FRONTEND_ID --agent BACKEND_ID
node connect.mjs --space default --admin-key-file "$ADMIN" --agent REVIEWER_ID --read-only
```

- An editor writes directly and can propose memories for review. A viewer has only `knowledge:read`.
  Use `--read-only` for reviewers and agents reading untrusted pages or documents.
  Use `--all` in place of the ID list only when everyone should have the same access.
- Each agent gets its own `mirabase` HTTP entry. Other visible MCP servers are kept. If the
  configuration is hidden, stop and use a login that can read it. **`--replace-mcp` discards
  hidden servers** and also permits replacing a pre-existing unmanaged `mirabase` entry.
  Avoid concurrent changes in Multica while running this script. Its CLI replaces the whole config.
- The script passes the config to the CLI in a temporary mode-600 file and removes it on return.
  **Multica stores the agent key in its server database.** Encryption at rest requires a configured
  KMS key on the Multica server. Treat the CLI's JSON output as secret.

## Check and rotate

Ask each agent to call `mira.whoami` and check its principal and key name. After a writer saves a
file, check `GET /v2/spaces/{space_id}/activity` for the display name. For an individual writer,
get a cursor from `GET /v2/spaces/{space_id}/changes?actor_id=<principal id>` before the write,
then repeat with `&cursor=<cursor>` afterwards. Check `actor_display_name` and
`written_by.writer_name`. See [Multica](../../docs/mcp.md#multica) for the manual setup and skills.

Running the same command again skips connected IDs, but still looks up the Space. Before changing
anything, the script compares its ID with every saved connection for that engine URL and Space
reference, including teammates added in separate runs. Only `--dry-run` skips the lookup.
If `default` or an external reference now points elsewhere, the batch stops. Check the saved
Space IDs and restore the intended reference before retrying. To move the team, review and revoke
the old access first. To replace one key, add `--rotate` and keep the original Space, URL and role flags.

```sh
node connect.mjs --space default --admin-key-file "$ADMIN" --agent FRONTEND_ID --rotate
```

The principal stays the same. The old key is revoked after Multica accepts the update.
If the CLI reports failure, the script revokes the new key. If revocation fails, run again
to finish that step before requesting another rotation. A lost CLI response may require
another rotation. Check the connection in a new session.

The mode-600 file `~/.config/mirabase/multica-agents.json` holds the engine URL, Space,
role and IDs for each agent, including any pending revocation. It holds no keys.
Keep this file on the computer you use to manage the team. A batch can partially succeed.
After a hard interruption, check Multica and the Mirabase console for unused keys and
principals. Remove a leftover `multica-agents.json.lock` directory only after confirming
no other run is active. Changing roles or moving an agent to a different Space requires
reviewing and removing its old access first.

## Offline tests

```sh
node --test test/connect.test.mjs
```

The tests run the script against a temporary Multica CLI and a loopback API with disposable keys.
