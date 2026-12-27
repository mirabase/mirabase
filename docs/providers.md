# Model providers and plugins in Mirabase

Mirabase talks to every external model or tool through a typed **port**. Each port has a **registry**, and one
environment variable picks the implementation. The built-in adapters cover a few hosted model services and anything
that speaks an OpenAI-compatible or Text Embeddings Inference (TEI) protocol, including servers you run yourself. Anything else is a **plugin**: an ES
module you load with `MIRABASE_PROVIDER_PLUGINS`.


Code: `apps/mirabase-engine/src/adapters/registry/` (`ports.ts`, `registry.ts`, `plugins.ts`, `conformance.ts`).

## The ports

| Port | Interface | Selected by | Built in |
|---|---|---|---|
| embedding | `Embedder` | `MIRABASE_EMBEDDING` | `dashscope`, `local` / `openai` (OpenAI-compatible `/embeddings`), `tei`, `hash` (offline, ranks by shared words rather than by meaning: local development and tests) |
| rerank | `Reranker` | `MIRABASE_RERANK` | `jina`, `dashscope`, `openai` (compatible `/rerank`), `tei`, `none` |
| answer | `AnswerProvider` | `MIRABASE_LLM_ANSWER` | `endpoint`: `LLM_ANSWER_*`, else `LLM_*` |
| distill | `FactExtractor` | `MIRABASE_LLM_DISTILL` | `endpoint`: `LLM_DISTILL_*`, else `LLM_*` |
| classify | `EventClassifier` | `MIRABASE_LLM_CLASSIFY` | `endpoint`: `LLM_CLASSIFY_*`, else `LLM_*` (not used by the developer API, which never classifies) |
| ocr | `OcrRecognizer` | `MIRABASE_OCR` | `command` (`MIRABASE_OCR_CMD`; the image ships `dist/recognition/openai-cli.js ocr` for any OpenAI-compatible vision model and `dashscope-cli.js ocr`), `none` |
| asr | `AudioRecognizer` | `MIRABASE_ASR` | `command` (`MIRABASE_WHISPER_CMD`; the image ships `dist/recognition/openai-cli.js asr` for any OpenAI-compatible `/audio/transcriptions` endpoint and `dashscope-cli.js asr`), `none` |
| web_search | `WebSearchProvider` | `MIRABASE_WEB_SEARCH` | `tinyfish`, `none` (not used by the developer API) |

The vector index, object store and main database are ports too (`search-projection/search-index.ts`,
`cloud-api/object-store/`, `packages/database`), but they are not open to plugins yet.

## Configuring the built-in adapters

### Embedding

The Compose stacks of the open-source distribution configure this port for you: an `embeddings` service runs
Qwen3-Embedding-0.6B with llama.cpp, and the engine reaches it as `MIRABASE_EMBEDDING=local` with
`MIRABASE_EMBED_URL=http://embeddings:8080/v1` and `MIRABASE_EMBED_MODEL=qwen3-embedding-0.6b` (1024 dimensions,
`MIRABASE_EMBED_BATCH_LIMIT=8` and `MIRABASE_EMBED_MAX_INFLIGHT=2`, sized for a CPU). Anything below replaces it.

| Variable | Meaning |
|---|---|
| `MIRABASE_EMBEDDING` | `dashscope`, `local`, `openai`, `tei`, `hash`, a plugin id, or unset (`auto`: DashScope if `DASHSCOPE_API_KEY` is set, else `MIRABASE_EMBED_URL`) |
| `MIRABASE_EMBED_URL` | Base URL. `local`/`openai` post to `{url}/embeddings`; `tei` posts to `{url}/embed` |
| `MIRABASE_EMBED_MODEL`, `MIRABASE_EMBED_API_KEY` | Model name and key for `local`/`openai`/`tei` |
| `MIRABASE_EMBED_DIM` | Vector dimensions, 8 to 4096. Default 1024 |
| `MIRABASE_EMBED_SEND_DIMENSIONS` | `off` stops sending `dimensions` (servers that reject the field). Every vector is still checked |
| `MIRABASE_EMBED_BATCH_LIMIT` | Texts per request. Default 64 (`tei`: 32, DashScope: 10) |

The model label (`openai:bge-m3`, `tei:...`) is the identity of the vector space: vectors from two labels are never
compared, and at startup the engine re-embeds every vector stored under another label. The label carries the dimension
when it is not 1024 (`openai:text-embedding-3-small@768`, `hash-v1@64`; a plugin's label gets the same suffix), so
changing `MIRABASE_EMBED_DIM` under the same model is a new vector space too: the next startup re-embeds the existing
content at the new size, and dense search finds it again once that and the projection are done (FTS finds it
meanwhile). At 1024 the label is unchanged, so existing deployments keep their vectors.

**Changing the dimension also means a new vector collection**: an existing collection with another size fails startup
with a message that says so (`MIRABASE_QDRANT_COLLECTION` and `MIRABASE_QDRANT_CENTROID_COLLECTION` name new ones),
and the startup probe reports a model whose vectors do not have the configured size. Re-embedding the whole corpus
embeds every chunk again, like a model change; chunks are sent in batches (`MIRABASE_EMBED_BATCH_LIMIT`), not one
request each. Supported sizes are 8 to 4096.

**How the re-embedding runs.** Every process that works on jobs starts it in the background when it starts, and
serves requests meanwhile.

- With the label unchanged (a restart at the same model and dimension) it finds nothing and costs nothing.
- After a change it goes through the whole corpus once, in batches. Each batch is stored under the new label as soon
  as it is embedded, so a restart continues where the last run stopped and never starts over.
- Worker processes do not coordinate it. Each one that starts while old vectors remain reads the same batches, so
  several workers started together embed the same chunks several times: the stored result is the same, the embedding
  calls are paid once per worker. After a model or dimension change, start one worker, wait for its log line
  `reembedded <n> stale chunks -> <label>`, then start the others.
- A batch that keeps failing ends the run with `startup.reembed_failed` in the log. Nothing is lost: the chunks
  already done stay done, the rest keep their old vectors (and are found by text search), and the next start of a
  worker continues.

Example combinations (the protocols are tested against local stand-ins, not against these exact models): TEI
serving `BAAI/bge-m3` (`MIRABASE_EMBEDDING=tei`, `MIRABASE_EMBED_DIM=1024`); an OpenAI-compatible server such as vLLM
or Ollama serving `nomic-embed-text` (`openai`, `768`, with `MIRABASE_EMBED_SEND_DIMENSIONS=off` if the server rejects
the field). Measure recall on your own corpus before switching.

### Rerank

| Variable | Meaning |
|---|---|
| `MIRABASE_RERANK` | `jina`, `dashscope`, `openai`, `tei`, `none`, a plugin id, or unset (`auto`: Jina if `JINA_API_KEY` is set, else none) |
| `MIRABASE_RERANK_URL` | Full endpoint URL. Required for `openai` and `tei`; overrides the default for `jina` and `dashscope` |
| `MIRABASE_RERANK_MODEL`, `MIRABASE_RERANK_API_KEY` | Model and key (`jina` uses `JINA_API_KEY`, `dashscope` `DASHSCOPE_API_KEY`) |
| `MIRABASE_RERANK_FALLBACK`, `_FALLBACK_URL`, `_FALLBACK_MODEL`, `_FALLBACK_API_KEY`, `MIRABASE_RERANK_FAILOVER_AFTER_MS` | A second reranker used when the first fails or is slower than the threshold (any of the above, or a plugin) |

The relevance floor (`MIRABASE_RERANK_MIN_SCORE`, default 0.1) was calibrated on Jina scores. Another model scores on
another scale: recalibrate it, or set `MIRABASE_RERANK_MIN_SCORE=off` to remove the floor.

### Generation models by role

Each role takes the same variables as `LLM_*` under its own prefix: `LLM_ANSWER_BASE_URL`, `LLM_ANSWER_MODEL`,
`LLM_ANSWER_API_KEY`, `LLM_ANSWER_PROTOCOL` (`openai`, `anthropic`, `gemini`), `LLM_ANSWER_TEMPERATURE`,
`LLM_ANSWER_REASONING_EFFORT`, `LLM_ANSWER_JSON_RESPONSE_FORMAT`, `LLM_ANSWER_ENABLE_THINKING`,
`LLM_ANSWER_THINKING_BUDGET`, `LLM_ANSWER_MAX_TOKENS`, and a fallback under `LLM_ANSWER_FALLBACK_*`. Same for `LLM_DISTILL_*` (memory distillation and the dreaming judge) and
`LLM_CLASSIFY_*` (event classification; the engine still reads and validates it at startup, but the developer API, which
every open-source deployment runs, never classifies, so it has no effect there). A role without its own primary endpoint uses `LLM_*` and `LLM_FALLBACK_*`. A role fallback without a
role primary fails startup.

Give answers their own group even when they use the same model as distillation. With only `LLM_*` set, an answer
inherits that endpoint. On the developer API (`MIRABASE_DEVELOPER_API=on`, which every open-source deployment runs), an
inherited answer on an `openai`-protocol endpoint is capped at `MIRABASE_DEVELOPER_ANSWER_MAX_TOKENS` (2048 by default,
up to 8192; `anthropic` and `gemini` endpoints keep 8192), and only a DashScope endpoint also gets a thinking switch,
from `MIRABASE_DEVELOPER_ANSWER_THINKING` (on by default) and `MIRABASE_DEVELOPER_ANSWER_THINKING_BUDGET` (256); other
providers get no thinking field. `MIRABASE_DEVELOPER_ANSWER_THINKING=inherit` sends neither switch
([Environment variables](environment-variables.md) lists all three). Without the developer API an inherited answer gets
the distillation endpoint's settings: no thinking switch and an output cap of 8192. Either way a model that reasons by
default reasons before every answer, and the reasoning counts toward the cap; it is not forwarded, so the caller sees
nothing until it ends. A group for answers changes that for answers alone:

```
LLM_ANSWER_BASE_URL=<same as LLM_BASE_URL>
LLM_ANSWER_MODEL=<same as LLM_MODEL, or a faster one>
LLM_ANSWER_API_KEY=<same as LLM_API_KEY>
LLM_ANSWER_PROTOCOL=openai
LLM_ANSWER_ENABLE_THINKING=on    # DashScope only (its `enable_thinking`); elsewhere use LLM_ANSWER_REASONING_EFFORT
LLM_ANSWER_THINKING_BUDGET=256   # DashScope only: most reasoning tokens before the answer (`thinking_budget`)
LLM_ANSWER_MAX_TOKENS=2048       # reasoning counts toward it; an answer cut off at the cap is a 502 model_failed
```

Capping `LLM_ANSWER_THINKING_BUDGET` trades some accuracy for a shorter wait before the first answer text; turning
reasoning off (`LLM_ANSWER_ENABLE_THINKING=off`, without a budget) is faster still. How much accuracy each costs depends
on the model and the questions: measure both on your own questions before you choose. A model that does not take `thinking_budget` ignores or rejects
the field: leave it unset there.

Each served answer writes one log line, `llm.answer_served`, with `first_text_ms`, `total_ms`, `input_tokens`,
`output_tokens` and, when the provider reports it, `cached_input_tokens`: enough to see whether the time goes into
reasoning (first text late), into a long output, or into the input.

Two things about the side stages (summary and distillation; classification too where it runs) that are easy to assume otherwise:

- `MIRABASE_SIDE_LLM_MAX_TOKENS` reaches every endpoint those stages use. `MIRABASE_SIDE_LLM_ENABLE_THINKING` sends
  DashScope's `enable_thinking` field to the ones that speak the `openai` protocol; an `anthropic` or `gemini` endpoint
  is left as it is, so a deployment may mix protocols and still set the switch. Other OpenAI-compatible providers
  ignore the field or refuse it with `400`: for them use `LLM_REASONING_EFFORT`, or the provider's own switch in
  `MIRABASE_SIDE_LLM_EXTRA_BODY`. Setting
  `LLM_DISTILL_ENABLE_THINKING` (or another endpoint's own variable) on an endpoint of another protocol still fails
  startup.
- Changing the distillation model does not redo distillation. Results are cached per piece of content, and the cache
  key does not include the model or its endpoint, so content distilled before the change keeps the memories the old
  model wrote; only new or edited text goes to the new one. Reprocessing an entry whose text did not change keeps its
  memories.

## Writing a plugin

A plugin is an ES module whose default export (or export named `plugin`) is `{ name, register(api) }`. `register`
calls `api.<port>.register(id, factory)` once per implementation. The factory receives `{ env, recorder }` and returns
an object of the port's interface; it runs once when the engine starts and may throw to stop startup with its message.

Every call to a plugin is metered like a built-in adapter's: before the call the engine reserves its estimated usage
against the tenant's model budget when the deployment applies one (for example a monthly token quota), and a call over the budget is
not made (`429 quota_exceeded`; web search returns no results instead). A plugin may record its call through
`recorder.record` with the upstream's real usage; if it does not, the engine records one estimated row for it
(provider `other`). The reservation is the engine's: the recorder handed to a plugin has no `admit`. OCR and
transcription plugins are metered where the engine calls them, with the same estimates as the built-in commands
(pages, and the recording's duration). An embedding plugin's label gets the dimension appended when it is not 1024,
like the built-in embedders.

```js
// /opt/mirabase/plugins/acme.mjs
export default {
  name: "acme-models",
  register(api) {
    api.rerank.register("acme", ({ env }) => ({
      model: `acme:${env.ACME_RERANK_MODEL ?? "v1"}`,
      async rerank(query, candidates, topN, signal) {
        signal?.throwIfAborted()
        const response = await fetch(env.ACME_RERANK_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query, documents: candidates.map((c) => c.text) }),
          signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(30_000)]),
        })
        if (!response.ok) throw new Error(`acme rerank failed (${response.status})`)
        const { scores } = await response.json()
        return candidates.map((c, i) => ({ index: c.index, score: scores[i] }))
          .sort((a, b) => b.score - a.score).slice(0, topN)
      },
    }))
  },
}
```

Put the module where the engine can read it (in a container, mount it at that path), add these settings to the
engine's environment and restart the engine:

```dotenv
MIRABASE_PROVIDER_PLUGINS=/opt/mirabase/plugins/acme.mjs   # absolute paths, comma-separated
MIRABASE_RERANK=acme
ACME_RERANK_URL=http://rerank.internal:8080/score
```

Rules:

- Ids are 1 to 64 of `a-z 0-9 - _`, starting with a letter. Built-in ids (`jina`, `tei`, `none`, `auto`, ...) cannot
  be taken, and an id registered twice fails startup naming both plugins.
- A plugin runs inside the engine with the engine's permissions and sees what is sent to it. Load only code you wrote
  or reviewed. The hosted service loads no plugins.
- Types: the package `@mirabase/plugin-api` (`packages/plugin-api`) is the plugin interface on its own, with no
  dependencies: the plugin and registration types, the eight port interfaces, MCP tools, file parsers, processing
  hooks, the conformance kit and the `mirabase-plugin check` command. The engine re-exports it from
  `apps/mirabase-engine/src/adapters/registry/plugin-api.ts`. A plugin needs it only for development (types in JSDoc
  or TypeScript, and the check); nothing is imported from it at run time.
- `mirabase-plugin check plugin.mjs` applies the rules above without an engine, and the registration rules of parsers
  and hooks below (except that a parser cannot claim a built-in format, which only the engine knows); `--conformance`
  also runs the kit below on every provider and every hook point. A parser's output needs a sample file, so the command
  does not run it. `templates/create-mirabase-plugin` scaffolds a plugin project with both wired up. See
  [Package a plugin](develop.md#package-a-plugin).
- Besides the eight model ports, a plugin can register file parsers (`api.parser`) and processing hooks
  (`api.hooks`); see [File parsers](#file-parsers) and [Hooks](#hooks).
- A complete plugin that needs no network is `apps/mirabase-engine/src/adapters/fixtures/example-embedding-plugin.mjs`;
  `apps/mirabase-engine/src/adapters/registry/plugin-api.test.ts` loads it the way a deployment does and runs the
  conformance kit on it.

### The contracts every implementation keeps

- **Embedding**: one L2-normalized vector of exactly `dimensions` finite numbers per input, in input order; `[]` for
  `[]` without a request; reject on an aborted signal. Throw `ProviderRateLimitError` on 429 and
  `ProviderUnavailableError` on 5xx or timeouts if you want the job layer's minute-scale retries.
- **Rerank**: at most `topN` results, each carrying the **candidate's own `index`** (not its array position), no index
  twice, best first. Either every result has a finite `score` (the relevance floor uses it) or none has one (order
  only). A reranker that fails throws; the engine then keeps the fused order and marks the response `partial`.
  With no reranker configured (the starter and `scripts/self-host.sh` defaults), scores are fusion scores, not
  relevance, so do not use them as thresholds; the developer API does not mark those responses `partial`, because
  nothing is degraded against what that deployment normally gives.
  Candidate text has already been authorized: a reranker never sees content the caller may not read.
- **Distill / classify**: `extractFacts(userPrompt, signal, systemPrompt?)` / `classifyEvents(userPrompt, signal)` return
  `{kind: "generated", json}`, `{kind: "failed", reason}` or `{kind: "not_configured"}` with `configured: false`.
- **Answer**: `generateAnswer(...)` returns `{kind: "generated", answer}`, `failed` or `not_configured`; stream text
  through `onDelta`.
- **OCR / ASR**: return `{stdout, stderr, status}` as the command contract does; `status: 0` with the JSON in
  `adapters/recognition-schemas/`, `75` for a rate limit.

### Conformance kit

The conformance kit of `@mirabase/plugin-api` checks those contracts and returns a report; it does not depend on a
test framework. `myReranker` is the object your factory returns:

```ts
import assert from "node:assert/strict"
import { checkRerankProvider } from "@mirabase/plugin-api"
const report = await checkRerankProvider(myReranker, { expectRelevantFirst: true })
assert.ok(report.ok, JSON.stringify(report.checks))
```

The kit exports `checkEmbeddingProvider`, `checkRerankProvider`, `checkJsonChatProvider`, `checkAnswerProvider`,
`checkOcrProvider`, `checkAsrProvider` and `checkWebSearchProvider`. Some checks send real requests: run them against a local server or a
stub, not a paid API. `conformance.test.ts` runs the kit against every built-in adapter behind a local stub server.
For OCR and transcription the package checks the shape of the output; the engine's own
`adapters/registry/conformance.ts` wraps the two checks with its stricter schemas (sizes, languages).

## MCP tools from a plugin

`api.mcpTool.register(tool)` adds a tool to `/mcp`, after the built-in ones. The definition has the fields of a
built-in tool (`name`, `title`, `description`, `behavior`, `requiredCapability`, `lane`, `run`), with `inputSchema` as
JSON Schema.

```js
api.mcpTool.register({
  name: "acme.entries.recent",
  title: "List recent entries",
  description: "Lists the titles of the entries of a Space, newest first.",
  behavior: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
  requiredCapability: "knowledge:read",
  lane: "read",
  inputSchema: { type: "object", properties: { space_id: { type: "string" } }, required: ["space_id"], additionalProperties: false },
  async run({ forward }, input) {
    const listed = await forward({ method: "GET", path: `/v2/entries?space_id=${encodeURIComponent(input.space_id)}` })
    return listed.ok ? { ok: true, body: { titles: listed.body.data.map((entry) => entry.title) } } : listed
  },
})
```

Rules:

- `run(context, input)` receives `{ forward, signal }` only: no database handle, no engine object, no credential.
  `forward({ method, path, body?, contentType?, idempotencyKey?, headers? })` sends one request to the public `/v2` API
  as the caller of the tool and resolves to `{ ok: true, body }` or `{ ok: false, status, error }`. The inner request
  authenticates the caller again (the key is verified again; a signed-in connection's identity is handed over in
  process), so capabilities, key narrowing, Space access, read and write scopes, rate limits, quotas and audit are those
  of the REST route. A tool cannot read or change what its caller could not with the same key.
- `forward` throws for a path that does not start with `/v2/` or has dot segments, and for any header other than
  `if-match`, `if-none-match` and `prefer`. `Authorization` cannot be set.
- A caller without `requiredCapability` does not see the tool and gets `403 forbidden` calling it. Arguments are
  validated against `inputSchema` before `run`. An error thrown by `run` is a JSON-RPC internal error; its message
  goes to the engine's log, not to the client.
- Names are dot-separated lowercase with your own prefix; `mira.` and `mirabase.` are reserved, and a name registered
  twice fails startup.
- Budget: 500 tokens for one tool's listing, 2,500 for all plugin tools together, at most 16 tools, descriptions of at
  most 300 characters. The count is of the listing of the newest protocol, so a declared `outputSchema` is in it. One
  call forwards at most 16 requests. Tools are registered inside `register(api)`; a later `api.mcpTool.register`
  throws. `behavior` is a client hint and is not enforced. With `MIRABASE_DEVELOPER_API` off the tools are not served
  and startup logs `providers.plugin_mcp_tools_not_served`. The engine counts with its tokenizer at startup and refuses to start over the budget, naming
  the tool. This budget is separate from the one of the built-in tools.
- Plugin tools are listed on `/mcp` and `/mcp/full` for every toolset selection, not on `/mcp/lean`, and not for a key
  with a metadata scope. They are not part of the published API description.
- The complete example is `apps/mirabase-engine/src/adapters/fixtures/example-mcp-tool-plugin.mjs`. The permission
  tests are `apps/mirabase-engine/src/developer-api/mcp-plugin-tools.test.ts` (real routes and keys) and
  `apps/mirabase-engine/src/cloud-api/mcp/plugin-tools.test.ts`.

## Retrieval settings and profiles

The `search`, `context` and `answer` requests take optional `rerank`, `min_score`, `max_per_entry` and `profile`;
`search` also takes `tier` and `fields`; all three take `filter.where` (`in`, `not`, `exists`, numeric and date
ranges, `and`/`or`, at most 3 levels and 16 conditions). See the API reference and `/llms.txt`.

A **retrieval profile** is a named set of those settings declared by the deployment in
`MIRABASE_RETRIEVAL_PROFILES` (inline JSON or an absolute file path):

```json
{
  "version": "mirabase.retrieval-profiles/1",
  "profiles": {
    "precise": { "min_score": 0.3, "max_per_entry": 1 },
    "cheap": { "tier": "fast" },
    "wide": { "candidates_per_branch": 48, "rerank_pool": 48 }
  },
  "tenants": { "<tenant id>": { "profiles": { "strict": { "min_score": 0.6 } }, "default": "precise" } },
  "spaces": { "<space id>": { "default": "cheap" } }
}
```

Fields in a request override the profile's; where they conflict, the profile's setting is dropped (`rerank: false`
drops a profile's `min_score`). Without `profile`, the Spaces' common default applies, else the tenant's, else none.
Profiles change widths and selection only (the `RecallPolicy` fields); they cannot change authorization or the order
of the pipeline. Widths are capped at 100. A malformed file fails startup.

## File parsers

A plugin can add a parser for a text-like file type: `api.parser.register(id, { extensions?, mediaTypes?, parse })`.
A complete one is `apps/mirabase-engine/src/adapters/fixtures/example-ics-parser-plugin.mjs`.

- **Claims.** Extensions are lower case with the dot (`.ics`); media types are exact (`text/calendar`), no wildcards
  and not `application/octet-stream`. A matching extension wins over a matching media type. Built-in formats cannot be
  claimed, and a claim two parsers share fails startup naming both plugins. A file whose name has a built-in
  extension is never matched by its declared media type (`pluginParserFor`): `scan.pdf` sent as `text/calendar` is
  read as a PDF.
- **What "built-in" means.** The formats a built-in parser gives structure to (PDF, Office, ebooks, email, images,
  audio, video, HTML, MHTML, SVG, CSV/TSV, subtitles, XMind) and the plain text names `.txt`, `.text`, `.md`,
  `.markdown`, `text/plain`, `text/markdown` (`builtInFormatOf`). Other names the engine reads as plain text only by
  default (`.json`, `.xml`, `.yaml`, `.py`, `.log`, `application/json`, `text/xml`) can be claimed; the plugin then
  reads those files instead of the plain-text reader.
- **`parse(file)`** gets `{ filename, mime, bytes }` (`bytes` is a `Uint8Array`: decode it with `TextDecoder` and do
  not rely on Node `Buffer` methods; the conformance kit passes a plain `Uint8Array`) and returns `{ content, format?, title?, meta?,
  noRecallableContent? }`, or a promise of it. `format` is `text` (default) or `markdown`. `meta` is JSON of at most
  64 KiB and is stored under `parser_meta`; the document's own `parser` field is `plugin:<id>`. Empty content is
  "nothing to recall", with `noRecallableContent` as the reason. Content over the parse limit fails with
  `document_too_large`.
- **Isolation.** The parser runs in the extraction worker thread, with the built-in parsers' time and memory budget
  (`extraction_timeout`, `document_too_large`). The worker loads the plugin file itself, so a parser must come from a
  file named in `MIRABASE_PROVIDER_PLUGINS`; one registered in memory fails the file with `parser_plugin_failed`.
- **Failure.** A parser that throws, or returns the wrong shape, fails the version permanently with
  `parser_plugin_failed`. Only the first line of its message is stored. The file is not read as plain text instead.
  This holds while the plugin is loaded: the claim is looked up again when the file is parsed, so a claimed file
  processed after its plugin was removed from `MIRABASE_PROVIDER_PLUGINS` is read as plain text.
- **Load cost.** A worker thread loads every file in `MIRABASE_PROVIDER_PLUGINS`, not only the one with the parser,
  the first time it parses a claimed file, and that time counts against the file's parse budget. Keep top-level code
  in plugin files light.
- **Not changed.** The stored original is the uploaded bytes. Formats that are not text (images, audio, archives)
  are not open to parser plugins.

`checkFileParser(id, parser, { sample })` in the conformance kit checks the claims, the output shape and that two
runs on the same bytes agree; on damaged bytes a parser may throw an `Error` or return output the engine refuses, both
of which fail the file. `@mirabase/plugin-api` has it, structurally, without an engine; the engine's own
(`adapters/registry/conformance.ts`) also refuses built-in formats and runs the output through the parse stage.

## Hooks

A plugin can run code at two points: `api.hooks.register(id, { beforeIngest?, afterRetrieve? })`. A complete one is
`apps/mirabase-engine/src/adapters/fixtures/example-pii-redaction-plugin.mjs`. Hooks run in registration order, each
on what the one before returned. Retrieval profiles and filters (above) still cover thresholds, per-entry caps and
metadata rules without running your code.

**`beforeIngest(input, { signal })`** runs in the parse stage, on the parsed text of each version, before the chunks,
vectors, summaries or memories derived from that version exist (memories written directly are another path, see "Not
covered yet"). `input` is `{ tenant, entry_id, version_id, source: { kind, filename?,
media_type? }, title?, text, format }` and is frozen. It returns:

- nothing, or `{ action: "accept" }`: keep the text;
- `{ action: "replace", text, title? }`: store and index this text instead. It must not be blank or over the parse
  limit. Position data (pages, anchors, audio segments) and table structure of the version are dropped, and the
  document's metadata lists the hooks that changed it (`ingest_hooks`).
  - `title` replaces the document's title, which is indexed with the text; one line, cut at 500 characters, blank
    for none. `input.title` is the title the document would get: the caller's, else the parser's (an email's subject,
    a PDF's title). A title the hook does not return is kept as it is, so a redacting hook should return it.
  - Metadata the parser copied out of the file is dropped with any change: an email's `from`, `to`, `messageId` and
    `attachments`, an ebook's title and authors, a plugin parser's `parser_meta`. The file name, media type and what
    the engine measured (language, duration) stay;
- `{ action: "reject", reason }`: the version fails permanently with `ingest_rejected`. A one-line reason of plain
  words is shown on `/v2`; anything else is replaced by a fixed sentence.

While a `beforeIngest` hook is registered, a file or text written to a Space is not searchable until the hook has seen
it (the fresh-text buffer is off).

**`afterRetrieve(input, { signal })`** runs at the end of context routing (`POST /v2/retrieval/context`), after the
permission re-check. `input` is `{ tenant, space_ids, task, results }`; each result is `{ id, kind, text, title?, entry_id?,
version_id?, space_id?, path?, url? }` with ids `r1…rN` (`kind` is `passage` or `memory`). It returns nothing (keep
all) or an array of `{ id, text? }` for the results to keep.

- Only `id` and `text` are read. Every other field of a result stays the engine's, so a hook cannot re-point a result
  at another file.
- An id it was not given, or an id twice, fails the request. A hook cannot add a result.
- Citation ids do not change. Token counts are recounted; a rewrite that outgrows the budget costs results from the
  end. `route.rules_fired` gains `hooks:after_retrieve:dropped:N`, `rewritten:N` or `trimmed:N`.

**Both fail closed.** A hook that throws, exceeds its time limit (30 s before ingest, 2 s after retrieval) or answers
outside the contract fails the step with `hook_failed`: the ingest job retries and then fails without indexing the
version; the retrieval request returns a 500 without content. The hook's own error message is not stored or returned.

**Covered.** The context pack, and `POST /v2/retrieval/answer`, whose evidence is a context pack.

**Not covered yet.**

- `afterRetrieve` does not run on `POST /v2/retrieval/search`, file reads or the `/v1` routes. It rewrites a
  result's `text` only: the title, path and URL of a kept result are returned as stored. Drop the result to withhold
  them.
- `beforeIngest` does not change the stored original, or the title and path the caller declared on the entry (the
  document's indexed title is the hook's when it returns one).
- **Account memories.** A memory written with `POST /v2/memories`, and a correction of one, is active in the same
  transaction that stores it (`memory-store/service.ts`), before the parse stage. The hook later sees the memory's
  source text and can reject that version, but the memory statement is already served. Do not rely on `beforeIngest`
  to keep content out of memories written this way; `afterRetrieve` still sees them in a context pack (`kind:
  "memory"`).
- **Lifecycle imports.** `/v1/lifecycle/imports` restores documents as they were exported; no hook runs.
- **Content from before the hook.** Reprocessing does not parse a version again when its parse inputs are unchanged,
  and an index rebuild reuses the stored document, so installing a hook does not redact what is already stored. Only
  versions parsed after the hook was installed have been through it; `afterRetrieve` covers the rest in context packs.

Use `redact_secrets` on ingest for credentials in conversation text.

`checkBeforeIngestHook(id, hooks, { texts? })` and `checkAfterRetrieveHook(id, hooks, { results? })` in the
conformance kit check that decisions are within the contract and repeatable, and that the hook adds no result. Both are
in `@mirabase/plugin-api`, and `mirabase-plugin check --conformance` runs them on every hook a plugin registers.
