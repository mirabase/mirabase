# __PLUGIN_NAME__

A [Mirabase](https://mirabase.io) plugin. `plugin.mjs` registers:

- an embedding provider, selected with `MIRABASE_EMBEDDING=__PLUGIN_NAME__`
- an MCP tool, `__TOOL_PREFIX__.entries.recent`, listed on `/mcp` after the built-in tools

## Develop

```sh
npm install
npm run check   # the export, every registration, and the conformance kit against the provider
npm test
```

`npm run check` calls the provider. If yours reaches a paid service, point it at a local server first.

## Use

Start a self-hosted Mirabase with the absolute path of the file:

```sh
MIRABASE_PROVIDER_PLUGINS=/absolute/path/to/plugin.mjs
MIRABASE_EMBEDDING=__PLUGIN_NAME__
```

A plugin that does not load stops startup with the reason. The hosted service loads no plugins.

## Rules worth knowing

- A plugin runs inside the engine process. Read configuration from the `env` a factory receives.
- A provider id and a tool name are yours to choose, but built-in ids and the `mira.` prefix are taken.
- An MCP tool's `run` gets `{ forward, signal }` only. `forward` sends a request to `/v2` as the caller of the tool:
  the tool can do what the caller's key can do, and nothing else. Paths outside `/v2/` and identity headers are
  refused.
- Tool definitions are resent with every tool listing. One tool has 500 tokens (its `outputSchema` counts), all
  plugin tools of a deployment 2,500, and a deployment lists at most 16. The check command reports an estimate.
- `behavior` is a hint for clients and is not enforced. One call of a tool forwards at most 16 requests.

The interface is documented at <https://mirabase.io/developers/develop>.
