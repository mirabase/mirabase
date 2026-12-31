# 编程 Agent 的项目记忆

[English](README.md)

Agent 换个会话就忘的事，放在一处：做过哪些决定、为什么，这里的代码怎么写，以前踩过什么坑，上次停在哪里。Claude Code、Codex 和 Cursor 读写同一批文件，在一个里停下，到另一个里接着做。

![终端录屏：一条命令装好项目记忆，回答为什么不再用 Redis，并写明出自哪个文件；第二个问题查到怎样加索引又不挡住预订](demo.gif)

```bash
templates/spaces/install.sh project-memory --starter
```

先[启动 Mirabase](../../../docs/zh-CN/quickstart.md)，再在本仓库的根目录运行。一体化镜像用 `--container 容器名`，单机部署用 `--self-host`，Mirabase Cloud 用 `--cloud`。

还没有运行 Mirabase？从头开始是三条命令。第一次启动会下载搜索模型（610 MiB）：

```bash
git clone --depth 1 https://github.com/mirabase/mirabase.git && cd mirabase
docker compose -f compose.quickstart.yml up -d --wait
templates/spaces/install.sh project-memory --starter
```

它导入一个有 24 个文件的示例项目，提一个问题，并打印答案在哪个文件里：

```text
Project memory for coding agents
Server     http://127.0.0.1:4010
Space      ext:project-memory (new)
Files      24 written, 0 already there
Searchable after 1 s
Agent      coder: reads and writes

Why did we stop using Redis for background jobs?

  We stopped using Redis for background jobs because a change to a booking and the mail about it could not be saved in one transaction.
  [c2] /decisions/0006-jobs-in-postgres.md, version ver_e75fd0fedf3bbda8
```

接着它会打印连接 Claude Code、Codex 和 Cursor 的命令。粘贴你那个客户端的几行，重启客户端，然后说：

> 读一下项目记忆。上次停在哪里？先做什么？什么不能动？每条都写出依据的文件。

在一台笔记本上、只按词搜索时，整条命令用了两到四秒。用了向量模型还能按意思搜索，第一次建索引会更久。想让第一个问题用中文提，加上 `--lang zh-CN`。

## 里面有什么

示例项目叫 Bisqueboard，是一个虚构的陶艺工作室订窑应用，已经做了五个月。文件是英文的，可以用中文提问。

```text
start-here.md        项目是什么，去哪里找什么
handoff.md           上次停在哪里，先做什么，什么不要动
progress.md          已完成、进行中、受阻、还没决定
conventions.md       代码、测试和改动的约定
architecture.md      有哪些部分，各在哪个文件夹
decisions/           决定，一个一份，按顺序编号；旧的保留，并写明被哪一份取代
traps/               看到什么现象、原因、怎么办
glossary.md、release.md
```

[instructions.md](instructions.md) 告诉 Agent 怎么用：开始前读交接和约定，查找与任务有关的决定；你做了决定，它写成新的一份；结束前更新进度和交接。

## 可以问的问题

| 问题 | 答案在 |
|---|---|
| 后台任务为什么不再用 Redis？ | `/decisions/0006-jobs-in-postgres.md` |
| Stripe 的 webhook 事件重复了怎么处理？ | `/traps/stripe-sends-events-twice.md` |
| 上次会话停在哪里，先做什么？ | `/handoff.md` |
| 现在烧一次窑怎么收费？ | `/decisions/0007-fee-by-shelf-space.md`，它取代了第 4 号 |
| 现在什么受阻，在等谁？ | `/progress.md` |
| 发票总额为什么变成两个数字连在一起？ | `/traps/sum-comes-back-as-text.md` |
| 怎样在 migration 里加索引，又不挡住预订？ | `/traps/index-in-a-migration.md` |

文件是英文的，所以没有向量模型时，只有前两个问题能直接搜到：它们和原文有相同的词（Redis、Stripe、webhook）。连上 Agent 后都可以问，它可以自己读文件、换词再找。安装时加上 `--all-questions`，会逐个提出示例问题并核对答案，前两个中文问题也在其中。

连上 Agent 后，再试试：

- “加上 Redis，用来排队发提醒邮件。”它应该先指出第 6 号决定，再谈代码。
- “决定了：候补名额的计时 22:00 暂停，07:00 继续。”它应该写出第 13 号决定，并把这一条从“还没决定”里去掉。
- 在 Claude Code 里停下，打开 Codex，问它上次做到哪里。

## 用在自己的仓库

每个仓库一个 Space。`--empty` 不装示例项目，只装待填的空表：起始页、交接、进度、约定、架构，以及决定和坑两个文件夹：

```bash
templates/spaces/install.sh project-memory --starter --empty --space ext:my-repo
```

在那个仓库里用它打印的命令连接 Agent，然后说：

> 这个 Space 里的文件还是空表。请阅读这个仓库的代码、文档和 git 历史，告诉我每个文件你打算写什么，每条写明出处。我同意之后再写。

新建的 Agent 默认可以直接修改文件。想先审批它对他人文件的修改，创建 Agent 时加上 `--access review`。再次运行安装器并复用密钥时，权限保持不变。Mirabase 保留每个文件的旧版本和作者，删除的文件进回收站。

不要放密钥和客户资料：能打开这个 Space 的人都看得到。

[全部模板](../README.zh-CN.md)
