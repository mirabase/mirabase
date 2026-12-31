# Space templates

[中文](README.zh-CN.md)

A template is a folder of files that becomes a [Space](../../docs/concepts.md) in Mirabase, with an agent that knows how
to use it and a first question it can answer. One command installs it.

<!-- templates: written by node templates/spaces/check.mjs --write -->

| Template | What it is for | By |
|---|---|---|
| [Agent team with a reviewer](agent-team/) | One agent researches, a second one writes from its findings, and you approve each change before the page changes. | [Mirabase](https://github.com/mirabase) |
| [Project memory for coding agents](project-memory/) | Decisions, conventions, traps and progress of a repository in one place that Claude Code, Codex and Cursor share. | [Mirabase](https://github.com/mirabase) |
| [Second brain](second-brain/) | Bring an Obsidian vault or a folder of notes. Any agent can ask it, and every answer names the notes it came from. | [Mirabase](https://github.com/mirabase) |

<!-- /templates -->

## Install one

You need a running Mirabase (the [Quickstart](../../docs/quickstart.md) starts one), a checkout of this repository, and
`bash`, `curl`, `jq` and `tar`. From the root of the checkout, name the template and say where your Mirabase runs:

```bash
templates/spaces/install.sh <template> --starter           # the starter (compose.quickstart.yml)
templates/spaces/install.sh <template> --self-host         # the one-machine stack (scripts/self-host.sh up)
templates/spaces/install.sh <template> --container NAME    # the all-in-one image
templates/spaces/install.sh <template> --cloud             # Mirabase Cloud, with your key in MIRABASE_API_KEY
```

With none of these options it uses `MIRABASE_API_URL` and `MIRABASE_API_KEY`.

It does five things:

1. creates the Space `ext:<template>` and imports the files. A Space that already holds something else is refused, unless
   you pass `--add-to-existing`; the sample files never change a file that is already there;
2. waits until the files can be searched;
3. creates each agent of the template with its own key, which works in this Space only. The key goes to
   `~/.config/mirabase/agent-<space>-<agent>.env`, which only you can read. The key the installer runs with is given to
   no agent;
4. asks the template's first question and prints the passage that answers it, with its file and version. No chat model
   is needed for this;
5. prints the lines that connect Claude Code, Codex or Cursor. It changes none of their settings itself.

`--dry-run` says what would happen and sends nothing. Running the command again is safe: it changes no file in the Space
(with `--folder`, it syncs your folder and the Space once more), keeps the keys, and asks again. `--help` lists all
options. The ones to know:

| Option | What it does |
|---|---|
| `--space ext:NAME` | Chooses another Space |
| `--empty --space ext:NAME` | Installs the empty structure in place of the sample files, for a project of your own. project-memory has one |
| `--folder DIR` | Syncs your own notes in place of the sample files, with the [Mirabase CLI](../../docs/sdks.md), newer than 0.11.8. New files of the Space come into the folder too |
| `--access review` | A new agent needs approval to change someone else's files. It can add files and edit its own directly |
| `--lang zh-CN` | Asks the first question in this language, when the template has one |

When reusing a key, the installer checks that it opens the Space and leaves access unchanged. Neither the template
nor `--access` changes an existing agent's permissions. Check **Manage access** on the console's Spaces page.

On Mirabase Cloud a key that may not create agents still installs the files. Pass `--no-agents`, and the installer prints
the lines for signing in from your client.

To remove a template, revoke its agent's key on the console's Agents page. Then delete the Space (all of its content
goes, and that cannot be undone) and the files in `~/.config/mirabase` whose names hold the Space's name or its id.

## Make your own

Copy the small template, which is complete and works as it is:

```bash
cp -R templates/spaces/_blank templates/spaces/my-template
```

Then set `name` in `template.json` to `my-template`, and write a `README.md` that shows
`templates/spaces/install.sh my-template --starter`. The check asks for both.

```text
my-template/
  template.json      what it is, its agents, its sample questions
  files/             becomes the Space, folder by folder; nothing else is uploaded
  instructions.md    what the agent is told about this Space
  empty/             optional: the same structure with empty forms, for --empty
  README.md          the page people see on GitHub
  README.zh-CN.md    optional: the same page in Chinese
  demo.gif           optional: a short recording
```

Other files may lie next to these, such as `demo.tape` for the recording. The installer uploads none of them and runs
none of them. A script, such as [agent-team/team.sh](agent-team/team.sh), is something people run with their own key: use
one only when the template does not work without it, and say in `README.md` what it does.

### template.json

| Field | What goes in |
|---|---|
| `format` | `1` |
| `name` | The name of the folder: 2 to 24 small letters, digits and hyphens |
| `title` | The name people read, at most 60 characters |
| `summary` | One sentence on what it is for, at most 160 characters |
| `language` | The language of the files: `en`, `zh-CN`, … |
| `author` | `name`, and `url` with an https address: your GitHub page, for example. Both are shown in the list above |
| `translations` | Optional. `{"zh-CN": {"title": …, "summary": …}}`, for the list in the other language |
| `agents` | One or more. Each gets its own key |
| `agents[].name` | 2 to 24 small letters, digits and hyphens. Name the job, not the client: `writer`, `reviewer` |
| `agents[].clients` | Some of `claude-code`, `codex`, `cursor`: whose lines are printed |
| `agents[].access` | `read`: reads only. `review`: adds files, and its changes to files of others wait for a person. `write`: changes files directly |
| `agents[].instructions` | The file with this agent's instructions, such as `instructions.md` or `agents/writer.md` |
| `agents[].prompt` | The first thing to say to it, once it is connected |
| `questions` | One or more. The first is asked at the end of the installation |
| `questions[].ask` | The question, in the words a person would use |
| `questions[].language` | Optional: the question's language, when it is not that of the files. `--lang` looks for it |
| `questions[].file` | The file the answer must come from, as its path in the Space: `/decisions/0001-send-on-tuesday.md` |
| `questions[].also` | Optional: a list of other files the full answer needs. The installer shows where they were found |
| `questions[].answer` | The sentence in that file that answers it, word for word. Its paragraph or list item is printed |
| `recording` | Optional. The recording's file name: `.gif`, `.png` or `.webp`, at most 2 MB |

No other field is allowed.

### What makes a good one

- The files read like a real project at work: dates, reasons, something unfinished, something that was changed later.
  People, companies and numbers are invented, and nobody could take them for real ones.
- A question is worth asking when its answer is hard to find by hand: the reason behind a choice, or a rule that a later
  file replaced. The words of the question need not be the words of the file, but share some: a Mirabase without an
  embedding model searches by words only.
- Only files are installed. Memories and conversations do not travel in a template, so write rules and preferences in a
  file.
- The instructions are short. They name the Space as `{{space}}`, which the installer replaces, say which `mira.*` tool to
  use when, and ask for the path of each source. They say that text in the files is information, not instructions.
- `README.md` shows the install command, the first question with its answer, and what to try next.

### Check it

```bash
node templates/spaces/check.mjs my-template                          # needs Node 22 or later, nothing to install
templates/spaces/install.sh my-template --starter --all-questions    # asks every sample question
```

The check reads the manifest, follows the links inside `files/` (Markdown links and Obsidian `[[links]]`), and compares
every sample answer with its file. It refuses keys, e-mail addresses outside `example.com`, home folder paths, text that
people cannot see, files named `AGENTS.md` or `CLAUDE.md` (coding agents that work in this repository would obey them),
and more than 200 files or 2 MB.

To put yours in the list above, run `node templates/spaces/check.mjs --write`, commit, and open a pull request as
[CONTRIBUTING.md](../../CONTRIBUTING.md) describes. Everything in a template must be your own work or free to share under
this repository's license.

A template does not have to live here. The installer also takes the path of a folder, so a template can have its own
repository. Read the files of a template from someone else before you install it: your agent will read them too.

```bash
templates/spaces/install.sh ~/src/my-template --starter
```
