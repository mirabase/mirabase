# Mirabase in OpenCode

Merge [`opencode.json`](opencode.json) into `~/.config/opencode/opencode.json` for every project, or put it into a repository's root. OpenCode reads `opencode.jsonc` as well: if you have that file, add the entry there. Get a key for the agent (Mirabase Cloud: in the console; a self-hosted server: as in [docs/mcp.md](../../../../docs/mcp.md#give-the-agent-its-own-key)) and export it as `AGENT_KEY` in the shell that starts `opencode`; the config names the variable, so no key is written to a file.

To check the connection, run `opencode mcp list`.

**Sign in on Mirabase Cloud.** Leave out `headers` and `oauth`, and no key is needed. Run `opencode mcp auth mirabase` ([docs/mcp.md](../../../../docs/mcp.md#sign-in-on-mirabase-cloud)).

The config uses `/mcp/lean`, a short tool list for memory and files that costs the agent the fewest tokens per turn: `mira_search`, `mira_read`, `mira_save`, `mira_forget`, `mira_list_spaces` and `mira_history`. For every tool (branches, proposals, cited answers), change `/mcp/lean` to `/mcp`; its tools are named `mira.*`, the names the documentation, the plugin's skills and the Codex section use.

**Self-hosted server.** The files here point at Mirabase Cloud. For your own server, write them with its address, the variable that holds the agent's key and the tool list the documentation names: `node integrations/mcp/dist/cli.js write-configs <dir> --api-url http://127.0.0.1:4010 --key-env AGENT_KEY --tools full` ([build it first](../../README.md#install-into-the-hosts-on-this-machine)), or replace `https://api.mirabase.io/mcp/lean` by hand with your server's address and `/mcp`. A self-hosted server has no OAuth sign-in: issue the agent's key as in [docs/mcp.md](../../../../docs/mcp.md#give-the-agent-its-own-key).

Never commit a config with the key itself in it, only with the variable name, as these files do. If a key was committed or shared anyway, revoke it ([A key leaked](../../../../docs/troubleshooting.md#a-key-leaked)).

Format: `mcp.<name>` with `"type": "remote"`, `url`, `headers` and `oauth`; `{env:NAME}` is replaced by the variable (opencode.ai, [MCP servers](https://opencode.ai/docs/mcp-servers) and [config](https://opencode.ai/docs/config), read 2026-12-27). OpenCode 2 keeps servers under `mcp.servers` and still reads this form ([migration](https://opencode.ai/docs/migrate-v1)). Checked as a file against that documentation; not yet tried in OpenCode.
