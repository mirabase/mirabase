# Second brain

Bring an Obsidian vault or a folder of notes. Claude Code, Codex and Cursor can ask it, and every answer names the notes
it came from.

[中文](README.zh-CN.md)

![Terminal recording: one command installs the sample notes and answers from two of them that nothing may be screwed to the north wall; the same command with --folder brings in another folder of notes and answers from it](demo.gif)

You get 22 linked notes to try it with (people, books, projects, meetings, ideas), one agent with its own key, and six
questions whose answers are spread over two or more notes. Then you put your own notes in.

```bash
templates/spaces/install.sh second-brain --starter
```

This needs the [starter](../../../docs/quickstart.md) running and a checkout of this repository.
[Other targets](../README.md#install-one): `--self-host`, `--container NAME`, `--cloud`.

No Mirabase yet? From nothing it is three commands. The first start downloads a search model (610 MiB):

```bash
git clone --depth 1 https://github.com/mirabase/mirabase.git && cd mirabase
docker compose -f compose.quickstart.yml up -d --wait
templates/spaces/install.sh second-brain --starter
```

When it is done, you see:

```text
May the shelves be screwed to the north wall?

  Nothing may be screwed or glued to the north wall: the cable of the harbour's tide gauge runs behind it. The other walls are free.
  [c4] /Meetings/2026-05-06 Lease draft with Joris.md, version ver_5df721bf40ce2ec4
  with [c3] /Meetings/2026-05-21 Shelf plan with Marit.md, version ver_c14699d525d7b2fe

  number 4 of 13 passages, 3913 tokens, found by Mirabase without a chat model
```

`with` names another note the full answer needs. On a laptop, with search by words only, the command took two to four
seconds. With the starter's search model the first indexing takes longer.

The installer then prints the lines that connect your agent. Paste them, restart the agent, and say:

> Marit starts cutting the shelves on Monday. Check her plan against the lease, and name the notes you used.

The notes belong to somebody who turns an old ferry ticket kiosk into a bookshop. The carpenter's plan has four screws in
each shelf, on the north wall. The lease was discussed two weeks before the plan. No note says that the two do not fit
together, and the wood is cut on Monday. A third note, on a borrowed book, has a way out.

## Questions to try

Each one needs more than one note.

| Ask | The notes behind the answer |
|---|---|
| May the shelves be screwed to the north wall? | The lease talk of 6 May; the shelf plan of 21 May; the book *The Small Shelf* |
| Who lent me The Small Shelf, and when does she want it back? | The book, for who lent it; the person, for the date |
| Has the summer timetable started when the kiosk opens? | The project, for the new opening day; the first meeting at the harbour, for the timetable |
| Does the lease let me close the kiosk in January and February? | The idea *Winter hours*, whose favourite plan it is; the lease talk, which rules it out |
| How many copies of Night Ferry issue 3 do we print? | The project page says 300; a later meeting says 180 |
| Why is there no coffee machine in the kiosk? | The idea, for the reason; the measurements, for the numbers |

`--all-questions` asks all six during the installation and checks where each answer comes from.

You can also ask the agent to write: "Write a note on what I have to settle before 8 June, with links." It adds a new
note. When it wants to change a note of yours, the change waits until you accept it on the self-hosted console's
[Reviews](../../../docs/access-and-reviews.md#reviews) page. The console of Mirabase Cloud has no such page yet; the same
section shows how to accept a change with an API key.

## Bring your own notes

Install the [Mirabase CLI](../../../docs/sdks.md#cli), then name your folder. The folder can be an Obsidian vault or any
folder of Markdown files.

```bash
npm install -g @mirabase/cli@latest
templates/spaces/install.sh second-brain --starter --folder ~/path/to/Vault --ask "a question your notes answer"
```

Your notes go into a Space of their own, `ext:second-brain-notes`, with their folders as they are. The sample notes are
not mixed in. The command runs `mirabase sync` into a branch and then merges it.

The CLI has to be newer than 0.11.8. `mirabase sync` of that version can delete notes from your folder, so the installer
refuses it and changes nothing. While 0.11.8 is still the newest release, build the CLI of this checkout, with
[Go](https://go.dev/dl/), and run the installer in the same terminal:

```bash
(cd clients/mirabase-cli && go build -o bin/mirabase ./cmd/mirabase)
export PATH="$PWD/clients/mirabase-cli/bin:$PATH"
```

- **After you changed notes**, run the same command again. It uploads what is new and changed. A note you deleted is
  deleted in the Space too, unless somebody changed it there in the meantime. A folder without any note left is not synced:
  it may be on a disk that is not connected.
- **What the agent wrote comes back.** Its new notes, and the changes you accepted, are in your folder after the next
  run. A hidden folder `.mirabase/` with the memory file of the Space comes too.
- **When a note changed on both sides**, both texts are kept, and the installer names the note. The Space's text keeps the
  name; yours lies next to it as `Name (conflict …).md`.
- **After more than seven days without a run**, a note that changed only in the Space gives such a pair too, and one that
  was deleted only in the Space comes back there. The server removes a merged branch after seven days, and without it the
  CLI cannot tell which side is newer. The output names these notes.
- **When a note cannot be uploaded**, for its name, its size or its permissions, the run ends with an error that names it.
  Nothing is merged until you correct that, and the note stays in your folder.
- **When a note is only in iCloud**, because an older version of macOS moved it off the disk and left the placeholder
  `.Note.md.icloud`, the run ends with an error that names it and merges nothing. Download the note in Finder, then run
  the command again.
- **When a run stopped half way**, run the same command again. It goes on with the same branch, or makes a new one when
  that is gone. If a note changed in the Space in between, the installer names it, and your text becomes the current one.
  The other text stays in the Space as an earlier version, or in the trash if the note was deleted there. If you had
  deleted the note, it stays in the Space and comes back with the next run.
- **When you ran `mirabase sync` by hand** on a branch and did not merge it, the installer merges it first. If a stopped
  run had left another branch, that one is merged before. When a note on it changed in the Space since, the installer
  stops, names the note, and shows the commands with which you choose the text. It also stops when your folder has another
  text of a note than that branch, or a note that the branch deletes, and says how to keep yours. Name the Space as you do
  here, `--space ext:second-brain-notes`: under its id, the CLI starts from scratch, and a note you deleted can come back.
- **One folder, one Space.** For a second vault, add `--space ext:NAME`. The installer refuses to sync another folder with
  a Space that is in use, because each would get the notes of the other.
- **A large vault takes longer.** The starter's search model runs on your processor, so many notes need minutes to tens of
  minutes until they are found by meaning. By their words they are found at once. The second run reads each note once more
  to compare it, about 1,200 a minute; the runs after it read only what changed.
- **More than 10,000 files and folders** do not fit into one import. Import parts of the vault, each into a Space of its
  own with `--space ext:NAME`.
- **Links in the folder** (symbolic links) are not in the Space, and neither is what they lead to. The installer names
  them, takes them out of the folder while it syncs, and puts them back. When you replace a note or a folder with a link,
  its notes leave the Space, as if you had deleted them. What is in the place of a link when it goes back is kept, as
  `NAME (in place of a link)`. If `--folder` itself is a link, the folder it leads to is synced.
- **The starter is for trying Mirabase.** Your folder stays the original. To keep a vault in Mirabase for good, use
  `--self-host`, and [back it up](../../../docs/self-hosting.md).

## What stays on your computer

- **Never uploaded:** Git's own data (`.git`). Obsidian's settings and trash (`.obsidian/`, `.trash/`) and files that look
  like secrets, such as `.env` and private keys, stay here too, unless your own `.mirabaseignore` brings one back with a
  line that starts with `!`. [The full list](../../../docs/sdks.md#what-sync-leaves-out).
- **Your own exceptions:** put a file named `.mirabaseignore` at the top of the vault before the first run, with one
  folder or pattern on each line, for example `Journal/`. It works like `.gitignore`, except that upper and lower case
  count only in a line that starts with `!`. Save it as UTF-8. The installer names what it left out: check that your private folders are in that line. A rule
  you add later does not delete what is already in the Space; the installer names that too. Delete it there: the notes in
  your folder stay, on your other computers as well. The file cannot be a link: the installer then stops before it sends
  anything. It also stops when your CLI is too old to follow these rules.
- **When the rules changed in the Space:** `.mirabaseignore` is synced like a note, so somebody can change it in the Space,
  and a second computer can have other rules than yours. Rules that are only added there come into your file. When one of
  yours is missing there, or a new line with `!` brings something back, your file stays as it is: the run names the rules
  that differ, ends with an error and merges nothing. Write into your file everything you want to leave out, also the rules
  that the run names, and run the command again. Any change of your file, also a comment, makes it replace the one in the
  Space, and what only that one left out is then uploaded. If you have no such file, create it.
- **To end your rules,** save the file empty. When you delete it, the next run puts it back; when somebody deletes it in the
  Space, the next run uploads it again.
- **With `--starter`, `--self-host` or `--container`**, the copy of your notes is in Docker on the machine that runs
  Mirabase. The search model that comes with it runs there too. If you set up a hosted model, Mirabase sends it text
  from your notes.
- **With `--cloud`**, the copy is on Mirabase Cloud.
- **Your agent sends what it reads to its own model.** When Claude Code, Codex or Cursor asks your notes, the passages
  it gets go to the model it uses. Leave out what no model should see.

## In this folder

| | |
|---|---|
| [`files/`](files/Home.md) | The sample vault. Open the folder in Obsidian to follow the links |
| [`instructions.md`](instructions.md) | What the agent is told. It works for your own notes as well |
| [`template.json`](template.json) | The agent, its access, and the questions |

To make a template of your own, see [Make your own](../README.md#make-your-own). People, companies and books in the sample
are invented.
