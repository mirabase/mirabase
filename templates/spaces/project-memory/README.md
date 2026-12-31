# Project memory for coding agents

[中文](README.zh-CN.md)

One place for what a repository's agents keep forgetting: what was decided and why, how code is written here, what went
wrong before, and where the last session stopped. Claude Code, Codex and Cursor read and write the same files, so you can
stop in one and go on in another.

![Terminal recording: one command installs the project memory and answers why Redis was dropped, with the file it comes from; a second question finds how to add an index without blocking bookings](demo.gif)

```bash
templates/spaces/install.sh project-memory --starter
```

Run it from the root of a checkout of this repository, with [Mirabase running](../../../docs/quickstart.md). For the
all-in-one image write `--container NAME`, for the one-machine stack `--self-host`, for Mirabase Cloud `--cloud`.

No Mirabase yet? From nothing it is three commands. The first start downloads a search model (610 MiB):

```bash
git clone --depth 1 https://github.com/mirabase/mirabase.git && cd mirabase
docker compose -f compose.quickstart.yml up -d --wait
templates/spaces/install.sh project-memory --starter
```

It imports a sample project of 24 files, asks it a question, and prints where the answer stands:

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

Then it prints the lines that connect Claude Code, Codex and Cursor. Paste the ones for your client, restart it, and say:

> Read the project memory. Where did the last session stop, what should be done first, and what must I leave alone? Name
> the file behind each answer.

On a laptop, with search by words only, the command took two to four seconds. With an embedding model, which
also finds things by meaning, the first indexing takes longer.

## What is in it

The sample is Bisqueboard, an invented booking app for pottery studios, five months into its life.

```text
start-here.md        what the project is, and where to look
handoff.md           where the last session stopped, what to do first, what to leave alone
progress.md          done, in progress, blocked, not decided
conventions.md       how code, tests and changes are done here
architecture.md      the parts, and which folder holds what
decisions/           numbered, one per file; an old one stays and says what replaced it
traps/               what you see, why it happens, what to do
glossary.md, release.md
```

[instructions.md](instructions.md) tells the agent how to use it. It reads the hand-off and the conventions before it
starts, looks for decisions that touch the task, writes a new decision when you make one, and updates the progress and the
hand-off before it finishes.

## Questions to try

| Ask | The answer is in |
|---|---|
| Why did we stop using Redis for background jobs? | `/decisions/0006-jobs-in-postgres.md` |
| Where did the last session stop, and what do I do first? | `/handoff.md` |
| How is the firing fee calculated now? | `/decisions/0007-fee-by-shelf-space.md`, which replaced number 4 |
| What is blocked, and who are we waiting for? | `/progress.md` |
| Why is an invoice total two numbers next to each other? | `/traps/sum-comes-back-as-text.md` |
| How do I add an index in a migration without blocking bookings? | `/traps/index-in-a-migration.md` |

The same questions in Chinese are in [README.zh-CN.md](README.zh-CN.md). `--all-questions` asks every sample question.

With an agent connected, try these too:

- "Add Redis so that we can queue reminder mails." It should name decision 6 before it writes any code.
- "We decided: offers stop at 22:00 and go on at 07:00." It should write decision 13 and take the question out of "Not
  decided".
- Stop in Claude Code, open Codex, and ask where you left off.

## Use it for your own repository

Give each repository its own Space. `--empty` installs empty forms in place of the sample project: the start page,
hand-off, progress, conventions and architecture, and the folders for decisions and traps.

```bash
templates/spaces/install.sh project-memory --starter --empty --space ext:my-repo
```

Connect your agent in that repository with the lines it prints, then say:

> The files in the Space are empty forms. Read this repository, its docs and its git history. Show me what you would write
> into them, each point with where you found it. Write it when I agree.

By default, a new agent changes files directly. To require approval for changes to other people's files, add
`--access review` when creating the agent. Running the installer again with the same key leaves access unchanged.
Mirabase keeps the earlier versions of each file, with who wrote them, and deleted files go to the trash.

Do not put keys or customer data in it. Everyone who can open the Space can read them.

[All templates](../README.md) · [Make your own](../README.md#make-your-own)
