# A whole library in one table

Some questions cannot be answered by a search, because the answer is not in any one passage: which of the things I
wrote down contradict each other? What are all these notes about? This example lists **every** entry of a Space, has a
model read each one once and fill in one row of a table, and answers two questions from the table:

- **contradictions**: which statements contradict each other, with both quotes, where they are and their dates.
- **topics**: a topic structure in two levels, and which entry would go where. It is a proposal: nothing is moved.

The report starts with what was read ("Read 288 of 300 entries"), what was not and why.

It needs Node.js 24.2 or later, no packages, a Mirabase with something in it, and a chat model behind an
OpenAI-compatible API. It only reads from Mirabase: a [read-only key](../../docs/mcp.md#give-the-agent-its-own-key)
is enough. **The text of every entry in the Space goes to the model you choose.**

## See what it takes

Run every command from the repository root. Without `--run`, no model is called:

```sh
export MIRABASE_API_URL=http://127.0.0.1:4010 MIRABASE_API_KEY=...
node examples/library-table/run.mjs --space default --price-in 2 --price-out 10
```

It prints how many entries have text and a date of their own, and a range for the calls, tokens and cost at the prices
you give (dollars per million tokens). The first step is counted from your texts. The later steps depend on what the
texts say, so the range is wide, and a library that says a lot about few things can go beyond it.

## Run it

```sh
export LLM_BASE_URL=https://api.openai.com/v1 LLM_MODEL=... LLM_API_KEY=...
node examples/library-table/run.mjs --space default --run --max-calls 400 --price-in 2 --price-out 10 --max-cost 5
```

`--max-calls` is required. `--max-cost` stops before a call that could pass the limit, counted with your prices, the
token counts that the model API reports and a rough count of what is about to be sent. A call that ends without an
answer counts at the most it can cost. Before each call the price of the longest possible answer is set aside, 16,000
tokens unless `--max-output` says less, so a run can stop well below the limit.
An answer that is longer is cut and lost, and asked for again only with a higher `--max-output`.

At a limit the run says that it is not complete and ends with exit code 1. If it had read anything, it writes a report
of that; when an earlier run answered the questions, its report stays and the new one is `report.partial.md`. A
question starts only when the steps before it are done. Run the same command again to go on: finished answers are kept
and not paid for twice. When the library changes, new and changed entries are read, and the steps whose input changed
are done again.

The first step reads much and decides little; the later ones decide. `LLM_QUESTIONS_MODEL` names another model of the
same API for everything after the table, with its own prices in `--questions-price-in` and `--questions-price-out`.
Both models count toward the same limits.

`--questions topics` or `--questions contradictions` answers one of the two. `--language Chinese` sets the language of
the reasons and topic names. `--help` lists the rest.

The results are in a folder for the Space in `.cache/library-table/` (ignored by Git), readable only by you:

| File | Holds |
| --- | --- |
| `report.md` | what was read, the contradictions, the topics |
| `result.json` | the same as data, with every unread entry and the whole table: per entry the author (you, or saved by you), the date and where it comes from, the subject, the statements with their quotes |
| `answers.jsonl` | the model's answers, for the next run. It quotes your library: delete it when you no longer need it |

## How it works

1. **List.** `GET /v2/entries` page by page, with and without a path. Then the text of each entry, to its end.
2. **Table.** One call per entry; a long one is cut into parts of at most 12,000 characters, one call each. A
   statement is kept only if its quote is in the text, apart from case, spacing, the kind of quotation marks and
   common Markdown marks. The report shows the words of the text.
3. **Contradictions.** The statements are grouped by what they are about. Within a group every two statements are
   looked at together, and each suspicious pair is checked in a call of its own, with the text around both quotes. The
   answer is a contradiction, a position that a text says was changed, or two statements that fit together. Each
   section of the report lists two entries once, with all their quotes of that kind; `result.json` has the reason for
   every pair.
4. **Topics.** The model plans topics from the subjects in the table, then places the entries.

## What it can miss

- The model decides what a statement is and whether two contradict each other. Read the quotes before you act on them.
- The model is asked for at most 12 statements per part of an entry. The report counts the entries that may say more.
- Two statements that end up in different groups are never compared. Statements within one entry are not compared.
- Images, audio and files without a text view are listed as not read.
- The day an entry was saved is not used as its date. Without a date of its own or one in its text, it has none.

## Test it

The tests use stand-ins for Mirabase and the model. They check that what is missing is reported, that the limits hold
and that a run can be continued. They say nothing about how well a model finds contradictions:

```sh
node --test examples/library-table/test/run.test.mjs
```

For that there is [evaluation/library.json](evaluation/library.json): 120 invented entries in English and Chinese, with
20 pairs that contradict each other, 20 that only look like it, and the topic and author of every entry. Write it into a
Space of its own (with a key that may create one), run the example on that Space and compare the result with the key:

```sh
node examples/library-table/evaluation/seed.mjs examples/library-table/evaluation/library.json ext:library-table-evaluation
node examples/library-table/run.mjs --space ext:library-table-evaluation --out .cache/library-table/evaluation --run --max-calls 1500
node examples/library-table/evaluation/score.mjs examples/library-table/evaluation/library.json .cache/library-table/evaluation/result.json
```
