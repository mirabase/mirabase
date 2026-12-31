# One FastMCP server, two clients, one release file

A team MCP server built with [FastMCP](https://gofastmcp.com). It passes on Mirabase's own tools and adds two for the
team's release file, `/launch.md`: `release_status` and `move_release`. One client moves the release from Friday to
Monday. Another, in a new session, gets Monday and the file version it came from. The second client's key can only
read, so Mirabase refuses its change.

```text
writer's client ── writer's key ──┐                 ┌── writer's key ──┐
                                  ├── server.py ────┤                  ├── Mirabase
reader's client ── reader's key ──┘   (has no key)  └── reader's key ──┘
```

## Try it

Requires Docker, `jq` and [uv](https://docs.astral.sh/uv/). From the repository root, start Mirabase and issue two keys
for one new Space. The first start downloads a 610 MiB embedding model that this example does not need. To skip it, put
`MIRABASE_EMBEDDING=hash` in `.env` in the repository root before you start:

```sh
docker compose -f compose.quickstart.yml up -d --wait
./scripts/self-host.sh agent --starter --space ext:release-team --name release-writer
./scripts/self-host.sh agent --starter --space ext:release-team --name release-reader --read-only
```

Start the team server. It needs Mirabase's address and no key:

```sh
cd examples/fastmcp-team-context
(. ~/.config/mirabase/agent-release-writer.env && unset AGENT_KEY && uv run --locked server.py)
```

In a second terminal, in the same directory, load both keys:

```sh
. ~/.config/mirabase/agent-release-writer.env && export WRITER_KEY="$AGENT_KEY"
. ~/.config/mirabase/agent-release-reader.env && export READER_KEY="$AGENT_KEY"
unset AGENT_KEY
TEAM=http://127.0.0.1:8765/mcp
```

The writer creates the file with a Mirabase tool, then moves the date with a team tool:

```sh
uv run --locked fastmcp call "$TEAM" mira.files.write --auth "$WRITER_KEY" path=/launch.md \
  content="$(printf '# Lumen 2.0\n\nRelease date: Friday\n\n- [x] Changelog\n- [ ] Rollback test\n')"
uv run --locked fastmcp call "$TEAM" move_release --auth "$WRITER_KEY" date=Monday
```

If `/launch.md` already exists, Mirabase refuses the first command with `precondition_required`. To start again from
Friday, run `release_status` and repeat the command with `if_match=` and the `version_id` it prints. That replaces the
file and keeps the old version.

The reader gets the new date and its version, and cannot change it:

```sh
uv run --locked fastmcp call "$TEAM" release_status --auth "$READER_KEY"
uv run --locked fastmcp call "$TEAM" move_release --auth "$READER_KEY" date=Tuesday
```

The first command prints the version that `move_release` returned:

```text
{
  "release_date": "Monday",
  "open_items": [
    "Rollback test"
  ],
  "path": "/launch.md",
  "version_id": "ver_cb6dca0e1f21c739"
}
```

The second fails with Mirabase's own error, shortened here:

```text
Missing required capability: knowledge:write (code: forbidden; retryable: false; next: check_permissions)
```

## Test

With the variables from the second terminal:

```sh
uv run --locked test_server.py
```

The test starts its own `server.py` and calls it with FastMCP's `Client`. It writes `/launch.md` in the keys' Space, so
use keys for a Space made for this example. Tested with FastMCP 4.2.12, which `uv.lock` pins, and engine 0.12.0.

## How each caller keeps its own permissions

- **The key passes through.** The server has no `auth` of its own, so FastMCP's `ProxyClient` forwards the caller's
  `Authorization` header. Mirabase checks the key on every request. The team tools use the same client, so they can do
  only what the caller's key allows.
- **The tool list is not cached.** Mirabase lists fewer tools to a read-only key, and `ProxyProvider` shares its cached
  list between callers. With the default cache, a writer's call can fail with `Unknown tool` just after a reader has
  listed the tools. With `cache_ttl=0`, every tool call first lists Mirabase's tools again with the caller's own key,
  which adds requests to each call.
- **Two kinds of refusal.** `move_release` is listed to everyone, and Mirabase refuses the reader's edit. The reader's
  list has no `mira.files.write`, so FastMCP answers a call to it with `Unknown tool`. Mirabase refuses that call as
  well when the reader connects to it directly; the test checks both.
- **A missing or wrong key fails every call.** This follows from `cache_ttl=0` and `provider_error_strategy = "raise"`:
  Mirabase refuses the listing before any tool runs. A tool of your own that never calls Mirabase still runs for every
  caller with a valid key, readers included.
- **If you add `auth=` to the server,** FastMCP stops forwarding `Authorization`, because that token was issued for your
  server. Callers' Mirabase keys then need another way in; do not replace them with one shared key.

The server listens on `127.0.0.1` over plain HTTP. Put TLS in front of it before other machines send keys to it.

## Connect your agent

Give each agent its own key. For Claude Code and Codex, from the second terminal:

```sh
claude mcp add --transport http team-context "$TEAM" --header "Authorization: Bearer $WRITER_KEY"
codex mcp add team-context --url "$TEAM" --bearer-token-env-var READER_KEY
```

Start Codex from a shell where `READER_KEY` is exported.

## Clean up

If you connected an agent, remove its entry. `claude mcp add` saved the writer's key in Claude Code's configuration for
the directory you ran it in, so run the first command there:

```sh
claude mcp remove team-context
codex mcp remove team-context
```

Stop the server with Ctrl-C. `docker compose -f compose.quickstart.yml down -v`, from the repository root, deletes the
starter with all its data. Then delete the two key files, `~/.config/mirabase/agent-release-writer.env` and
`agent-release-reader.env`. If you set `MIRABASE_EMBEDDING=hash`, remove it from `.env`: with it, search matches shared
words, not meaning.
