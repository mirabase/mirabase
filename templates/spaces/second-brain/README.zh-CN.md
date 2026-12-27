# 第二大脑

放进你的 Obsidian 库或一个笔记文件夹，Claude Code、Codex 和 Cursor 都能向它提问，每个回答都写明出自哪几条笔记。

[English](README.md)

![终端录屏：一条命令装好示例笔记，从两条笔记里得出北墙不能拧螺丝；同一条命令加上 --folder，换成另一个笔记文件夹并从中回答](demo.gif)

你会得到：22 条互相链接的示例笔记（人物、书、项目、会议、想法），一个有自己密钥的 Agent，以及六个问题，每个问题的答案都分散在两条或更多笔记里。试过之后，再换上你自己的笔记。

```bash
templates/spaces/install.sh second-brain --starter
```

需要先启动[快速开始版](../../../docs/zh-CN/quickstart.md)，并有本仓库的一份代码。也可以装到[别处](../README.zh-CN.md#安装)：`--self-host`、`--container 容器名`、`--cloud`。

还没有运行 Mirabase？从头开始是三条命令。第一次启动会下载搜索模型（610 MiB）：

```bash
git clone --depth 1 https://github.com/mirabase/mirabase.git && cd mirabase
docker compose -f compose.quickstart.yml up -d --wait
templates/spaces/install.sh second-brain --starter
```

装好后你会看到：

```text
May the shelves be screwed to the north wall?

  Nothing may be screwed or glued to the north wall: the cable of the harbour's tide gauge runs behind it. The other walls are free.
  [c4] /Meetings/2026-05-06 Lease draft with Joris.md, version ver_5df721bf40ce2ec4
  with [c3] /Meetings/2026-05-21 Shelf plan with Marit.md, version ver_c14699d525d7b2fe

  number 4 of 13 passages, 3913 tokens, found by Mirabase without a chat model
```

`with` 后面是完整答案还需要的另一条笔记。在一台笔记本上、只按词搜索时，整条命令用了两到四秒；用快速开始版自带的搜索模型时，第一次建索引会更久。

接着，安装器会打印连接 Agent 的命令。粘贴运行，重启 Agent，然后对它说：

> Marit 周一就要锯书架的木料了。对照租约检查一下她的方案，并写明你用了哪几条笔记。

笔记的主人正把渡口的旧售票亭改成一家书店。木匠的方案是把书架装在北墙上，每个书架拧四颗螺丝；而两周前谈租约时，对方说过北墙不能拧任何东西。没有哪条笔记指出这两件事对不上，木料周一就要锯了。另一条笔记记着一本借来的书，里面有解决办法。

## 可以问的问题

每个问题都要看不止一条笔记。

| 中文 | 英文原句 | 答案在哪几条笔记里 |
|---|---|---|
| 书架能用螺丝固定在北墙上吗？ | May the shelves be screwed to the north wall? | 5 月 6 日谈租约；5 月 21 日的书架方案；《The Small Shelf》的读书笔记 |
| 《The Small Shelf》是谁借给我的？什么时候要还？ | Who lent me The Small Shelf, and when does she want it back? | 读书笔记里有借书人；人物笔记里有日期 |
| 售票亭开业时，夏季时刻表开始了吗？ | Has the summer timetable started when the kiosk opens? | 项目笔记里有新的开业日；第一次去港务处的会议记录里有时刻表 |
| 按租约，一月和二月可以关门吗？ | Does the lease let me close the kiosk in January and February? | 想法“Winter hours”里最中意的就是这个方案；谈租约的记录却不允许 |
| 《Night Ferry》第 3 期印多少本？ | How many copies of Night Ferry issue 3 do we print? | 项目页写着 300 本；后来的会议改成了 180 本 |
| 售票亭里为什么没有咖啡机？ | Why is there no coffee machine in the kiosk? | 想法里有原因；测量记录里有数据 |

示例笔记是英文的，所以安装器用英文提问；加上 `--all-questions`，它会问完这六个问题，并检查每个答案的出处。对 Agent 可以直接说中文：模板的说明要求它搜不到时改用笔记的语言再搜一次，并用你提问的语言回答。

也可以让 Agent 动笔：“写一条笔记，列出 6 月 8 日前我要定下来的事，并链接到相关笔记。”它会新建一条笔记。如果它想改你的笔记，要等你在自托管控制台的 [Reviews](../../../docs/access-and-reviews.md#reviews) 页面同意后才会生效。Mirabase Cloud 的控制台还没有这个页面，同一节写了怎样用 API 密钥同意一处修改。

## 换上你自己的笔记

先安装 [Mirabase CLI](../../../docs/sdks.md#cli)，再写上你的文件夹。Obsidian 库或任何装着 Markdown 文件的文件夹都可以。

```bash
npm install -g @mirabase/cli@latest
templates/spaces/install.sh second-brain --starter --folder ~/path/to/Vault --ask "一个你的笔记能回答的问题"
```

你的笔记会放进单独的 Space `ext:second-brain-notes`，文件夹结构不变，不会和示例笔记混在一起。这条命令用 `mirabase sync` 把文件传到一个分支，再合并。

CLI 必须比 0.11.8 新。0.11.8 的 `mirabase sync` 可能删掉你文件夹里的笔记，所以安装器会拒绝它，什么也不改。如果 0.11.8 仍是最新的发布版，请先装好 [Go](https://go.dev/dl/)，用这份仓库自己构建 CLI，再在同一个终端里运行安装器：

```bash
(cd clients/mirabase-cli && go build -o bin/mirabase ./cmd/mirabase)
export PATH="$PWD/clients/mirabase-cli/bin:$PATH"
```

- **改过笔记以后**，再运行一次同样的命令，它只上传新增和改动的内容。你删掉的笔记，在 Space 里也会删掉，除非这期间有人在那里改过它。如果文件夹里一条笔记都没有了，安装器不会同步：文件夹所在的磁盘可能没有连上。
- **Agent 写的内容会回到你的文件夹。** 它新建的笔记，以及你同意的修改，下次运行后就在你的文件夹里。同时还会出现一个隐藏文件夹 `.mirabase/`，里面是这个 Space 的记忆文件。
- **同一条笔记两边都改过时**，两份都会保留，安装器会告诉你是哪一条。Space 里的那份沿用原名，你的那份放在旁边，名为 `原名 (conflict …).md`。
- **超过七天没有运行时**，只在 Space 里改过的笔记也会变成这样的两份，只在 Space 里删掉的笔记会重新出现在那里。服务器在七天后移除已合并的分支，没有它，CLI 分不清哪一边更新。输出里会写明是哪几条。
- **有笔记传不上去时**（文件名、大小或权限的原因），这次运行会报错并指出是哪一条。改好之前什么都不会合并，笔记仍在你的文件夹里。
- **有笔记只在 iCloud 里时**（较旧的 macOS 会把它移出磁盘，只留下占位文件 `.Note.md.icloud`），这次运行会报错并指出是哪一条，什么都不会合并。请先在访达里下载它，再运行一次同样的命令。
- **中途停下时**，再运行一次同样的命令。它会接着用原来的分支；那个分支已经不在时，会新建一个。如果这期间 Space 里也改了同一条笔记，安装器会告诉你是哪一条，并以你的那份为准；另一份作为旧版本留在 Space 里，如果笔记在那里被删掉了，就在回收站里。如果是你删掉了这条笔记，它会留在 Space 里，下次运行时回到你的文件夹。
- **自己运行过 `mirabase sync`、但还没有合并那个分支时**，安装器会先合并它。如果之前中途停下的运行还留着另一个分支，会先合并那一个。要是那个分支上的笔记后来在 Space 里也改过，安装器会停下来，指出是哪一条，并给出命令让你选用哪一份。如果文件夹里某条笔记的内容和那个分支上的不同，或者那个分支要删除一条文件夹里还有的笔记，它也会停下来，并说明怎样保留你的那份。手动同步时，Space 请写成和这里一样的 `--space ext:second-brain-notes`：换成它的 id，CLI 会从头比较，你删掉的笔记可能会回来。
- **一个文件夹对应一个 Space。** 第二个库请加上 `--space ext:名字`。安装器会拒绝把另一个文件夹和已在使用的 Space 同步，否则两边的笔记会混在一起。
- **笔记多时要等久一些。** 快速开始版的搜索模型在你的处理器上运行，大量笔记要几分钟到几十分钟才能按意思搜到；按字词搜索马上就能用。第二次运行会把每条笔记再读一遍来比较，大约每分钟 1,200 条；以后只读改动过的。
- **超过 10,000 个文件和文件夹**时，一次导入装不下。请分几部分导入，每部分用 `--space ext:名字` 放进单独的 Space。
- **文件夹里的符号链接**不会进入 Space，它指向的内容也不会。安装器会列出这些链接，同步时先把它们移出文件夹，结束后再放回去。如果你把一条笔记或一个文件夹换成了链接，其中的笔记会从 Space 里消失，和你删掉它们一样。放回链接时，如果原来的位置上已经有别的内容，那份内容会保留，改名为 `名称 (in place of a link)`。如果 `--folder` 本身就是链接，同步的是它指向的文件夹。
- **快速开始版只用来试用。** 原件始终是你的文件夹。想长期使用，请选 `--self-host`，并[做好备份](../../../docs/self-hosting.md)（英文）。

## 哪些内容留在你的电脑上

- **从不上传：** Git 自己的数据（`.git`）。Obsidian 的设置和回收站（`.obsidian/`、`.trash/`），以及看起来像密钥的文件，例如 `.env` 和私钥，也会留在本机，除非你自己在 `.mirabaseignore` 里用 `!` 开头的一行把它加回来。[完整列表](../../../docs/sdks.md#what-sync-leaves-out)（英文）。
- **你自己指定的例外：** 第一次运行前，在库的最上层放一个 `.mirabaseignore` 文件，每行写一个文件夹或规则，例如 `日记/`。写法和 `.gitignore` 一样，只是除了 `!` 开头的行，其他行都不区分大小写。请用 UTF-8 编码保存。安装器会列出它排除了什么，请确认你的私密文件夹都在那一行里。后来才加的规则不会删除 Space 里已有的内容，安装器也会指出这些内容。请在 Space 里删掉它们：你文件夹里的笔记会留下，其他电脑上的也一样。它不能是链接：遇到链接，安装器会停下来，什么都不会上传。CLI 太旧、不能正确执行这些规则时，安装器也会停下来。
- **规则在 Space 里变了时：** `.mirabaseignore` 和笔记一样会同步，所以别人可能在 Space 里改动它，另一台电脑上的规则也可能和你的不同。那边只是多了几条规则时，它们会进入你的文件。那边少了你的某条规则，或者多了用 `!` 把内容加回来的行时，你的文件保持原样：这次运行会指出哪些规则不同，然后报错，什么都不会合并。请在你的文件里写全要排除的内容，包括这次运行列出的那些规则，然后再运行一次同样的命令。你的文件只要有改动，哪怕只是加了一行注释，就会替换 Space 里的那份，只有那份排除的内容随后会被上传。如果你还没有这个文件，请新建一个。
- **想取消你的规则时，** 把这个文件存成空文件。如果只是删掉它，下次运行会把它放回来；别人在 Space 里删掉它时，下次运行会重新上传你的那份。
- **用 `--starter`、`--self-host` 或 `--container` 时**，笔记的副本在运行 Mirabase 的那台机器的 Docker 里，自带的搜索模型也在那里运行。如果你另外配置了云端模型，Mirabase 会把笔记里的文字发给它。
- **用 `--cloud` 时**，副本在 Mirabase Cloud 上。
- **Agent 会把读到的内容发给它自己的模型。** Claude Code、Codex 或 Cursor 查你的笔记时，拿到的段落会发给它所用的模型。不想让任何模型看到的内容，请先排除。

## 这个文件夹里有什么

| | |
|---|---|
| [`files/`](files/Home.md) | 示例库。用 Obsidian 打开这个文件夹，就能顺着链接看 |
| [`instructions.md`](instructions.md) | 给 Agent 的说明，对你自己的笔记同样适用 |
| [`template.json`](template.json) | Agent、它的权限和示例问题 |

想做一个自己的模板，见[做一个自己的模板](../README.zh-CN.md#做一个自己的模板)。示例里的人物、公司和书都是虚构的。
