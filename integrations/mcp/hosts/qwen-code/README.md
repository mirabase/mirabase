# Mirabase in Qwen Code

Merge [`settings.json`](settings.json) into Qwen Code's `settings.json`: `~/.qwen/settings.json` for every project, or
`.qwen/settings.json` in a trusted repository for that project only. Keep your other settings and servers when you
merge just the `mcpServers.mirabase` entry.

Get a scoped key for the agent (Mirabase Cloud: in the console; a self-hosted server: as in
[docs/mcp.md](../../../../docs/mcp.md#give-the-agent-its-own-key)) and export it in the shell that starts Qwen Code:

```sh
export AGENT_KEY=mb_agent_...
```

Qwen Code expands `${AGENT_KEY}` in the `Authorization` header, so no key is written to the file. Check the
connection with:

```sh
qwen mcp list
```

To remove the integration, delete the `mirabase` key under `mcpServers` in `~/.qwen/settings.json` or
`.qwen/settings.json`.

The config uses `/mcp/lean`, a short tool list for memory and files that costs the agent the fewest tokens per turn:
`mira_search`, `mira_read`, `mira_save`, `mira_forget`, `mira_list_spaces` and `mira_history`. For every tool
(`mira.*`, including `mira.context`, branches, proposals and cited answers), change `/mcp/lean` to `/mcp`.

**Self-hosted server.** The file here points at Mirabase Cloud. For the local starter, replace
`https://api.mirabase.io/mcp/lean` with `http://127.0.0.1:4010/mcp` (which exposes `mira.*` tools such as
`mira.context`) and keep the `Authorization` header with `${AGENT_KEY}`. Issue the agent's key as in
[docs/mcp.md](../../../../docs/mcp.md#give-the-agent-its-own-key).

Never commit a config with the key itself in it, only with `${AGENT_KEY}`, as these files do. If a key was committed
or shared anyway, revoke it ([A key leaked](../../../../docs/troubleshooting.md#a-key-leaked)).
