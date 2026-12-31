# Space 模板

[English](README.md)

模板是一个文件夹：装好后成为 Mirabase 里的一个 [Space](../../docs/zh-CN/concepts.md)，并配好一个知道怎么用它的 Agent，以及一个马上能答出来的问题。一条命令装好。

<!-- templates: written by node templates/spaces/check.mjs --write -->

| 模板 | 用途 | 作者 |
|---|---|---|
| [Agent 小组，由人审批](agent-team/) | 一个 Agent 查资料，另一个接着写，改动先等你批准，页面才会变。 | [Mirabase](https://github.com/mirabase) |
| [编程 Agent 的项目记忆](project-memory/) | 把一个仓库的决定、约定、踩过的坑和进度放在一处，Claude Code、Codex 和 Cursor 共用。 | [Mirabase](https://github.com/mirabase) |
| [第二大脑](second-brain/) | 放进你的 Obsidian 库或笔记文件夹，任何 Agent 都能提问，每个回答都写明出自哪几条笔记。 | [Mirabase](https://github.com/mirabase) |

<!-- /templates -->

## 安装

需要一个正在运行的 Mirabase（[快速开始](../../docs/zh-CN/quickstart.md)里有启动方法）、本仓库的一份代码，以及 `bash`、`curl`、`jq`、`tar`。在仓库根目录写上模板名，并说明 Mirabase 在哪里：

```bash
templates/spaces/install.sh <模板> --starter           # 快速开始版（compose.quickstart.yml）
templates/spaces/install.sh <模板> --self-host         # 单机部署（scripts/self-host.sh up）
templates/spaces/install.sh <模板> --container 容器名   # 一体化镜像
templates/spaces/install.sh <模板> --cloud             # Mirabase Cloud，密钥放在 MIRABASE_API_KEY
```

都不写时，使用环境变量 `MIRABASE_API_URL` 和 `MIRABASE_API_KEY`。

它做五件事：

1. 新建 Space `ext:<模板>` 并导入文件。Space 里已有别的内容时会拒绝，除非加上 `--add-to-existing`；示例文件从不改动已有的文件；
2. 等到文件可以搜索；
3. 为模板里的每个 Agent 建一把自己的密钥，只能用于这个 Space。密钥写入 `~/.config/mirabase/agent-<space>-<agent>.env`，只有你能读。安装时用的密钥不会交给任何 Agent；
4. 提出模板的第一个问题，打印回答它的那段原文，以及所在文件和版本。这一步不需要聊天模型；
5. 打印连接 Claude Code、Codex 或 Cursor 的命令。它自己不改这些工具的设置。

`--dry-run` 只说明会做什么，不发送任何请求。重复运行是安全的：不改 Space 里的文件（用 `--folder` 时，会再同步一次你的文件夹和 Space），保留密钥，再问一次。全部选项见 `--help`，常用的有：

| 选项 | 作用 |
|---|---|
| `--space ext:名字` | 换一个 Space |
| `--empty --space ext:名字` | 不装示例文件，只装空的结构，用于你自己的项目。目前 project-memory 有 |
| `--folder 目录` | 用你自己的笔记代替示例文件，需要比 0.11.8 新的 [Mirabase CLI](../../docs/sdks.md)。双向同步：Space 里的新文件也会写进这个文件夹 |
| `--access review` | 新建的 Agent 修改他人的文件需要审批。它可以直接新建文件、修改自己的文件 |
| `--lang zh-CN` | 模板里有中文问题时，第一个问题用中文提 |

复用密钥时，安装器会检查它能否打开这个 Space。模板和 `--access` 都不会修改已有 Agent 的权限。可在控制台的 Spaces 页面选择 **Manage access** 查看。

在 Mirabase Cloud 上，不能新建 Agent 的密钥也能装好文件：加上 `--no-agents`，安装器会打印在客户端里登录的命令。

要删除一个模板，在控制台的 Agents 页面撤销它的 Agent 的密钥，再删除 Space（里面的内容全部删除，无法恢复），最后删除 `~/.config/mirabase` 里文件名带有这个 Space 名字或 id 的文件。

## 做一个自己的模板

复制 `_blank`，它很小，但完整可用：

```bash
cp -R templates/spaces/_blank templates/spaces/my-template
```

先把 `template.json` 里的 `name` 改成 `my-template`，再写一份 `README.md`，里面要有安装命令 `templates/spaces/install.sh my-template --starter`；检查脚本会核对这两处。

`template.json` 的每个字段、内容要求和检查规则见[英文版](README.md#make-your-own)。写完后运行：

```bash
node templates/spaces/check.mjs my-template                          # 需要 Node 22 或更新版本，无需安装依赖
templates/spaces/install.sh my-template --starter --all-questions    # 逐个提出示例问题
```

模板也可以放在自己的仓库里，把文件夹路径交给安装器即可。安装别人的模板前，请先读一遍里面的文件：你的 Agent 也会读到它们。
