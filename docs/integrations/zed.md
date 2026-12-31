# Give Zed memory that lasts across sessions

Zed's Agent Panel can save what it learns to Mirabase and look it up in the next thread, from any project. For Mirabase Cloud, open your Zed settings file (`zed: open settings file` from the command palette), merge this into `context_servers` keeping your other settings and servers, and replace the placeholder after `Bearer` with the agent's key from the console:

```json
{
  "context_servers": {
    "mirabase": {
      "url": "https://api.mirabase.io/mcp/lean",
      "headers": {
        "Authorization": "Bearer <your Mirabase API key>"
      }
    }
  }
}
```

Use the agent's own key, never an administrator's. Without the `headers` field, Zed starts the standard MCP OAuth sign-in instead of using a key.

## What you need

- Zed, with a model configured in Zed's Agent Panel (a local model works).
- Docker (if running the self-hosted starter on your machine), or a Mirabase Cloud account ([Quickstart](../quickstart.md)).

## Which file to edit

| File | Applies to |
|---|---|
| Your personal Zed settings file (`zed: open settings file`) | Every project |
| `.zed/settings.json` in a repository | Do **not** put your key here |

Keep the settings and servers already in the file.

> **Important:** Zed does **not** expand environment variables (`$VAR` or `${VAR}`) in a remote server's `headers` (only in a local server's `env`). The API key sits in the settings file in **plain text**, so it belongs only in your own Zed settings file and must never be added to a project's `.zed/settings.json`, which is tracked in the repository. If a key is committed or shared by mistake, revoke it ([A key leaked](../troubleshooting.md#a-key-leaked)).

## Connect to your own engine

A self-hosted engine has no OAuth sign-in. Start the starter (see "Before you start" in [`examples/README.md`](../../examples/README.md)) and issue a key for Zed in your `mirabase` checkout:

```bash
docker compose -f compose.quickstart.yml up -d --wait
./scripts/self-host.sh agent --starter --name zed
```

This writes the agent's key to `~/.config/mirabase/agent-zed.env`. Copy the value of `AGENT_KEY` from that file, open your personal Zed settings file (`zed: open settings file`), and merge this entry:

```json
{
  "context_servers": {
    "mirabase": {
      "url": "http://127.0.0.1:4010/mcp/lean",
      "headers": {
        "Authorization": "Bearer <the agent's key>"
      }
    }
  }
}
```

Use `http://127.0.0.1:4010/mcp/lean` for the six short tools, or `http://127.0.0.1:4010/mcp` for every tool (named `mira.*`). Keep the `Authorization` header. Saving and finding a note does not require a model on the Mirabase side; Zed's agent uses whichever model you configured in Zed.

## Check that it works

Open **Settings → AI → General → MCP Servers** in Zed. The status dot next to `mirabase` should turn green with the tooltip **"Server is active"** (checked on Zed 1.33.0 on Windows against the starter).

Then test across two threads in the Agent Panel (mentioning Mirabase by name helps the model choose the tools):

1. "Save this to Mirabase as `/notes/fixtures.md`: test fixtures are generated, do not edit them by hand."
2. Open a new thread and ask: "Look in Mirabase. May I edit the test fixtures?"

## Share the Space with another agent

[Claude Code](claude-code.md), [Codex](codex.md), [Cursor](cursor.md), and [Gemini CLI](gemini-cli.md) can connect to the same Space, each with its own key or sign-in. What Zed saves is a versioned file, so another agent can read the current text, see who wrote it, and compare revisions.

## Common mistakes

- **Using `$AGENT_KEY` or `${AGENT_KEY}` in `headers`.** Zed does not expand environment variables in remote server `headers`; paste the actual key value into your personal settings file only.
- **Putting the key in `.zed/settings.json`.** Project settings are commonly committed to Git. Keep remote server keys in your personal Zed settings file.
- **Using an administrator or root key.** Issue a dedicated agent key with `./scripts/self-host.sh agent --starter --name zed` (or from the console on Mirabase Cloud).
- **Leaving out `Authorization` on a self-hosted engine.** Without that header, Zed attempts OAuth sign-in, which self-hosted engines do not support.
- **Wrong tool names for your instructions.** `/mcp/lean` exposes `mira_search`, `mira_read`, `mira_save`, `mira_forget`, `mira_list_spaces`, and `mira_history`; `/mcp` exposes every tool named `mira.*`.

## Questions

**Which tools does it get?** With `/mcp/lean`, the six short tools (`mira_search`, `mira_read`, `mira_save`, `mira_forget`, `mira_list_spaces`, `mira_history`). Change the path to `/mcp` for every tool (branches, proposals, cited answers), named `mira.*`.

**Does Zed save conversations on its own?** No. No Mirabase hook runs in Zed; it saves when you ask, or when your instructions tell it to.

**Does Mirabase need a model key for saving and finding notes?** No. On the starter, Zed's agent uses the model you configured in Zed (including a local model).

All the details: [MCP, Zed](../mcp.md#zed) and [Zed host guide](../../integrations/mcp/hosts/zed/README.md).
