# Agent team with a reviewer

[中文](README.zh-CN.md)

One agent researches. A second agent writes from its findings. Its change reaches the page only after you approve it.

![Terminal recording: the researcher leaves findings, the writer proposes a change to a guide page and cannot approve it itself, then a person approves it](demo.gif)

```bash
templates/spaces/install.sh agent-team --starter     # the room: files, two agents, a first question
templates/spaces/agent-team/team.sh play             # one hand-off between the two agents
templates/spaces/agent-team/team.sh review --starter # you decide
```

After a minute this is in front of you. The page still has its old text:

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

You need a running Mirabase and a checkout of this repository; [Install one](../README.md#install-one) has the lines for
the other ways to run it. `play` uses no chat model: it sends two prepared texts from [play/](play/) with the agents'
own keys. The hand-off, the refused self-approval and the waiting change are real requests. To let real agents do the
work, connect them ([below](#connect-two-agents)).

No Mirabase yet? From nothing it is three commands. The first start downloads a search model (610 MiB):

```bash
git clone --depth 1 https://github.com/mirabase/mirabase.git && cd mirabase
docker compose -f compose.quickstart.yml up -d --wait
templates/spaces/install.sh agent-team --starter
```

## What you get

A bike rental checks its rider guide before winter. Everything is a file:

| Folder | What is in it | Who writes |
|---|---|---|
| `/brief.md`, `/board/` | What is wanted, and one file per task | you |
| `/rules/` | The review rule, and how the guide is written | you |
| `/sources/` | A workshop log, insurance terms, questions from riders | you |
| `/researcher/` | Findings for the writer, each with its source | the researcher |
| `/writer/` | What it changed and why, for you | the writer |
| `/reviewer/` | Each decision with its reason, for the agents | you, or `team.sh review` |
| `/guide/` | The pages riders read | the writer proposes, you approve |

- **The hand-off is a file.** The researcher leaves `/researcher/T-02.md`; the writer finds it and goes on from there,
  tomorrow or in another tool.
- **Nobody updates a status.** The folder with the last file for a task says whose turn it is.
- **The review rule is a permission.** The agents' keys can add files and propose changes. An agent that ignores its
  instructions still cannot change a page of yours.

Four tasks are on the board. T-01 is finished and went through a rejection first. T-02 is the one `play` runs. T-03 waits
for the writer, and T-04 for the researcher.

## Ask it something

The installation asks the first of these; `--all-questions` asks them all.

| Question | Answered from |
|---|---|
| Why was the first text about locking the bike sent back? | `/reviewer/T-01.md` |
| What may an agent save at once, and which change waits until Ilse approves it? | `/rules/review.md` |
| A bike was stolen: why does the police report come first? | `/researcher/T-03.md` |
| 只用轮锁，保险赔吗？ (Does the insurance pay when only the wheel lock was used?) | `/guide/zh-CN/locking.md` |

## Connect two agents

The installer printed the lines for Claude Code, Codex and Cursor, first for the researcher, then for the writer. Use a
folder of its own for each agent, because each gets its own key and its own instructions:

```bash
mkdir -p ~/rider-guide/researcher ~/rider-guide/writer
```

Then say to the researcher:

> Take the next task on the board that is waiting for the researcher, and leave your findings for the writer.

And to the writer:

> Take the next task that is waiting for the writer, and propose the change to its guide page.

Run `team.sh review` when the writer says that it is your turn. The self-hosted console shows the same changes under
[Reviews](../../../docs/access-and-reviews.md#reviews). The console of Mirabase Cloud has no such page yet, so review
there with `team.sh` and your key in `MIRABASE_API_KEY`, with `MIRABASE_API_URL=https://api.mirabase.io`.

## Make it yours

```bash
cp -R templates/spaces/agent-team templates/spaces/my-team
```

Set `name` in `template.json` to `my-team`, and the install command in the README files. Replace the brief, the tasks,
the sources and the pages in `files/`, the questions in `template.json`, and the first lines of the two files in
`agents/`. `play` belongs to the bike rental; `review` works for any Space: `team.sh review --space ext:my-team`.

For a third agent, add an entry to `agents` with its own instructions, and a folder with its name.

## Good to know

- Only changes to files of someone else wait. A new file is saved at once, in any folder, so the writer is told not to
  add pages to `/guide/`. To have a new page reviewed, create it yourself with one line in it and let the writer change
  it. The researcher never needs another folder, so you can hold it to `/researcher` with a
  [write folder](../../../docs/access-and-reviews.md#space-access). Do not do that to the writer: a write folder also
  refuses its proposals for `/guide/`.
- When a page changes while a proposal waits, the proposal cannot be approved any more. Send it back, and the writer
  makes it again from the new text.
- Pedalholm, its people and its numbers are invented. Do not take battery or insurance advice from them.
