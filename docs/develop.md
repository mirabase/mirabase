---
site: develop
description: "Change Mirabase itself: one command starts the engine and the console from a clone with reload, then four worked examples add a Skill, a model provider, an MCP tool and a file parser."
---

# Develop and extend

This page is for changing Mirabase itself. From a clone, one command starts the database, the engine and the console, and restarts them when you edit the code. Four examples follow, from no engine change to a change in the engine. To build an application on the API instead, see [Build on Mirabase](https://mirabase.io/developers/build).

## Start from a clone

You need Git, Docker (Compose 2.24 or newer), Node.js 24 (`.nvmrc`), pnpm (`corepack enable pnpm`), `openssl` and `curl`. The console also needs Go 1.27; without Go the engine still starts.

```bash
git clone https://github.com/mirabase/mirabase.git && cd mirabase
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` stays in the foreground. It starts three things:

<!-- table: What pnpm dev starts -->
| Part | Address | Reloads when |
|---|---|---|
| Database, vector index and object store (Docker) | `127.0.0.1:54379`, `63379`, `9379` | Not applicable |
| Engine | `http://127.0.0.1:4379` | A file under `apps/mirabase-engine/src` changes |
| Console | `http://127.0.0.1:4380` | A file under `apps/developer-console/src` changes |

The first run builds the engine, migrates the database and opens a tenant called `local` with a root API key. It prints the key and a few `curl` lines. Ctrl-C stops the engine and the console; the containers and the data stay. `pnpm dev:stack:down` deletes them.

No model is configured: search works with an offline embedding (`hash`), and `POST /v2/retrieval/answer` returns `503 answer_not_configured`. To use real models, put their variables in `.env.dev` at the repository root ([Configuration](configuration.md)) and start `pnpm dev` again.

In a second terminal, load the address and the key, write a file and search for it:

```bash
eval "$(scripts/dev/stack.sh env)"
curl -s -X PUT "$MIRABASE_API_URL/v2/spaces/default/files?path=/notes/hello.md" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: text/markdown" \
  --data-binary "Mirabase keeps files, knowledge and memory in one place."
curl -s -X POST "$MIRABASE_API_URL/v2/retrieval/search" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"query": "where do files and memory live"}'
```

Open `http://127.0.0.1:4380/files` to see the same file in the console.

> [!NOTE]
> A change under `packages/` is not watched. Rebuild with `pnpm --filter "./packages/*" build`; the engine then restarts. A port that is taken is reported by name: set `MIRABASE_DEV_ENGINE_PORT` or `MIRABASE_DEV_CONSOLE_PORT`; [Troubleshooting](troubleshooting.md) lists the others.

## Add a Skill

A Skill is a file in a Space, so it needs no code. Context packs offer it to Agents by name and description.

```bash
printf -- '---\nname: release-notes\ndescription: Write release notes from the changes merged since the last tag.\n---\n\n1. Read CHANGELOG.md.\n2. Group the changes into Added, Changed and Fixed.\n' > SKILL.md
curl -s -X PUT "$MIRABASE_API_URL/v2/spaces/default/files?path=/.mirabase/skills/release-notes/SKILL.md" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: text/markdown" --data-binary @SKILL.md
curl -s -X POST "$MIRABASE_API_URL/v2/retrieval/context" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"task": "write the release notes"}'
```

The response lists the Skill as an item with `"source": "skills"`. The code that finds Skills is `skillCandidates` in `apps/mirabase-engine/src/recall/context-router/sources.ts`. The official Skills are in [mirabase/skills](https://github.com/mirabase/skills).

## Add a model provider

Embedding, rerank, answer, distillation, classification, OCR, transcription and web search are ports. A provider is a plugin: an ES module that registers an implementation under a new name. It needs no change to the engine. This one answers with the first piece of evidence instead of calling a model. Save it as `echo-answer.mjs` in the root of your clone (the file is yours; do not commit it):

```js
export default {
  name: "echo-answer",
  register(api) {
    api.answer.register("echo", () => ({
      async generateAnswer(question, contexts, onDelta) {
        const first = contexts[0]
        const answer = first === undefined
          ? `Nothing stored answers "${question}".`
          : `${first.text} [${first.label ?? first.index}]`
        onDelta?.(answer)
        return { kind: "generated", answer }
      },
    }))
  },
}
```

Select it in `.env.dev`, then stop `pnpm dev` and start it again:

```bash
printf 'MIRABASE_PROVIDER_PLUGINS=%s/echo-answer.mjs\nMIRABASE_LLM_ANSWER=echo\n' "$PWD" > .env.dev
```

The answer request now returns 200 with a citation instead of 503:

```bash
curl -s -X POST "$MIRABASE_API_URL/v2/retrieval/answer" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"question": "Where do files and memory live?"}'
```

The interface of every port is in `apps/mirabase-engine/src/adapters/registry/plugin-api.ts`. A complete embedding plugin is `apps/mirabase-engine/src/adapters/fixtures/example-embedding-plugin.mjs`. The contracts and the conformance kit are described in [Providers and plugins](providers.md). The test that loads a plugin the way a deployment does:

```bash
pnpm --filter @mirabase/engine exec vitest run --config vitest.unit.config.ts src/adapters/registry/plugin-api.test.ts
```

## Add an MCP tool

Each tool is one definition in `apps/mirabase-engine/src/cloud-api/mcp/developer-tools.ts`. Its `run` forwards one `/v2` request, so permissions, rate limits and errors are those of the REST route. This example lists Spaces. Add the name `"mira.spaces.list"` to `DEVELOPER_MCP_TOOL_NAMES`, and the definition to `DEVELOPER_MCP_TOOLS`:

```ts
developerTool({
  name: "mira.spaces.list", title: "List Spaces", behavior: READS, group: "core",
  description: "Lists the Spaces this key can see: id, name and external_id per Space.",
  output: { type: "object", properties: { data: ARRAY_OF_OBJECTS }, required: ["data"] },
  requiredCapability: "knowledge:read", lane: "read",
  input: z.object({}).strict(),
  run: (context) => forward(context, { method: "GET", path: "/v2/spaces" }),
}),
```

Add the same name to `DevMcpToolName` in `schema/developer/mcp.tsp`. Then regenerate the tool list in the API description. The first command rewrites the generated file and reports the compiled description as out of date; the second compiles it:

```bash
pnpm --filter @mirabase/engine exec vitest run --config vitest.unit.config.ts src/contract-tests/mcp-tool-spec.test.ts -u
npm ci --prefix schema && npm --prefix schema run compile
```

The engine has restarted, so call the tool:

```bash
curl -s -X POST "$MIRABASE_API_URL/mcp" -H "Authorization: Bearer $MIRABASE_API_KEY" \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"mira.spaces.list","arguments":{}}}'
```

Run the tests for tools:

```bash
pnpm --filter @mirabase/engine exec vitest run --config vitest.unit.config.ts src/contract-tests/mcp-tool-spec.test.ts src/cloud-api/mcp/tool-recipe.test.ts src/cloud-api/mcp/token-budget.test.ts
```

> [!NOTE]
> `token-budget.test.ts` fails after you add a tool. That is its purpose: tool definitions are sent on every connection, so their size has a budget. Shorten the description, or raise the budget in the same change and give the reason in the pull request.

The longer recipe is in [Architecture](architecture.md#add-an-mcp-tool).

## Add a file parser

There is no parser registry yet, so a new file type is a change to the engine: open an issue first. This example makes a calendar file (`.ics`) searchable as one line per event. Create `ics.ts` in `apps/mirabase-engine/src/adapters/`:

```ts
import { extname } from "node:path"
import { decodeTextBytes, type FilePayload, type ParsedDocument } from "@mirabase/document-parsing"

export function isIcs(file: Pick<FilePayload, "filename" | "mime">): boolean {
  return file.mime.split(";", 1)[0]?.trim().toLowerCase() === "text/calendar" || extname(file.filename).toLowerCase() === ".ics"
}

/** One line per event, "<start> <summary>", so a search for an event finds its date. */
export function parseIcs(file: FilePayload): ParsedDocument {
  const decoded = decodeTextBytes(file)
  const events: string[] = []
  let start = ""
  let summary = ""
  for (const line of decoded.text.split(/\r?\n/u)) {
    if (line === "BEGIN:VEVENT") { start = ""; summary = "" }
    else if (line.startsWith("DTSTART")) start = line.slice(line.indexOf(":") + 1)
    else if (line.startsWith("SUMMARY:")) summary = line.slice("SUMMARY:".length)
    else if (line === "END:VEVENT") events.push(`${start} ${summary}`.trim())
  }
  return {
    content: events.join("\n"),
    format: "text",
    meta: { filename: file.filename, modality: "calendar", encoding: decoded.encoding, calendar: { event_count: events.length } },
    ...(events.length === 0 ? { noRecallableContent: "calendar has no events" } : {}),
  }
}
```

Call it from `parseTextFile` in `apps/mirabase-engine/src/adapters/parsers.ts`, before the plain-text fallback:

```ts
import { isIcs, parseIcs } from "./ics.js"
// in parseTextFile, after the SVG line:
if (isIcs(file)) return parseIcs(file)
```

Parsers run in an isolated thread, and a test keeps other code from calling them directly. In `apps/mirabase-engine/src/adapters/extraction-isolation.test.ts`, add the function's name to `IN_THREAD_PARSERS` and the new file to `PARSER_MODULES`. Add a test next to it, `ics.test.ts`:

```ts
import { expect, test } from "vitest"
import { parseTextFile } from "./parsers.js"

test("an .ics file becomes one line per event", () => {
  const bytes = new TextEncoder().encode("BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART:20270115T090000Z\nSUMMARY:Launch review\nEND:VEVENT\nEND:VCALENDAR\n")
  const parsed = parseTextFile({ filename: "team.ics", mime: "text/calendar", bytes })
  expect(parsed.content).toBe("20270115T090000Z Launch review")
  expect(parsed.meta?.["calendar"]).toEqual({ event_count: 1 })
})
```

Run it, then write a calendar and search for the event:

```bash
pnpm --filter @mirabase/engine exec vitest run --config vitest.unit.config.ts src/adapters/ics.test.ts src/adapters/extraction-isolation.test.ts
printf 'BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART:20270115T090000Z\nSUMMARY:Launch review\nEND:VEVENT\nEND:VCALENDAR\n' > team.ics
curl -s -X PUT "$MIRABASE_API_URL/v2/spaces/default/files?path=/calendar/team.ics" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: text/calendar" --data-binary @team.ics
curl -s -X POST "$MIRABASE_API_URL/v2/retrieval/search" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" -d '{"query": "launch review"}'
```

The result's `text` is `20270115T090000Z Launch review`. A format that is not text (an archive, an image) also needs a modality in `classifyFile` (`adapters/parsers.ts`), a task in `EXTRACTION_TASKS` (`adapters/extraction-tasks.ts`) and a branch in `apps/mirabase-engine/src/ingest/stage-parse.ts`.

## Check before a pull request

```bash
pnpm check
```

It runs the linter and the module-boundary check, the type check of every package, and the engine's unit tests. It needs no Docker and takes about two minutes. CI also runs the tests that need a database; to run them yourself, use `pnpm test:stack:up` and `pnpm test:integration`. If you changed a page under `docs/`, run `node scripts/docs/check.mjs` ([Writing documentation](contributing-docs.md)).

<a id="next"></a>
## Next steps

- [Architecture](architecture.md): the layers, where new code goes, and how to add a `/v2` route or a migration.
- [Providers and plugins](providers.md): every port's contract.
- [Contributing](../CONTRIBUTING.md): how changes are proposed and reviewed.
