# Engine and API review notes

Use when the diff touches `apps/mirabase-engine/`, `schema/`, or `sdk/`.

- A new engine directory must be placed in a layer in `architecture.modules.json`.
- Do not add upward imports; fix the import instead of extending
  `scripts/architecture/engine-upward-edges.json` unless the recipe says so.
- Migrations are numbered and never edited after release; new tables with
  `tenant` get the statements from `migrations/tenant-rls-sql.ts`.
- New env vars go in `docs/environment-variables.json` then `pnpm env:reference`.
- SDK types must stay in sync with the OpenAPI document when routes change.
