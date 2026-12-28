# Concurrent edits by two agents

Can both agents add a task without losing the other's work? The default run covers scenarios 1 and 4 from
[the discussion in #425](https://github.com/mirabase/mirabase/issues/425#issuecomment-8006267538).
They use the [file API](../../docs/api.md#several-agents-in-one-space) directly, with two scripted writers
sharing one starter key.

Start the [local starter and load its address and key](../README.md#before-you-start). From the repository
root, with Node.js 24.2 or later and Git, run:

```sh
node examples/concurrent-edits/run.mjs
```

Use the starter's own key, set by the commands linked above. In a Space created with 0.12.0 or later, an agent key
that overwrites a file without `If-Match` gets `428 precondition_required`, so scenario 1 reports an error.

The script uses only a loopback address. The default run creates or reuses the Space `ext:example-concurrent-edits` and
leaves two synthetic Markdown lists there for inspection. Each run has a fresh directory. The initial
writes use `If-None-Match: *` so a rerun cannot replace a previous list.

## What to look for

Both writers read the same version of a one-task list before either writes. A adds a review task and
B adds a link check. The order is fixed so no race depends on machine speed. Use `--seed 1` to let B
write first instead (even seeds start with A, odd seeds with B).

| Scenario | Steps after the reads | Check |
| --- | --- | --- |
| 1. Blind overwrite | Each writer replaces the file with its own edited copy. | Each accepted task must appear exactly once. A refusal can explain the absence of the refused task only. |
| 4. Retry | Each writer sends the ETag it read as `If-Match`. After a `412 precondition_failed`, the second writer reads the new version and appends its task once to that copy. | The refusal, fresh read and successful conditional retry must all occur. The initial task and both additions must each appear once. |

With the default seed, both plain PUTs can succeed while B's stale copy drops A's review task.
The version history retains A's copy, but the checker reports a **lost edit** in the final list.
With `If-Match`, B sees the conflict and can keep A's task when it retries.

| Scenario | Mode | Expected result | Lost tasks | Conflicts | Retries | Requests |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| 1 | plain PUT | lost edit | 1 | 0 | 0 | 6 |
| 4 | If-Match | recovered | 0 | 1 | 1 | 8 |

After a successful recovery, the script removes the first writer's task from an in-memory copy of
the final read. The self-test prints `PASS` only if the checker identifies that exact missing task.
It makes no requests and leaves the file and recorded steps intact. The JSON log includes the
removed task and verdict under `selfCheck`.

The expected loss in the plain run does not fail the command. A request error, duplicate task,
failed recovery or failed self-test sets a nonzero exit code. Both rows stay in the table.

## Compare all six scenarios

With the 0.12.0 starter and its own key, run:

```sh
node examples/concurrent-edits/run.mjs --compare --seed 0
```

This adds nine rows to the two above. It creates a fresh Space, `ext:example-concurrent-<run ID>`,
and leaves the files and review history there for inspection. For the proposal row the script creates
an agent with a ten-minute key scoped to that Space. Removing the agent in a `finally` block revokes
the key. Neither key goes into the log.

| Scenario | What changes | What to look for |
| --- | --- | --- |
| 2. Same deadline | A and B read Friday. A writes Monday, then B submits Tuesday from the old version. | A plain PUT records its `base_version_id`. History should link Tuesday to Monday and flag the stale base. With `If-Match`, B should get 412 and Monday should stand. |
| 3. Old plan | B moves the release to Monday between A's read and A's scheduling decision. | Both final files say Monday. Inspect the local `schedule` step. Acting from the cached version schedules Friday. A fresh read schedules Monday. No external calendar is used. |
| 5. Owner and date | A prepares an owner change. B changes the date on main before A's edit can land. | Compare the four ways to publish A's edit below. |
| 6. Separate files | Two branches start with the same file versions. Each changes one file before either merges. | After both merges, check each file against the version in its merge receipt and count its edit once. A refused merge must leave main intact. |

In scenario 5 the starting file, A's intended owner and B's date change are the same in every row.
B always uses a current ETag. Only how A publishes varies.

| Mode | Expected outcome on 0.12.0 | Requests |
| --- | --- | ---: |
| Plain PUT | A's stale copy restores Friday, losing the accepted Monday edit. | 6 |
| If-Match | A gets 412, rereads Monday and reapplies the owner change once. | 8 |
| Branch | A stages the change before B writes. Merging returns 409 `merge_conflict` for that file. | 8 |
| Proposal | A submits from a proposal-mode agent. Approval returns 409 `proposal_conflict` and the proposal is still open at review. | 12 |

The two refusals leave Monday in place and the owner unresolved. Include that difference in
any cost comparison. The proposal row counts all four requests to create the agent, set membership,
issue a key and remove the agent. The local scheduling decision in scenario 3 costs no HTTP request.
Odd seeds reverse the writer order in 1 and 4 and the merge order in 6. The other schedules stay fixed.
The cached decision and plain overwrites deliberately expose failures. Other lost edits, unexpected
responses or inconsistent versions fail the command. Later rows still run.

## Inspect a run

The table reports missing accepted edits, conflicts (412 or a merge or proposal conflict), retry attempts, HTTP
requests and elapsed wall time in milliseconds. Each row includes creation and the final verification
read. The shared Space setup is recorded separately. `llmTokens` is zero because the writers and checker
make no language model calls. It excludes background indexing by the engine.

The printed path under `.cache/concurrent-edits/` contains the run as JSON. It records the checkout's
HEAD, seed, Node version, starter origin, Space, file paths, actor, request bodies, preconditions, read
contents, versions, response codes and step timings. Inspect the last read alongside the accepted task
lines. File names, versions and timings vary between runs.

These are synthetic development cases with no held-out set. They do not measure how often real agents
lose edits. Follow [Measuring quality](../../docs/measuring.md) before publishing a comparison.

Run the offline checks, including a deliberately removed accepted task, without the starter:

```sh
node --test examples/concurrent-edits/run.test.mjs
```
