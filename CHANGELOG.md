# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [Semantic Versioning](https://semver.org/), as described in [docs/versioning.md](docs/versioning.md).

The engine, the API document, the TypeScript, Python and Go SDKs, the integration packages and the CLI share one version number.

<!--
Template for each release. Keep the headings in this order and leave out the empty ones.
"Breaking changes" and "Migrations" are required in every release, even when they say "None".

## [X.Y.Z] - YYYY-MM-DD

### Breaking changes
### Migrations
(Does this release need a stop-the-world upgrade? Which migrations run, and how long might they take?)
### Added
### Changed
### Deprecated
### Removed
### Fixed
### Security
-->

## [Unreleased]

<!-- Release step for 0.11.0: rename the heading of 0.11.0-rc.4 below to "## [0.11.0] - YYYY-MM-DD" with the day the v0.11.0 tag is pushed, change its first line to "The first public release.", move the entries under [Unreleased] into it (its "Breaking changes" then lists the upgrade from 0.11.0-rc.4 in place of "None."), and replace the link references at the end with an [Unreleased] compare link from v0.11.0 and a [0.11.0] release link. The release workflow refuses a tag whose version has no dated entry. -->

## [0.11.0-rc.4] - 2026-12-09

Release candidate of 0.11.0, the first public release.

### Breaking changes

- The one-machine Compose stack (`docker-compose.yml`) runs Qdrant 1.20.3 instead of 1.12.5 and SeaweedFS 4.57 instead of 3.80. Qdrant converts its data only from the previous minor version, so an installation from 0.11.0-rc.3, or from `main` before this change, starts each minor version in between before the new engine. SeaweedFS reads a new signing key, `.self-host/objects.env`, which `./scripts/self-host.sh init` writes; Compose does not start without it. The steps are in [docs/self-hosting.md](docs/self-hosting.md#upgrading). The starter, the Helm chart and the AWS CloudFormation template run neither and are not affected.
- The starter (`compose.quickstart.yml`) no longer connects the stand-in model by itself. With no model chosen, files, versions, search and context packs work, `POST /v2/retrieval/answer` returns `503 answer_not_configured` and no memories are extracted. `./scripts/setup-models.sh` asks which model to use; `--provider stand-in` connects the stand-in, as the examples and CI do. A starter from an earlier checkout keeps its data; files it stored with the stand-in keep the stand-in's memories until `starter redistill` (below) replaces them.

### Migrations

Migration core/4 (`branch-node-occurred-at`) adds a nullable `occurred_at` column to `branch_nodes` and `branch_checkpoint_nodes`. It is backward compatible: a rolling upgrade works, and `node dist/migrate.js` runs it.

### Added

- `mirabase web` serves the Mirabase console on a loopback address: the application Mirabase Cloud serves as its console (`apps/developer-console`), built without accounts, teams and billing. Overview, Files, Memory, Context, API keys with "Connect an agent" (a key for one agent, limited to one Space), Spaces, Request logs and Processing. The page never holds the API key; it works with a self-hosted engine and with Mirabase Cloud ([the console](docs/sdks.md#the-console)). The console is compiled into the release binaries and the npm packages; a binary built without it serves the dashboard below.
- `mirabase web --classic`: the smaller local dashboard (queue and usage, agent hosts and keys, Spaces and files, retrieval). Contributed by 千逐 in [#1](https://github.com/mirabase/mirabase/pull/1); the console is served under the protections it introduced (loopback only, a one-time page token, `Host` and `Origin` checks).
- `models-setup-cli` (the model setup for Windows without WSL) takes `--provider stand-in`, as `setup-models.sh` does.
- `node dist/starter/main.js redistill` queues the starter's files that were stored with no model, or distilled by the stand-in, for the model that is connected now; `setup-models.sh` counts them and offers to run it.
- `setup-models.sh --embedding ollama` uses an embedding model in Ollama on this machine, which is many times faster than the bundled model on a laptop.
- `MIRABASE_QUERY_EMBED_WAIT_MS`: how long search and context wait for the query's embedding before they answer from word matches with `partial: true` (2.5 seconds on the starter; unset waits until the deadline).
- The starter's banner names the engine version and the commit the image was built from, and says when the image was not built from this checkout (another engine version, or other engine sources), with the command that rebuilds it; `env` says so too. `compose.quickstart.yml` mounts the checkout's engine sources read-only for the comparison; the image keeps a digest of the sources it was built from, so an installation from a release archive and a published image compare as well. The commit comes from the build argument `MIRABASE_SOURCE_REVISION`, which the release workflow sets; a local build without it says "commit not recorded".
- `mirabase sync --once` ends with a summary: how many files were uploaded, left unchanged, deleted and downloaded, and the `mirabase branch merge … --message … --space …` command that brings the changes into the main line.
- `models-check --deep` (`setup-models.sh --check --deep`, `self-host.sh doctor --deep`) reads a small generated image with known text through the configured OCR and reports `ok`, `warn` (part of the text) or `failed`; without OCR the row says `not configured`.

### Changed

- Where `MIRABASE_EMBED_MAX_INFLIGHT` limits embedding calls (the starter and the one-machine stack set it), indexing leaves one of them to queries, so a search no longer waits behind a bulk import. On the starter, a file's summary and memories start 10 and 30 seconds after it is stored, and `MIRABASE_MEMORY_EVIDENCE` is on.
- The CLI's `sync` and `mount` leave out `.obsidian/`, `.trash/`, swap, lock and backup files, `*.tmp`, `Thumbs.db` and `desktop.ini` by default; `.mirabaseignore` brings one back with `!`.
- `partial` now means "weaker than this deployment normally gives". A deployment without a reranker (the default on the starter and the one-machine stack) no longer returns `partial: true` on every search, context and answer response; its scores are still fused rank scores, not relevance, and `min_score` is not applied. `partial: true` still reports a query embedding that did not arrive in time, and a configured reranker that failed, timed out or was skipped.
- Context packs: when memories come attached to the passages they were distilled from (`items[].memory`), `route.sources` reports the `memory` source with `why: "attached_to_items"` instead of `no_candidates`.
- Dates given to the model carry their weekday, computed by the server: the `Date:` line of a memory extraction (`Date: 2026-12-09 (Wednesday)`) and the times of the evidence an answer is written from. A file already distilled is asked about again the next time it is edited or re-distilled.
- Search: a hit whose text repeats an earlier hit's from another file (one file stored at several paths) moves behind the other hits, so copies no longer hold the first ranks. Every copy is still in the result.
- With `MIRABASE_MEMORY_EVIDENCE` on, a question with a vague word for the recent past (`最近`, `近期`, `前几天`, "recently", "lately") is read as a soft window of the last 30 days (7 for "a few days"), with half the boost of a stated range.
- The CLI's `sync` sends each file's modification time as `occurred_at`, and a branch write now takes `occurred_at` (`PUT files?branch=…&occurred_at=…`, a `files/batch` item, an upload completion on a branch): it stays with the file on the branch and lands on the Entry when the branch is merged, so "recently" tells an imported library's files apart by when they were written, not when they were imported. A file whose time is before 1970 or more than a day ahead is sent without one. `metadata` and `memory_exclude` are still main only. Migration core/4 adds a nullable `occurred_at` column to `branch_nodes` and `branch_checkpoint_nodes`; it is backward compatible, so a rolling upgrade works.
- The READMEs open with the files-to-memory film and the four layers; the terminal recording is in the Quickstart.
- `docker-compose.yml`: Qdrant 1.20.3 and SeaweedFS 4.57, whose S3 gateway refuses admin calls without a token signed with the key in `.self-host/objects.env`.
- The starter banner's `eval "$(… exec -T engine node dist/starter/main.js env)"` line has `-T`: without it the output read by `eval` ends its lines with carriage returns.
- A memory extraction that fails and will be retried is logged at `warn` (`job.failed` with `retry: true`); only the last attempt is logged at `error`.
- docs: `LLM_CLASSIFY_*` is marked as having no effect on the developer API, and [Configuration](docs/configuration.md) says that `MIRABASE_MEMORY_EVIDENCE` is on in the starter and off in the one-machine stack, and why.

### Fixed

- `POST /v2/retrieval/search` no longer answers `409 evidence_changed` when a file's summary or memories land while the search runs; like context, it redoes the search once. The starter's demo hit this on a fresh install.
- Linux: `./scripts/self-host.sh doctor`, `up` and `setup-models.sh` tell a missing Docker from one the user may not use (the `docker` group), name the socket they could not open, and check that containers can reach each other (a host firewall with `FORWARD DROP`, such as iptables-legacy, blocks the stack). A failed database connection names the host and port it tried.
- `POST /v2/retrieval/context` with `query` instead of `task` says "context takes `task` (search takes `query`)"; the READMEs' first call shows both.
- `self-host.sh` runs on the bash 3.2 that ships with macOS.

## [0.11.0-rc.3] - 2026-12-08

Release candidate of 0.11.0, the first public release. The tag `v0.11.0-rc.2` exists but published nothing: its release run
stopped on a workflow error, fixed in this candidate.

### Breaking changes

None.

### Migrations

A new installation runs every migration once (`node dist/migrate.js`).

### Added

- Engine serving the developer API (`/v2`) and an MCP server (`/mcp`, with toolsets; versions, diff, revert, branches and proposals are MCP tools too): Spaces, path-addressed files with immutable versions, diff, lineage and revert; branches with checkpoints, rollback and merge (all at once or not at all up to 1,000 paths; larger merges run as a resumable background job); proposals; trash and restore; uploads; imports and exports; webhooks; change feed.
- Retrieval: hybrid lexical and dense search with optional reranking, context packs within a token budget, and answers whose citations name file versions and that abstain without evidence.
- Memory: memories distilled from files and conversations, with provenance, review, correction and forgetting; a memory you wrote or corrected can be undone within 30 minutes.
- Access control: principals for people and agents; API keys limited by capability, Space, tag and expiry; directory limits on a principal's Space membership; audit events.
- Limits you set: per-key request rates, concurrency and per-tenant quotas (`MIRABASE_DEVELOPER_*`); `0` removes the storage and monthly-write quotas ([docs/configuration.md](docs/configuration.md#limits)).
- TypeScript SDK (`@mirabase/sdk`), Python SDK (`mirabase`) and Go SDK (`sdk-go`).
- Integration packages, released with the SDKs under the same version: for the Vercel AI SDK, LangChain.js, LangGraph.js, Mastra and the OpenAI Agents SDK on npm (`@mirabase/vercel-ai`, `@mirabase/langchain`, `@mirabase/langgraph`, `@mirabase/mastra`, `@mirabase/openai-agents`), for LangChain, LangGraph, LlamaIndex, CrewAI and the OpenAI Agents SDK on PyPI (`mirabase-langchain`, `mirabase-langgraph`, `mirabase-llamaindex`, `mirabase-crewai`, `mirabase-openai-agents`), an installer of MCP host configs (`@mirabase/mcp`) and an importer of Mem0, Zep and Letta exports (`@mirabase/migrate`).
- Go CLI that syncs a directory with a Space or mounts one with FUSE. The Claude Code plugin and the Codex instructions are in [mirabase/skills](https://github.com/mirabase/skills).
- One-line installer for the starter (`scripts/install.sh`): downloads the latest release without Git, uses its published engine image, starts it, and upgrades an install in place after a backup.
- Starter deployment (`compose.quickstart.yml`: the engine, PostgreSQL, a stand-in chat model and a small embedding model), local stack for contributors (`pnpm dev:stack`), container image, Docker Compose file for one machine, Helm chart, AWS CloudFormation template, migrations as a separate step, Prometheus metrics.

[Unreleased]: https://github.com/mirabase/mirabase/compare/v0.11.0-rc.4...HEAD
[0.11.0-rc.4]: https://github.com/mirabase/mirabase/releases/tag/v0.11.0-rc.4
[0.11.0-rc.3]: https://github.com/mirabase/mirabase/releases/tag/v0.11.0-rc.3
