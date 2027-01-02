# 在 Mirabase 中使用本地模型处理智能体记忆

本地模型是由 Ollama、LM Studio 或其他兼容 OpenAI 的服务器（llama.cpp 的 `llama-server`、vLLM）在你自己的硬件上提供的语言模型。自托管引擎使用它的方式与使用托管服务商完全相同：用于回答、摘要和记忆，部署的其他部分不变，也没有任何文件会为了模型而离开你的机器。本页介绍如何连接本地模型、与它相关的重要设置，以及最常见的问题。[模型与安装内容](../models.md)列出了每个模型角色；[配置](../configuration.md#models)列出了全部设置。

<a id="connect-a-model-server"></a>

## 连接模型服务器

一条命令即可找到服务器、检查它并写入设置：

```bash
./scripts/setup-models.sh --provider ollama       # Ollama on 127.0.0.1:11434, or at OLLAMA_HOST
./scripts/setup-models.sh --provider lmstudio     # LM Studio's server on 127.0.0.1:1234
```

不带 `--provider` 时，脚本会列出它找到的内容（你的 shell 中的服务商密钥、一个 Ollama、一个 LM Studio 服务器）并询问。`--llm-model NAME` 用于选择模型。在没有 WSL 的 Windows 上，引擎自带的命令做同样的事：[没有 WSL 的 Windows](../configuration.md#windows-without-wsl)，同样使用 `--provider ollama` 或 `--provider lmstudio`。

在写入任何内容之前，脚本会向服务器发送一个约 6,000 tokens 的提示。如果服务器保留的内容少于这个数量，设置会按照[上下文大小](#context-size)中的说明停止，且不做任何更改。然后它会写入下面这些行，重启引擎，并运行常规检查（[一条命令](../configuration.md#one-command)）：

| | `--provider ollama` | `--provider lmstudio` |
|---|---|---|
| 运行之前 | 安装 [Ollama](https://ollama.com) 并拉取一个聊天模型：`ollama pull qwen3:8b` | 安装 [LM Studio](https://lmstudio.ai)，下载一个聊天模型并启动服务器：Developer、Start server，或者 `lms server start` |
| `LLM_BASE_URL` | `http://host.docker.internal:11434/v1` | `http://host.docker.internal:1234/v1` |
| `LLM_MODEL` | Ollama 列出的最大的聊天模型 | 服务器的唯一聊天模型；有多个时，使用你用 `--llm-model` 指定的那个 |
| `LLM_API_KEY` | `local`（服务器不检查密钥） | `local` |
| [`LLM_MAX_INFLIGHT`](#how-many-requests-at-once) | `1` | `4` |
| 推理 | 对会思考的模型为 `LLM_REASONING_EFFORT=none`（gpt-oss 为 `low`） | 当模型会推理且服务器对该值关闭推理时为 `LLM_REASONING_EFFORT=none`；否则不写入，脚本会说明这一点 |
| JSON 模式 | `LLM_JSON_RESPONSE_FORMAT=json_object` | 不写入：LM Studio 不接受 `json_object` |
| [等待](#waits) | `LLM_IDLE_TIMEOUT_SECONDS=600`、`MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS=120000` | 相同 |

为了让记忆可靠地成为格式正确的 JSON，请使用参数量为 7-8B 或更大的模型。

其他兼容 OpenAI 的服务器使用 `--provider custom --llm-base-url http://host.docker.internal:8000/v1 --llm-model NAME`；请把本页的设置手动添加到设置文件中（[设置放在哪里](../configuration.md#where-to-put-settings)）。

引擎运行在容器中，因此服务器的地址是 `http://host.docker.internal:<port>`，而不是 `127.0.0.1`。在 Docker Desktop 上，它可以到达监听 `127.0.0.1` 的服务器。在 Linux 上不行：让 Ollama 监听 Docker 的桥接地址（[这台机器上的模型服务器](../self-hosting.md#docker-compose-one-machine)），并在 LM Studio 的服务器设置中开启 Serve on Local Network。两者都会把服务器开放给这台机器以外的访问，因此请把它放在防火墙后面。

<a id="how-many-requests-at-once"></a>

## 同时处理多少个请求

`LLM_MAX_INFLIGHT` 告诉引擎模型服务器同时处理多少个请求。托管服务商可以处理你发送的任意数量。本地服务器处理固定数量，其余的会排队或被拒绝，因此引擎需要知道这个数字：

- **未设置**（默认值）：引擎不限制请求，一个文件的提取窗口依次发送。这适合托管服务商。
- **已设置**：引擎一次最多向该端点发送这么多请求，其余的由它自己排队。一个长文件的提取窗口会以这个数量同时发送，同时提炼的文件数也随之变化（如果设置了 `MIRABASE_DISTILL_CONCURRENCY`，仍由它决定）。当值大于等于 2 时，会为回答和搜索保留一个位置，这样大型导入不会让一个人排在它后面等待。

请把它设置为服务器配置的数值：

| 服务器 | 它自己的设置 | 默认值 |
|---|---|---|
| Ollama | `OLLAMA_NUM_PARALLEL`，一个已加载模型同时回答的请求数 | 1 |
| LM Studio | Max Concurrent Predictions，在加载模型时选择 | 4 |
| `llama-server` | `--parallel` | 见它的 `--help` |
| vLLM | 无：它会批处理收到的请求 | 测量；开始时让 `LLM_MAX_INFLIGHT` 保持未设置 |

高于服务器自身数字的值没有任何好处：多余的请求会在服务器的队列中等待，而在那里引擎无法把回答排到导入前面。每个并行请求还需要在服务器内存中有自己的上下文，因此在已经满载的机器上提高服务器的数字只会让每个请求都变慢。

这个设置按端点存在，与其他 `LLM_*` 设置一样：单独的提炼模型用 `LLM_DISTILL_MAX_INFLIGHT`，单独的回答模型用 `LLM_ANSWER_MAX_INFLIGHT`（[按角色划分的生成模型](../providers.md#generation-models-by-role)）。地址和模型相同的两个端点共享一个上限。

当 `LLM_MAX_INFLIGHT=1`（Ollama 预设）时，引擎一次提炼一个文件，其他文件在队列中等待。两个增强 worker（`MIRABASE_ENRICH_WORKERS`）由摘要、分类和提炼共享，因此模型较慢时，一个摘要也可能占用 worker 数分钟。不同 Space 的文件会轮流处理，因此向一个 Space 的大型导入不会阻碍其他 Space。在 CPU 上，7-8B 模型每秒写几个词，提炼一个长文件可能需要几十分钟；在大型导入之前，用 `./scripts/setup-models.sh --check --deep` 检查速度，如果太慢，使用更小的模型、GPU 或托管模型。

<a id="context-size"></a>

## 上下文大小

一次记忆提取约为 2,700 tokens 的指令和最多 6,000 个字符的文本，一次回答最多携带 4,000 tokens 的上下文。在大多数机器上，两个服务器默认都以 4,096 tokens 加载模型，并丢弃更长提示的开头，而指令正位于那里。请给模型 **16384 tokens 或更多**：

- Ollama：[Ollama](../configuration.md#ollama) 列出了四种方式（应用的设置、`OLLAMA_CONTEXT_LENGTH`、Modelfile）。
- LM Studio：My Models、该模型的设置、Context Length；或者 `lms load <model> --context-length 16384`。之后重新加载模型。

## 推理

一个在每次回复前都推理的模型，会把本地机器的大部分时间花在引擎不使用的文本上。预设会在服务器有开关的地方关闭它。如果它仍然开启：

- 引擎会丢弃回复开头的 `<think>…</think>` 块，因此服务器内联发送的推理不会进入回答、摘要或记忆。一个打开标签却从不关闭的回复会保持原样。
- 推理仍计入该调用的输出上限。如果摘要或记忆返回为空，请看[推理模型](../configuration.md#reasoning-models)。

<a id="waits"></a>

## 等待

本地服务器在把模型加载到内存中以及读取长提示时不发送任何内容。两个设置给它时间：

| 设置 | 默认值 | 预设写入的值 | 它是什么 |
|---|---|---|---|
| `LLM_IDLE_TIMEOUT_SECONDS` | 120 | 600 | 引擎等待回复的下一部分多久，之后放弃该调用。范围 10 到 1800。 |
| `MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS` | 20000 | 120000 | 一次回答总共可以花多长时间，之后 API 在没有回答的情况下返回。 |
| `MIRABASE_DISTILL_JOB_TIMEOUT_SECONDS` | 1800 | 不写入 | 一个文件的记忆提炼总共可以花多长时间，包括它的调用等待空闲模型位置（`LLM_MAX_INFLIGHT`）的时间。达到上限的运行会停止，释放它在下一个文件前的位置，并稍后以代码 `distill_deadline_exceeded` 重试；已经提炼好的长对话或长文件的部分会被保留。0 关闭该上限；大于 2147483（约 24.8 天）的值会被限制在该值。 |

你自己在设置文件中设置的回答期限会保留：预设不会覆盖它，之后再次运行脚本也不会删除它。

为了让暂停后的第一个请求不必重新加载模型，请把它保留在内存中：Ollama 使用 `OLLAMA_KEEP_ALIVE=-1`；在 LM Studio 中，自己加载模型（由第一个请求加载的模型会在其空闲时间后再次卸载）。

## 出问题时

| 你看到的现象 | 原因和修复方法 |
|---|---|
| `cannot reach the model server at host.docker.internal:11434 (ECONNREFUSED): is it running, and does it listen on an address the engine can reach?` | 服务器没有运行，或者它只监听 `127.0.0.1`，引擎的容器无法到达它（Linux）。请看[连接模型服务器](#connect-a-model-server)的最后一段。 |
| 设置以 `kept only 4096 of the prompt's ~6,000 tokens` 停止 | 模型的上下文太小：[上下文大小](#context-size)。 |
| 引擎日志显示一次 `llm.json_mode_refused` | 服务器拒绝了 `response_format`。引擎在没有它的情况下重新发送了请求，服务器接受了它，在引擎重启之前，它会为该端点省略该字段。无需处理；要停止第一次被拒绝的调用，请删除 `LLM_JSON_RESPONSE_FORMAT`。 |
| 引擎日志显示 `extraction malformed` | 模型把它的 JSON 包在散文中或截断了它。请使用参数量为 7-8B 或更大的模型。 |
| 20 秒后，一次回答以 `abstained` 返回，原因是 `deadline_exceeded` | 回答期限：[等待](#waits)。 |
| 导入很慢，而机器在调用之间空闲 | 服务器处理的请求比引擎发送的多：如果内存允许，提高服务器的并行设置，并把 `LLM_MAX_INFLIGHT` 设置为与之匹配。 |
| 一个提炼长时间停留在 `running`，而其他提炼在 `queued` 中等待 | 模型对于该文件的长度来说太慢。经过 `MIRABASE_DISTILL_JOB_TIMEOUT_SECONDS`（30 分钟）后，运行会停止，下一个文件开始；`GET /v2/queue` 显示队列（[队列操作](../queue-operations.md)）。请使用更小或更快的模型，或者如果模型只是稍慢，提高上限。 |
| 一个提炼任务以 `distill_deadline_exceeded` 失败 | 相同的原因：运行花的时间超过了 `MIRABASE_DISTILL_JOB_TIMEOUT_SECONDS`。它会在延迟后重试，直到尝试上限；之后，在模型更快时重新处理该文件。 |
| Ollama 在大型导入期间返回 503 | 它的队列已满，因为引擎发送的比它处理的多：把 `LLM_MAX_INFLIGHT` 设置为 Ollama 的 `OLLAMA_NUM_PARALLEL`。 |

`./scripts/setup-models.sh --check --deep` 会对配置的模型运行一次真实的摘要和一次真实的记忆提取，并打印失败的内容。

嵌入与语言模型是分开的：捆绑的嵌入模型运行在它自己的容器中，`./scripts/setup-models.sh --embedding ollama` 改为使用 Ollama 中的一个（[嵌入](../models.md#embeddings)）。
