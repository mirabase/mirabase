# Agent handoffs across LangGraph and OpenAI Agents SDK

Three agents each run in their own process: a LangGraph agent researches, an OpenAI Agents SDK agent writes a plan from
the research, and another LangGraph agent reviews the plan. They share one Mirabase Space and nothing else. Each
handoff is a Markdown file, and the plan records which research version it was based on. When the research changes, the
reviewer sends the plan back.

```text
researcher.py  LangGraph           /handoffs/payments/research.md
engineer.py    OpenAI Agents SDK   /handoffs/payments/plan.md       based on research.md, version ver_ce86...
reviewer.py    LangGraph           reviews the plan, or sends it back when research.md has a newer version
```

[handoff.py](handoff.py) is the part to take with you: read, write, and check whether a handoff is outdated.

## Try it

Requires [uv](https://docs.astral.sh/uv/) and Node 20. Run from the repository root:

```sh
cd examples/langgraph-to-openai-agents
uv run run.py
```

The [stub model](../stub-model/) quotes sentences, so it uses no model key. Without `MIRABASE_API_URL` and
`MIRABASE_API_KEY`, the demo starts a [stand-in for Mirabase](../stub-mirabase/). With them, it creates a Space (the
key must be allowed to create one) and deletes that Space at the end. With `MIRABASE_SPACE`, it uses that Space, and
the files it writes there stay.

Use a test Space. The demo writes `/sources/lumen.md` and `/sources/orbit.md`, replacing the versions it reads.
If another writer creates or changes a source between the read and the write, the demo stops with HTTP 412 and
leaves that writer's version in place.

```text
researcher
  finding: Lumen supports idempotency keys. [c1]
  saved /handoffs/payments/research.md, version ver_ce8644dcc5e57bfb

engineer
  read /handoffs/payments/research.md, version ver_ce8644dcc5e57bfb
  ...

/sources/lumen.md changes

researcher
  finding: Lumen supports idempotency keys for 24 hours only. [c1]

reviewer
  send back: /handoffs/payments/research.md has changed since version ver_ce8644dcc5e57bfb
```

## Use it with your model and your Space

Set `OPENAI_BASE_URL`, `OPENAI_API_KEY`, and `OPENAI_MODEL` for any model with an OpenAI-compatible chat API. Set
`MIRABASE_API_URL`, `MIRABASE_API_KEY`, and `MIRABASE_SPACE` for your Space. Then run `researcher.py "question"`,
`engineer.py "task"`, and `reviewer.py` anywhere, including on different computers. Give each agent its own key, and
the version history names the agent that wrote each handoff.

To use the files outside this repository, install the packages from PyPI:
`pip install mirabase mirabase-openai-agents langgraph`.

The researcher searches only the files under `/sources`. Put your documents there, or change `path` in `researcher.py`.

If the two frameworks do not fit in one environment, `run.py` takes a Python executable for each: `LANGGRAPH_PYTHON`
and `AGENTS_PYTHON`.

- **Two agents writing the same handoff:** Each agent replaces the version it read when it started. If another agent
  saved a newer version in the meantime, the write is refused with a 412, and the newer version stays.
- **Text from other agents** goes into the prompt as reference material, in a marked block it cannot close.

## Tests

`uv run tests/test_handoff.py` runs all agents as separate processes, offline or against the engine at
`MIRABASE_API_URL`. Tested with LangGraph 1.3.5, OpenAI Agents SDK 0.28.0, and engine 0.12.0.
