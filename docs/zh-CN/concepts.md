---
site: concepts
description: "了解 Space、文件版本、知识和记忆之间的关系，以及如何核对 Agent 上下文中的来源。"
---

# 核心概念

Mirabase 的来源层只有一种数据：**Entry 加不可变版本**。文件是 Entry 的定位方式，知识是它的处理结果，记忆的一部分来源于它。

<!-- code: 一个 Entry 的结构 -->

```text
Entry
├─ id, space_id, title, metadata
├─ latest_version_id      newest committed version
├─ current_version_id     version serving search
├─ file                   { path, size, media_type, etag } or null
├─ knowledge              { state, indexed_version_id }
├─ memory                 { scope, kind, pinned, exclude } or null
├─ memory_exclude         kept out of memory distillation
└─ access                 { role, capabilities }
```

<a id="space"></a>
## Space

Space 是权限和路径的边界。每个账号有一个默认 Space，也可以用 `POST /v2/spaces` 创建更多 Space。成员、角色和文件树都按 Space 划分。

凡是填 Space id 的地方都可以写 `default`：调用方看得到自己的默认 Space 时，它指那个 Space；否则调用方只能看到一个 Space 时（例如只限定一个 Space 的 Key，或只加入了一个 Space 的 Agent），`default` 就是那个 Space；其余情况返回 404 `not_found`，这时要传 Space id。错误里的 `candidates` 会列出调用方可以写入的 Space，最多 12 个。

一个账号可以有多个 Space（上限为 `tenant_spaces`，见 [限流与限额](https://mirabase.io/zh/developers/conventions#rate-limits)），因此可以为每个最终用户或每个项目分别创建一个。使用 `DELETE /v2/spaces/{space_id}` 删除 Space 会移除其中的全部数据且不可撤销。删除默认 Space 会返回 409 `default_space_protected`。

<!-- switch:hosted -->
**托管版（Mirabase Cloud）**

在 Mirabase Cloud 上，首次登录会创建你的账号和它的默认 Space。`GET /v2/limits` 返回套餐的各项上限，包括 `tenant_spaces`。

<!-- switch:self-hosted -->
**自部署**

在自部署的引擎上，一个账号就是一个**租户**。入门环境会创建名为 `local` 的租户、一个默认 Space 和一个根 Key。`tenant_spaces` 默认为 10,000，可用 `MIRABASE_DEVELOPER_TENANT_SPACES` 修改；除非自行设置，否则不限制存储和每月写入次数。见 [Limits](../configuration.md#limits)。

<!-- /switch -->

<a id="space-per-user"></a>
### 一个最终用户一个 Space

当最终用户之间需要严格隔离时，为每个用户分配一个 Space：文件、知识和记忆均按 Space 隔离，元数据做不到这一点。将你自己的用户 id 设为 Space 的 `external_id`，然后在任何接受 Space id 的位置传入 `ext:<external_id>`（例如 `ext:user-42`），包括路径、`?space_id=`、请求体中的 `space_ids` 以及签发 Key 时的 `allowed_space_ids`。你无需维护映射表。

对 `PUT /v2/spaces/{space_id}` 传入 `ext:<external_id>` 可返回已有 Space（200）或创建新 Space（201）。两个并发请求只会创建一个 Space，且重复调用是安全的，因此在为新用户首次写入前调用一次即可。SDK 里对应 `spaces.ensure`，`spaceFor`（Python 是 `space_for`）还会返回一个固定在这个 Space 上的客户端。

<!-- code: 按自己的 id 获取或创建 Space -->

```bash title="curl"
# Returns the Space whose external_id is user-42 (200), or creates it (201).
curl -X PUT "https://api.mirabase.io/v2/spaces/ext:user-42" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "User 42"}'

# ext:user-42 works wherever a Space id does. Prefer: wait=10 holds the response until the file is indexed.
curl -X PUT "https://api.mirabase.io/v2/spaces/ext:user-42/files?path=/notes/plan.md" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" \
  -H "Content-Type: text/markdown" \
  -H "Prefer: wait=10" \
  --data-binary "We ship on Friday."
```

```ts
// A client pinned to the user's Space. The Space is created on the first call.
const user = await mb.spaceFor("user-42", { name: "User 42" });

await user.files.write("/notes/plan.md", "We ship on Friday.\n", { waitSeconds: 10 }); // until it is indexed
const hits = await user.search("when do we ship?"); // reads this Space only
```

```python
# A client pinned to the user's Space. The Space is created on the first call.
user = mb.space_for("user-42", name="User 42")

user.files.write("/notes/plan.md", "We ship on Friday.\n", wait_seconds=10)  # until it is indexed
hits = user.search("when do we ship?")  # reads this Space only
```

- `search`、`context` 和 `answer` 不传 `space_ids` 时读取这个 Key 能读取的全部 Space，不只是默认 Space。请求仅涉及单个用户时，指定该用户的 Space。SDK 中固定在一个 Space 上的客户端只读那个 Space。一次请求读取多个 Space 时，每条结果都带有所在 Space 的名称 `space_name`，上下文包的 `text` 版式也会把它写进标签，例如 `in "Design"`。`compact` 版式只给记忆写名称，免得名称占掉正文的预算；通过 MCP 使用时，`mira.context` 会在正文后面列出每条引用所在的 Space。
- 带 `external_id` 查询参数的 `GET /v2/spaces` 按 `external_id` 查找 Space，最多返回一个且不会创建（SDK 中对应 `spaces.findByExternalId` 和 `spaces.find_by_external_id`）。
- `external_id` 会出现在路径中，因此不能包含 `/`、`\`、`%` 或控制字符，也不能是 `.` 或 `..`。创建或修改 Space 时使用这样的值返回 422 `validation_error`。
- 删除 Space 之后，它的 `external_id` 可以再次使用。

<a id="create-space"></a>
### 创建 Space

具备 `knowledge:manage` 能力时，发送 `POST /v2/spaces` 可创建 Space。超出账号的 `tenant_spaces` 限额（可通过 `GET /v2/limits` 查看）会返回 409 `tenant_limit_reached`。用 `PATCH /v2/spaces/{space_id}` 修改 Space 的 `name` 和 `description`。

<!-- table: POST /v2/spaces 请求体字段 -->
| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `name` | `string` | 是 | Space 名称，1 到 512 个字符 |
| `description` | `string` | 否 | Space 用途说明，1 到 4096 个字符 |
| `external_id` | `string` | 否 | 你为该 Space 指定的唯一 id，1 到 256 个字符。重复值返回 409 `space_external_id_taken`。 |

<!-- code: POST /v2/spaces 的响应（201） -->

```json
{
  "id": "col_91f8c425c93c2f99",
  "name": "User 42",
  "description": "Files and memory for user 42",
  "external_id": "user-42",
  "is_default": false,
  "access_role": "owner",
  "created_at": "2026-11-06T08:30:00.000Z",
  "updated_at": "2026-11-06T08:30:00.000Z"
}
```

<a id="entry-version"></a>
## Entry 与版本

Entry 是一份来源的稳定身份：文件、网址或一段文本。每次内容变更都会创建一个新版本。版本不可变，服务会保留完整的版本链。

- `latest_version_id` 是最新提交的版本，读取操作默认使用该版本，因此新写入的内容立即可读。
- `current_version_id` 是 `search` 和 `context` 读取的版本。最新版本完成索引后它等于 `latest_version_id`；更新的版本还在处理时，它仍是之前的版本。第一版处理完之前不存在。
- 修改标题也会产生新版本，因为标题会编入索引。版本上唯一可修改的字段是 `message`。

你可以通过路径、id 或检索访问同一个 Entry。这些访问方式共享相同的身份、权限和版本链。

以下 `GET /v2/entries/{entry_id}` 响应展示了一个位于 `/notes/launch.md` 且已完成索引的 Markdown 文件。

<!-- code: GET /v2/entries/{entry_id} 的响应（200） -->

```json
{
  "id": "ent_9f2c41d07b3a5e68",
  "space_id": "col_91f8c425c93c2f99",
  "title": "launch.md",
  "latest_version_id": "ver_5e7d2e469ac6c42a",
  "current_version_id": "ver_5e7d2e469ac6c42a",
  "metadata": {},
  "source_type": "file",
  "created_at": "2026-11-06T08:30:00.000Z",
  "updated_at": "2026-11-06T08:30:00.000Z",
  "file": {
    "path": "/notes/launch.md",
    "size": 1284,
    "media_type": "text/markdown",
    "etag": "\"ver_5e7d2e469ac6c42a\"",
    "modified_at": "2026-11-06T08:30:00.000Z"
  },
  "knowledge": {
    "state": "indexed",
    "indexed_version_id": "ver_5e7d2e469ac6c42a",
    "parsed": {
      "passages": 4,
      "characters": 1284
    }
  },
  "memory": null,
  "memory_exclude": false,
  "access": {
    "role": "owner",
    "capabilities": [
      "knowledge:read",
      "knowledge:write"
    ]
  }
}
```

<a id="files"></a>
## 文件

有路径的 Entry 即文件。路径即身份：两个路径存放相同的字节即为两个文件，永久删除其中一个，另一个仍会保留（[分支](#branch)中的除外）。重命名和移动不会改变 Entry id。文件名和正文一起被检索，重命名后按新名字检索。自带标题的 PDF 和电子书按自带的标题检索，不按文件名。Entry 也可以没有路径，例如通过 `ingest` 导入的网址和文本，此时其 `file` 为 `null`。

同一份文件在旧文件旁边又存了一次时，搜索、上下文和回答只使用较新的那份。这适用于同一文件夹中的副本（`plan (1).md`）和修改后的版本（`plan-v2.md`），也适用于标题相同、没有路径的文本。引擎会同时比较名称和正文：只要数字、日期、名称或编号不同，或者无法确定，两份就都能被搜到。要替换某个内容，请把新的正文存到原来的路径，搜索就只会找到新的内容。因此，用同一模板写的两份报告无论多么相似，都是两份文件。较旧的文件不会被删除，仍然可以按路径和 id 读取。

**有路径用 `files`，按 id 用 `entries`**，两者的读取参数相同。详见 [文件与版本](https://mirabase.io/zh/developers/files)。

<a id="knowledge"></a>
## 知识

知识不是单独的资源，而是 Entry 的处理状态。写入提交后，服务会对 Entry 进行解析、切块并建立索引，`knowledge.state` 会报告处理进度：

<!-- table: 知识状态 -->
| 状态 | 含义 | 能做什么 |
| --- | --- | --- |
| `readable` | 已提交 | 按路径或 id 读取原件 |
| `searchable` | 请求体中 64 KiB 以内的文本已进入新鲜缓冲 | 词法检索 |
| `indexed` | 处理完成 | 全文检索、向量检索和重排检索 |
| `failed` | 处理失败，字节仍可读 | 读取原件，或调用 `reprocess`。若因服务故障而失败（`embedding_unavailable`、`indexing_interrupted`、`processing_interrupted`），原本 `searchable` 的文本仍可按字词搜到，并会自动重新处理 |

已确认的写入不会因为处理失败而被旧文本取代。索引完成前，检索仍可能返回上一个版本。若在新鲜缓冲中按字词命中，检索结果或上下文包里就可能已有新正文，标记为 `freshness: pending_index`。新版本的某个处理步骤一旦失败，检索就不再返回被它替换的文本，重试期间也是如此；新版本变为 `indexed` 后，检索返回新版本。

写入在处理完成之前就已提交。需要等待处理完成时，在写入请求中传入 `Prefer: wait=N`（见 `PUT /v2/spaces/{space_id}/files`）。`N` 最多 10 秒；对话 `ingest` 带 `for=memories` 时最多 30 秒；超出返回 `422 validation_error`（见 [Waiting for processing](../api.md#waiting-for-processing)）。

<a id="memory"></a>
## 记忆

记忆是一条有范围、状态和来源的陈述：账号记忆、以 Entry 写入的记忆，或从 Entry 提炼出的事实。提炼出的事实不是 Entry，它的 id 也不是 Entry id；范围、状态和有效期见 [记忆模型](https://mirabase.io/zh/developers/memory#model)。

写入记忆时不会与已有的记忆比对。两条互相矛盾的记忆（例如先要简短的英文回复、后要详细的中文回复）都会生效，也都可能进入上下文。要替换一条记忆，请用 `POST /v2/memories/{memory_id}/correct` 更正它：旧的陈述不再生效，由新的陈述取代。

### 记忆如何进入 Agent 的上下文？

记忆是上下文的来源之一。对于每个任务，Context Compiler 会在 token 预算内选取记忆和原文段落。调用 `POST /v2/retrieval/context` 或完整 MCP 的 `mira.context` 获取上下文包。紧凑文本里的引用编号要在同一次响应的 JSON 或 MCP 的 `structuredContent` 中查找。若完整 MCP 客户端只显示文本，可请求 `render: "json"`。

<!-- table: 上下文包中的来源 -->

| 编号 | 在哪里查找 | 保留哪些依据 |
| --- | --- | --- |
| `[m1]` | 常用记忆视图 `memory_view.sections` 中的第一项 | 该项的 `source_ref`，例如记忆 ID 或 Entry 及其版本 |
| `[t1]` | 为本次任务选取的 `memory_for_task.sections` 中的第一项 | 该项的 `source_ref`，复用常用记忆视图时也要保留 |
| `[c1]` | `items` 中 `citation_id` 为 `c1` 的条目 | 对应的 `entry_id`、`version_id` 和 Space。段落还可以在 `memory` 中附带提炼出的事实 |

使用精简版 MCP 时，即使 `memories` 为空，`mira_search` 也可能通过提炼出的事实找到段落。在 `structuredContent` 里，`[c1]` 对应 `citation` 为 `c1` 的条目。把该项带版本的 `uri` 作为 `ref` 传给 `mira_read`。

### 如何确认记忆里的决定仍然有效？

假设发布日期从周五改到周一。文件可能已经写明周一，周五的记忆却仍标为 `confirmed`。索引和记忆提炼会分别完成。

1. **核对当时的原句。** 同一段可能同时提到发布日期和测试进展。先看 `item.memory.text` 是否涉及日期。若涉及，将 `item.memory.id` 做 URL 编码后调用 `GET /v2/memories/{memory_id}/provenance`。用各个来源的 ID 读取 `GET /v2/entries/{entry_id}/content?view=text&version={version_id}`。只引用能在相关段落中逐字核实的 `quote`。
2. **核对当前决定。** 在同一 Space 调用 `GET /v2/spaces/{space_id}/files?path={path}&view=text`，省略版本参数。若 `entry_id` 改变，该路径已指向其他文件。若仍为同一 Entry，在最新正文中核实发布日期，引用原句和 `version_id`。无法核实时，应明确说明。

### 提炼设置

为 Space 设置长期提炼指引和自定义记忆类型。默认为空，提炼行为不变。仅 Space 所有者可设置，使用 `PATCH /v2/spaces/{space_id}` 的 `extraction` 字段：

```bash
curl -X PATCH "$MIRABASE_API_URL/v2/spaces/$SPACE_ID" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{
    "extraction": {
      "instructions": "记录用药和剂量，忽略寒暄。",
      "types": [{
        "name": "medication",
        "description": "用户正在服用的药物。",
        "attributes": [
          {"name": "dose_mg", "type": "number"},
          {"name": "frequency", "type": "string", "enum": ["daily", "weekly"], "required": true}
        ]
      }]
    }
  }'
```

| 字段 | 限制 |
|---|---|
| `instructions` | 1 至 2,000 个字符，且不超过约 800 token。不可见字符和控制字符会被移除。 |
| `types` | 最多 20 个，合计约 1,600 token。`name` 须匹配 `^[a-z][a-z0-9_]{0,39}$`；`description` 为 1 至 300 个字符。 |
| `types[].attributes` | 每个类型最多 10 个。`type` 取 `string`、`number`、`integer`、`boolean` 或 `date`；`string` 可列出最多 20 个 `enum` 值；`required` 可选。不支持嵌套结构。 |

- 省略某个键：保留已存的值。传 `null`：清除该项。`types` 整体替换。`"extraction": null`：全部清除。
- 适用范围：所有成员写入该 Space 的内容。所有者在 `GET /v2/spaces/{space_id}` 读取全部设置；其他成员只读取 `types`，不显示 `instructions`。
- 返回位置：带类型的记忆在 `GET /v2/memories`、`GET /v2/memories/{id}`、检索命中和上下文条目的 `memory`、`output: "memories"` 的 `memories`，以及返回这些内容的 MCP 工具中带 `custom_type` 与 `attributes`。知识条目和上下文的紧凑文本不带，按 id 读取记忆。
- 校验规则：未定义的类型、未声明的属性、类型不符的值会被丢弃；必填属性缺少有效值时，记忆保留但不带类型。属性值中的凭据与记忆正文同样遮蔽。
- 类型范围：仅限记忆类型。知识层的实体不按自定义类型分类。
- 生效时机：只对之后提炼的内容生效。来源写入内容不同的新版本，或重新处理（`POST /v2/entries/{id}/reprocess`）后，已有记忆随之更新。重复写入相同内容不会重新提炼。

防护边界：

- 存储前：规范化文本，移除控制字符和不可见字符，限制长度和 token 预算。
- 请求中：设置作为带引号的数据附在内容之后，不进入系统提示词。
- 返回后（代码校验）：解析输出格式，要求每条记忆引用来源，按 Space 的定义校验自定义字段。
- 未做：不过滤 `instructions` 的措辞。所有者决定 Space 记什么；上述校验约束结果，不约束意图。

<a id="branch"></a>
## 分支

分支是叠在 Space 主线上的写时复制层，用作 Agent 的工作区。分支中的内容不会创建版本，也不会被处理。只有在合并到主线时，每个路径才会成为一个新版本。

在主线上永久删除一个文件，也会把它从该 Space 的分支和检查点中删除，在分支中改过、移动过或两者都有的也一样。分支中内容与它某个版本完全相同的其他文件会一并删除；同一分支中新建的文件，如果内容与它在该分支中的内容完全相同，也会一并删除。有三种内容会保留到分支被删除为止：分支修改的其他副本，例如放在另一个分支、覆盖了别的文件，或在最后一次修改之前复制的；引擎升级到 0.12 之前就在分支中移动过、同时也改过的文件；打包文件和压缩包里的内容。如果分支把主线上的另一个文件移到了被删文件的路径，那个文件会保留。如果分支还改过它，这份修改会被删除，因为无法判断改的是哪个文件。它在主线上的版本会保留：合并不会删除它；如果分支在它的路径上放了别的文件，合并会报告冲突。主线上的其他文件不受影响，内容相同也会保留。把文件移到废纸篓不影响分支。

详见 [分支与挂载](https://mirabase.io/zh/developers/branches)。

<a id="access"></a>
## 访问控制

每个请求均以一个主体（人或 Agent）的身份执行，由 API Key 标识。请求允许执行的操作取决于主体与 Key 共同持有的能力、主体在 Space 中的角色，以及 Space 所有者为该成员设置的读写根路径。详见 [权限](https://mirabase.io/zh/developers/permissions)。

<a id="next"></a>
## 下一步

- [文件与版本](https://mirabase.io/zh/developers/files)：从写入一个文件开始。
- [检索与上下文](https://mirabase.io/zh/developers/retrieval)：搜索、构建上下文和带引用的回答。
- [记忆](https://mirabase.io/zh/developers/memory)：从对话里提炼事实，并审核、更正和遗忘。
