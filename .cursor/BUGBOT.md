# Mirabase review rules for Bugbot

You review pull requests against this repository. Prefer correctness, tenancy
and API safety over style. Skip formatting-only nits.

## Always flag

- Identity or tenancy fields (`tenant_id`, `user_id`, `principal_id`) accepted
  from a request body instead of the server-side directory.
- SQL that runs without the tenant set, or a new table with a `tenant` column
  that lacks row-level security.
- Retrieval that returns content or decides access without going through
  `rehydrateAuthorizedRecallCandidates`.
- Parsers of uploaded or fetched content called outside the isolated workers in
  `adapters/extraction.ts`.
- Path writes that bypass `PathWriter` / `openPathWriter`, or that mutate an
  existing version in place.
- New `/v2` error codes without a remediation entry, or MCP tools that are not
  exactly one `/v2` request.
- Secrets, API keys, or credentials committed or logged in full.

## Soften or skip

- Pure docs, translations, and changelog wording unless they invent API
  behaviour.
- Dependabot-only compose image bumps that only change a digest or tag with no
  config change.
- Test-only changes that do not weaken an authorization or boundary check.

## Project context

- Layers and import rules live in `architecture.modules.json` and `AGENTS.md`.
- Public API and data-model changes need the `rfc` process in `GOVERNANCE.md`.
- Maintainer to ping for engine, permissions and migrations: `@wanikua`.

## Links

- [Engine notes](bugbot/engine.md)
- [Engine layer and tenancy rules](../AGENTS.md)
- [Contributing and which tests to run](../CONTRIBUTING.md)
