---
site: develop
description: "修改 Mirabase 本身：一条命令从克隆的仓库启动引擎和控制台并自动重载，随后用四个示例添加 Skill、模型供应商、MCP 工具和文件解析器。"
---

# 二次开发

本页说明如何修改 Mirabase 本身。克隆仓库后，一条命令启动数据库、引擎和控制台，修改代码后自动重启。随后是四个示例，从不改引擎到修改引擎。如需基于 API 开发应用，见[基于 Mirabase 开发](https://mirabase.io/zh/developers/build)。

## 从克隆开始

需要 Git、Docker（Compose 2.24 及以上）、Node.js 24（`.nvmrc`）、pnpm（`corepack enable pnpm`）、`openssl` 和 `curl`。控制台还需要 Go 1.27；没有 Go 时引擎仍可启动。

```bash
git clone https://github.com/mirabase/mirabase.git && cd mirabase
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` 在前台运行，启动三部分：

<!-- table: pnpm dev 启动的内容 -->
| 部分 | 地址 | 何时重载 |
|---|---|---|
| 数据库、向量索引和对象存储（Docker） | `127.0.0.1:54379`、`63379`、`9379` | 不适用 |
| 引擎 | `http://127.0.0.1:4379` | `apps/mirabase-engine/src` 下的文件变化 |
| 控制台 | `http://127.0.0.1:4380` | `apps/developer-console/src` 下的文件变化 |

首次运行会构建引擎、迁移数据库，并创建名为 `local` 的租户和根 API Key，随后打印 Key 和几条 `curl` 命令。Ctrl-C 停止引擎和控制台，容器和数据保留。`pnpm dev:stack:down` 删除容器和数据。

默认不配置模型：检索使用离线向量（`hash`），`POST /v2/retrieval/answer` 返回 `503 answer_not_configured`。要使用真实模型，把模型变量写入仓库根目录的 `.env.dev`（见[配置](../configuration.md)），再重新运行 `pnpm dev`。

在第二个终端载入地址和 Key，写入一个文件并检索：

```bash
eval "$(scripts/dev/stack.sh env)"
curl -s -X PUT "$MIRABASE_API_URL/v2/spaces/default/files?path=/notes/hello.md" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: text/markdown" \
  --data-binary "Mirabase keeps files, knowledge and memory in one place."
curl -s -X POST "$MIRABASE_API_URL/v2/retrieval/search" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"query": "where do files and memory live"}'
```

打开 `http://127.0.0.1:4380/files`，在控制台查看同一个文件。

> [!NOTE]
> `packages/` 下的修改不会被监听。运行 `pnpm --filter "./packages/*" build` 重新构建，引擎随后重启。端口被占用时会按名称报错：设置 `MIRABASE_DEV_ENGINE_PORT` 或 `MIRABASE_DEV_CONSOLE_PORT`，其余变量见[排错](../troubleshooting.md)。

## 添加 Skill

Skill 是 Space 中的一个文件，不需要写代码。上下文包按名称和描述把它提供给 Agent。

```bash
printf -- '---\nname: release-notes\ndescription: Write release notes from the changes merged since the last tag.\n---\n\n1. Read CHANGELOG.md.\n2. Group the changes into Added, Changed and Fixed.\n' > SKILL.md
curl -s -X PUT "$MIRABASE_API_URL/v2/spaces/default/files?path=/.mirabase/skills/release-notes/SKILL.md" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: text/markdown" --data-binary @SKILL.md
curl -s -X POST "$MIRABASE_API_URL/v2/retrieval/context" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"task": "write the release notes"}'
```

响应中有一项 `"source": "skills"`，即这个 Skill。查找 Skill 的代码是 `apps/mirabase-engine/src/recall/context-router/sources.ts` 中的 `skillCandidates`。官方 Skill 在 [mirabase/skills](https://github.com/mirabase/skills)。

## 添加模型供应商

向量、重排、回答、提炼、分类、OCR、转写和网页搜索都是端口。供应商以插件形式接入：一个 ES 模块，用新名称注册一个实现，不需要修改引擎。下面的插件不调用模型，直接用第一条证据作答。把它保存为克隆目录根下的 `echo-answer.mjs`（这是你自己的文件，不要提交）：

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

在 `.env.dev` 中选用它，然后停止并重新运行 `pnpm dev`：

```bash
printf 'MIRABASE_PROVIDER_PLUGINS=%s/echo-answer.mjs\nMIRABASE_LLM_ANSWER=echo\n' "$PWD" > .env.dev
```

回答请求现在返回 200 和引用，不再是 503：

```bash
curl -s -X POST "$MIRABASE_API_URL/v2/retrieval/answer" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"question": "Where do files and memory live?"}'
```

各端口的接口在 `apps/mirabase-engine/src/adapters/registry/plugin-api.ts`。完整的向量插件示例是 `apps/mirabase-engine/src/adapters/fixtures/example-embedding-plugin.mjs`。各端口的约定和一致性检查工具见[供应商与插件](../providers.md)。下面的测试按部署时的方式加载插件：

```bash
pnpm --filter @mirabase/engine exec vitest run --config vitest.unit.config.ts src/adapters/registry/plugin-api.test.ts
```

## 添加 MCP 工具

每个工具是 `apps/mirabase-engine/src/cloud-api/mcp/developer-tools.ts` 中的一个定义。它的 `run` 转发一个 `/v2` 请求，因此权限、限流和错误都与 REST 路由一致。本示例列出 Space。把名称 `"mira.spaces.list"` 加入 `DEVELOPER_MCP_TOOL_NAMES`，把定义加入 `DEVELOPER_MCP_TOOLS`：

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

把同一个名称加入 `schema/developer/mcp.tsp` 的 `DevMcpToolName`。然后重新生成 API 描述中的工具列表。第一条命令重写生成文件，并报告编译后的描述已过期；第二条命令编译它：

```bash
pnpm --filter @mirabase/engine exec vitest run --config vitest.unit.config.ts src/contract-tests/mcp-tool-spec.test.ts -u
npm ci --prefix schema && npm --prefix schema run compile
```

引擎已经重启，可以调用这个工具：

```bash
curl -s -X POST "$MIRABASE_API_URL/mcp" -H "Authorization: Bearer $MIRABASE_API_KEY" \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"mira.spaces.list","arguments":{}}}'
```

运行工具相关的测试：

```bash
pnpm --filter @mirabase/engine exec vitest run --config vitest.unit.config.ts src/contract-tests/mcp-tool-spec.test.ts src/cloud-api/mcp/tool-recipe.test.ts src/cloud-api/mcp/token-budget.test.ts
```

> [!NOTE]
> 添加工具后 `token-budget.test.ts` 会失败，这正是它的用途：工具定义在每次连接时都要发送，所以体积有预算。缩短描述，或在同一个改动中提高预算，并在 Pull Request 中说明原因。

更完整的步骤见[架构](../architecture.md#add-an-mcp-tool)。

## 添加文件解析器

目前没有解析器注册表，新文件类型需要修改引擎：请先提 Issue。本示例让日历文件（`.ics`）按每个事件一行被检索。在 `apps/mirabase-engine/src/adapters/` 下创建 `ics.ts`：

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

在 `apps/mirabase-engine/src/adapters/parsers.ts` 的 `parseTextFile` 中调用它，位置在纯文本兜底之前：

```ts
import { isIcs, parseIcs } from "./ics.js"
// in parseTextFile, after the SVG line:
if (isIcs(file)) return parseIcs(file)
```

解析器在隔离线程中运行，有一个测试禁止其他代码直接调用解析器。在 `apps/mirabase-engine/src/adapters/extraction-isolation.test.ts` 中，把函数名加入 `IN_THREAD_PARSERS`，把新文件加入 `PARSER_MODULES`。再在旁边添加测试 `ics.test.ts`：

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

运行测试，然后写入一个日历文件并检索其中的事件：

```bash
pnpm --filter @mirabase/engine exec vitest run --config vitest.unit.config.ts src/adapters/ics.test.ts src/adapters/extraction-isolation.test.ts
printf 'BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART:20270115T090000Z\nSUMMARY:Launch review\nEND:VEVENT\nEND:VCALENDAR\n' > team.ics
curl -s -X PUT "$MIRABASE_API_URL/v2/spaces/default/files?path=/calendar/team.ics" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: text/calendar" --data-binary @team.ics
curl -s -X POST "$MIRABASE_API_URL/v2/retrieval/search" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" -d '{"query": "launch review"}'
```

结果的 `text` 是 `20270115T090000Z Launch review`。非文本格式（压缩包、图片）还需要在 `classifyFile`（`adapters/parsers.ts`）中增加模态，在 `EXTRACTION_TASKS`（`adapters/extraction-tasks.ts`）中增加任务，并在 `apps/mirabase-engine/src/ingest/stage-parse.ts` 中增加分支。

## 提交 Pull Request 前的检查

```bash
pnpm check
```

它运行代码检查和模块边界检查、所有包的类型检查，以及引擎的单元测试。不需要 Docker，约两分钟。CI 还会运行需要数据库的测试；如需在本地运行，使用 `pnpm test:stack:up` 和 `pnpm test:integration`。如果修改了 `docs/` 下的页面，运行 `node scripts/docs/check.mjs`（见[编写文档](../contributing-docs.md)）。

<a id="next"></a>
## 下一步

- [架构](../architecture.md)：分层、新代码放在哪里，以及如何添加 `/v2` 路由或迁移。
- [供应商与插件](../providers.md)：各端口的约定。
- [贡献指南](../../CONTRIBUTING.md)：如何提交改动。
