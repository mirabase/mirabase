# Subagent reports across Claude Code and Codex

Claude Code and Codex subagents report to the agent that started them, and the report stays in that session. This
example uses one script with no dependencies, run by the hooks of both programs. When a subagent finishes, its report
is saved as a file in a Mirabase Space, and when the next subagent starts, it gets the newest reports. It works across
Claude Code and Codex, across checkouts, and across computers.

```text
SubagentStop   ->  /subagents/2026-12-25/explore-a5aba947.md   one file per subagent, every change a version
SubagentStart  <-  the newest five reports, up to 6,000 characters, each with its path and version
```

## Try it

Requires Node 20, Claude Code, and Codex. A script acts as the model, so no account is used. Each program gets its own
empty home directory. Without `MIRABASE_API_URL` and `MIRABASE_API_KEY`, the demo starts a
[stand-in for Mirabase](../stub-mirabase/). Run from the repository root:

```sh
npm --prefix examples/subagent-handoff run demo
```

```text
1. claude in payments: its subagent started with 0 earlier report(s)
   its report: The retry loop in src/pay.ts has no limit. It can charge a card twice.

2. codex in payments-fix: its subagent started with 1 earlier report(s)
   from claude: The retry loop in src/pay.ts has no limit. It can charge a card twice.
   its report: Capped the retries at 3 and added an idempotency key in src/pay.ts.

3. claude in payments: its subagent started with 2 earlier report(s)
   ...
```

## Use it in your project

1. Copy the contents of [project/](project/) into your repository. If you already have `.claude/settings.json` or
   `.codex/hooks.json`, add the entries to it.
2. On each computer, put a key for one Space in `~/.config/mirabase/agent-subagents.env`, readable only by you:

   ```sh
   export MIRABASE_API_URL='https://api.mirabase.io'
   export AGENT_KEY='...'
   ```

   Create the key in the [console](https://console.mirabase.io), or with a self-hosted engine:
   `./scripts/self-host.sh agent --starter --space ext:acme-web --name subagents`.
3. Set your Space in `scripts/subagent-handoff.json`. Then check the key and address:
   `node scripts/subagent-handoff.mjs check`. It prints the Space and whether the key can read and write it, or what is
   wrong.
4. Start Codex once and approve the three hooks with `/hooks`. Codex asks again when a hook changes.

`reports` and `max_characters` in `scripts/subagent-handoff.json` limit what a new subagent gets. If you raise
`max_characters`, also raise `additionalContextLimit` in `.codex/hooks.json`. Otherwise, Codex cuts out the middle.
Claude Code passes a subagent at most 10,000 characters from a hook, so the script sends at most 9,500 to Claude Code,
regardless of `max_characters`.

## What to expect

- **The whole report is saved**, up to 100,000 characters, with the program, checkout, branch and commit. The script
  masks common patterns only: values of at least four characters directly after names like `password=` or `API_KEY:`
  (without quotes, up to the first space), passwords in URLs, `Authorization` headers, private key blocks, JWTs, and keys with
  known prefixes like `sk-`, `ghp_` or `AKIA`. Everything else is saved as written, for example
  `the password is hunter22`, `pin=123456` or a password in a table. Anyone who can read the Space can read the reports.
- **Subagents that finish at the same time** each write their own file. A resumed subagent writes a new version of its
  file. If it is resumed on a later day, the file moves to that day's folder.
- **Reports are reference material.** They reach the next subagent in a marked block that says so. Give the key access
  to this one Space only.
- **If Mirabase is unreachable or rejects the key**, subagents continue without reports and nothing is saved. You see a
  warning at your next prompt in Claude Code or Codex. In `claude -p` and `codex exec`, nothing is shown; run the check
  from step 3 there. The message to show next is kept in `~/.cache/mirabase`, without keys or reports.
- **Agent teams in Claude Code:** The same hooks cover teammates running in the lead's terminal. Teammates in split
  panes run in separate sessions, and these hooks do not save their reports.
- **Auto mode in Claude Code** can deliver a report through the `SubagentHandback` tool. The `PostToolUse` entry saves
  it.

## Tests

In this directory, `npm test` runs the hooks offline, as both programs call them. `npm run test:programs` starts the
real Claude Code and Codex with the scripted model, including in a terminal (needs `python3`). With `MIRABASE_API_URL` and
`MIRABASE_API_KEY` set, both use that engine and a new Space. Checked with Claude Code 2.1.317, Codex 0.166.0 and
engine 0.12.0.
