# Mirabase in GitHub Copilot CLI

Merge [`mcp-config.json`](mcp-config.json) into `~/.copilot/mcp-config.json` for every project (`$COPILOT_HOME/mcp-config.json` if you set that variable). VS Code 1.142 or newer reads the same file, so one entry serves both. For one repository, put the entry into `.mcp.json` at its root, which Claude Code and VS Code read too; the CLI reads it only in a folder you trust. Get a key for the agent (Mirabase Cloud: in the console; a self-hosted server: as in [docs/mcp.md](../../../../docs/mcp.md#give-the-agent-its-own-key)) and export it as `AGENT_KEY` in the shell that starts `copilot`; the config names the variable, so no key is written to a file.

To check the connection, run `copilot mcp list`.

**Sign in on Mirabase Cloud.** Leave out the `headers` block, and no key is needed. Start `copilot` and type `/mcp auth mirabase` ([docs/mcp.md](../../../../docs/mcp.md#sign-in-on-mirabase-cloud)).

The config uses `/mcp/lean`, a short tool list for memory and files that costs the agent the fewest tokens per turn: `mira_search`, `mira_read`, `mira_save`, `mira_forget`, `mira_list_spaces` and `mira_history`. For every tool (branches, proposals, cited answers), change `/mcp/lean` to `/mcp`; its tools are named `mira.*`, the names the documentation, the plugin's skills and the Codex section use.

**Self-hosted server.** The files here point at Mirabase Cloud. For your own server, write them with its address, the variable that holds the agent's key and the tool list the documentation names: `node integrations/mcp/dist/cli.js write-configs <dir> --api-url http://127.0.0.1:4010 --key-env AGENT_KEY --tools full` ([build it first](../../README.md#install-into-the-hosts-on-this-machine)), or replace `https://api.mirabase.io/mcp/lean` by hand with your server's address and `/mcp`. A self-hosted server has no OAuth sign-in: issue the agent's key as in [docs/mcp.md](../../../../docs/mcp.md#give-the-agent-its-own-key).

Never commit a config with the key itself in it, only with the variable name, as these files do. If a key was committed or shared anyway, revoke it ([A key leaked](../../../../docs/troubleshooting.md#a-key-leaked)).

Format: `mcpServers.<name>` with `"type": "http"`, `url`, `headers` and `tools` (`["*"]` offers every tool of the server); `${NAME}` is expanded in header values (docs.github.com, [adding MCP servers](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers) and [command reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference), read 2026-12-27). Checked as a file against that documentation; not yet tried in GitHub Copilot CLI.
