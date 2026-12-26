# Agent 小组，由人审批

[English](README.md)

一个 Agent 查资料，另一个 Agent 接着写。它们提出的改动，要等你批准才会出现在页面上。

![终端录屏：查资料的 Agent 留下结论，写稿的 Agent 提出改动但不能自己批准，最后由人批准](demo.gif)

```bash
templates/spaces/install.sh agent-team --starter     # 装好：文件、两个 Agent、第一个问题
templates/spaces/agent-team/team.sh play             # 两个 Agent 交接一次
templates/spaces/agent-team/team.sh review --starter # 由你决定
```

一分钟后你会看到下面的内容，这时页面还是旧的：

```text
/guide/battery-in-winter.md

    -1. Charge the battery to 100 percent. All five lights are on.
    +1. Charge or ride the battery to about 60 percent. Three of the five lights are on.
     2. Take the battery out of the bike: turn the key to the left and pull the handle up.
     3. Keep it indoors, in a dry room at 10 to 20 degrees.
    +4. Look at the lights once a month. When only one is on, charge until three are on.
    +
    +Do not store it full: last winter that cost four times as much capacity as 60 percent did.

  [a] approve   [s] send back   [Enter] decide later:
```

页面原来让人把电池充满再过冬。查资料的 Agent 从车间记录里算出：充满存放的电池平均掉了 6 个点的容量，存放在 60% 左右的只掉 1.5 个点。写稿的 Agent 据此改了页面。按 `a` 批准，按 `s` 退回并写一句理由。

需要一个正在运行的 Mirabase，其他运行方式的命令见[安装](../README.zh-CN.md#安装)。`play` 不用聊天模型：它用两个 Agent 各自的密钥，发出 [play/](play/) 里事先写好的两段文字。交接、自己批准自己被拒绝、等待审批的改动，都是真实的请求。想让真正的 Agent 来做，见[接入两个 Agent](#接入两个-agent)。

还没有运行 Mirabase？从头开始是三条命令。第一次启动会下载搜索模型（610 MiB）：

```bash
git clone --depth 1 https://github.com/mirabase/mirabase.git && cd mirabase
docker compose -f compose.quickstart.yml up -d --wait
templates/spaces/install.sh agent-team --starter
```

## 里面有什么

一家货运自行车租赁店，要在入冬前核对一遍骑行指南。所有内容都是文件（示例文件是英文的，有一页中文）：

| 文件夹 | 内容 | 谁来写 |
|---|---|---|
| `/brief.md`、`/board/` | 要做什么，每个任务一个文件 | 你 |
| `/rules/` | 审批规则和写作要求 | 你 |
| `/sources/` | 车间记录、保险条款、客户的提问 | 你 |
| `/researcher/` | 查到的结论，每条都写明出处，交给写稿的 Agent | 查资料的 Agent |
| `/writer/` | 改了什么、为什么，写给你看 | 写稿的 Agent |
| `/reviewer/` | 每次决定和理由，写给 Agent 看 | 你，或 `team.sh review` |
| `/guide/` | 骑车的人看的页面 | 写稿的 Agent 提出，你批准 |

- **交接就是一个文件。** 查资料的 Agent 留下 `/researcher/T-02.md`，写稿的 Agent 找到它接着做，隔一天、换一个工具都可以。
- **没有人需要更新状态。** 看任务的最后一个文件在哪个文件夹，就知道轮到谁。
- **审批规则是权限，不只是要求。** Agent 的密钥只能新增文件、提出改动。Agent 不听指令，也改不了你的页面。

任务板上有四个任务：T-01 已完成，中间被退回过一次；T-02 由 `play` 演示；T-03 等写稿的 Agent；T-04 等查资料的 Agent。

## 可以问它

安装时会问第一个问题，加上 `--all-questions` 会全部问一遍。

| 问题 | 意思 | 答案来自 |
|---|---|---|
| Why was the first text about locking the bike sent back? | 关于锁车的第一稿为什么被退回？ | `/reviewer/T-01.md` |
| What may an agent save at once, and which change waits until Ilse approves it? | Agent 哪些内容可以直接保存，哪些要等 Ilse 批准？ | `/rules/review.md` |
| A bike was stolen: why does the police report come first? | 车被偷了，为什么要先报警？ | `/researcher/T-03.md` |
| 只用轮锁，保险赔吗？ | | `/guide/zh-CN/locking.md` |

接好 Agent 以后，前三个问题也可以直接用中文问它。

## 接入两个 Agent

安装器已经打印了 Claude Code、Codex 和 Cursor 的命令，先是查资料的（researcher），再是写稿的（writer）。两个 Agent 的密钥和指令不同，请各用一个文件夹：

```bash
mkdir -p ~/rider-guide/researcher ~/rider-guide/writer
```

对查资料的 Agent 说：

> 从任务板上取下一个等 researcher 处理的任务，把结论留给 writer。

对写稿的 Agent 说：

> 取下一个等 writer 处理的任务，对相应的指南页面提出改动。

写稿的 Agent 说轮到你时，运行 `team.sh review`。自托管的控制台在 [Reviews](../../../docs/access-and-reviews.md#reviews) 页面列出同样的改动。Mirabase Cloud 的控制台还没有这个页面，请设置 `MIRABASE_API_URL=https://api.mirabase.io`，把密钥放在 `MIRABASE_API_KEY`，用 `team.sh` 审批。

## 换成你自己的

```bash
cp -R templates/spaces/agent-team templates/spaces/my-team
```

把 `template.json` 里的 `name` 和 README 里的安装命令改成 `my-team`，再换掉 `files/` 里的说明、任务、资料和页面，`template.json` 里的问题，以及 `agents/` 下两个文件的开头几行。`play` 只适用于这个租赁店的例子；`review` 适用于任何 Space：`team.sh review --space ext:my-team`。

想加第三个 Agent，就在 `agents` 里加一项，写好它的指令，再给它一个同名的文件夹。

## 需要知道的

- 只有改动别人的文件才需要审批。新文件会直接保存，放在哪个文件夹都一样，所以指令里要求写稿的 Agent 不在 `/guide/` 里新建页面。新页面也想先审批，就自己先建好这个文件，写上一行，再让它改。查资料的 Agent 用不到别的文件夹，可以用[可写文件夹](../../../docs/access-and-reviews.md#space-access)把它限制在 `/researcher`。写稿的 Agent 不要这样设：设了以后，它对 `/guide/` 的提议也会被拒绝。
- 等待审批期间页面又有了新版本，这个改动就不能再批准。退回它，让写稿的 Agent 按新内容重做。
- Pedalholm、里面的人和数字都是编的，请不要当作电池或保险方面的建议。
