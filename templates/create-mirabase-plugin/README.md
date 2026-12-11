# create-mirabase-plugin

Scaffolds a [Mirabase](https://mirabase.io) plugin: one file that registers a model provider and an MCP tool, with a
check command and a test.

```sh
npx create-mirabase-plugin my-plugin
cd my-plugin
npm install
npm run check   # mirabase-plugin check plugin.mjs --conformance
npm test
```

Then start a self-hosted Mirabase with `MIRABASE_PROVIDER_PLUGINS=/absolute/path/to/my-plugin/plugin.mjs`.

Options:

- `--name <plugin-name>`: the plugin's name and the prefix of its ids. Defaults to the directory's name.
- `--plugin-api <version or file:/path>`: the `@mirabase/plugin-api` dependency. Use `file:/absolute/path/to/packages/plugin-api`
  to work against a checkout of the Mirabase repository (run `pnpm --filter @mirabase/plugin-api build` there first).

The plugin interface is documented at <https://mirabase.io/developers/develop>.
