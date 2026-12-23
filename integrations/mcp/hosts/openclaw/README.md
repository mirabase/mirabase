# Mirabase in OpenClaw

OpenClaw is a personal agent that people reach from their chat apps. Connected to Mirabase, it can use the notes and
decisions your coding agents already share.

Save the server with one command. Get a key for the agent (Mirabase Cloud: in the console; a self-hosted server: as
in [docs/mcp.md](../../../../docs/mcp.md#give-the-agent-its-own-key)) and export it as `AGENT_KEY` in the
environment the OpenClaw Gateway runs in, then run:

```sh
openclaw mcp set mirabase '{"url":"https://api.mirabase.io/mcp/lean","transport":"streamable-http","headers":{"Authorization":"Bearer ${AGENT_KEY}"}}'
openclaw mcp doctor
openclaw mcp status --verbose
```

[`openclaw.json`](openclaw.json) here holds the same entry as a config fragment, under `mcp.servers`, if you would
rather merge it into your OpenClaw config by hand. Keep your other settings and servers when you merge.

`transport` must be `"streamable-http"`: without it OpenClaw uses the older SSE transport. The header names the
variable, `${AGENT_KEY}`, and OpenClaw fills it in from the environment, so no file holds the key. Do not write the
key itself into the header: `openclaw mcp doctor` warns when a header holds a literal secret, and that warning means
the key is sitting in a file.

The config uses `/mcp/lean`, a short tool list for memory and files that costs the agent the fewest tokens per
turn: `mira_search`, `mira_read`, `mira_save`, `mira_forget`, `mira_list_spaces` and `mira_history`. For every
tool (branches, proposals, cited answers), change `/mcp/lean` to `/mcp`; its tools are named `mira.*`, the names
the documentation, the plugin's skills and the Codex section use.

**Which key to give it.** More than one person can message the same agent, and everyone who can message it can
reach what its key reaches: there is no per-sender limit on a key. Give OpenClaw a key of its own, limited to one
Space, and a read-only one if it should only search. Do not give it a key that reaches Spaces the people in its
chats should not see.

**Sign in on Mirabase Cloud.** OpenClaw also supports OAuth for remote servers, so on Mirabase Cloud the address
alone is enough, with no header and no key:

```sh
openclaw mcp set mirabase '{"url":"https://api.mirabase.io/mcp","transport":"streamable-http","auth":"oauth"}'
openclaw mcp login mirabase
```

Approve the connection in the Mirabase console, choosing the Spaces and permissions for it, then check with
`openclaw mcp status --verbose`. By default everyone who uses the agent shares this one sign-in, so choose its
Spaces as carefully as a key's; OpenClaw's `oauth.identity: "per-requester"` gives each person their own account
instead, and needs a public HTTPS address for the Gateway. A client that signs in at `/mcp` gets the lean tool
set; for every tool (`mira.*`) sign in at `https://api.mirabase.io/mcp/full` instead. See
[Sign in on Mirabase Cloud](../../../../docs/mcp.md#sign-in-on-mirabase-cloud).

**Self-hosted server.** The files here point at Mirabase Cloud. For your own server, replace
`https://api.mirabase.io/mcp/lean` with your server's address and `/mcp/lean` or `/mcp`; on the starter that is
`http://127.0.0.1:4010/mcp/lean`. Keep `transport` and the `Authorization` header. A self-hosted server has no
OAuth sign-in: issue the agent's key as in
[docs/mcp.md](../../../../docs/mcp.md#give-the-agent-its-own-key).

Never commit a config with the key itself in it, only with the variable name, as these files do. If a key was
committed or shared anyway, revoke it ([A key leaked](../../../../docs/troubleshooting.md#a-key-leaked)).

Format: `mcp.servers.<name>` with `url`, `transport: "streamable-http"` and `headers`; `${VAR}` in a header value
is filled in from the environment, and `openclaw mcp doctor` warns about literal secrets in `headers`
(OpenClaw `docs/cli/mcp/transports.md`, read 2026-12-23).
