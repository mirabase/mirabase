# Settings

One definition per environment variable, in `definitions.ts`: its type, default, allowed range, description, tier and what
an invalid value does. Everything else follows from it.

| File | What it does |
|---|---|
| `definitions.ts` | the definitions |
| `read.ts` | `readSetting(env, name)` returns the value in its type, or the default |
| `check.ts` | `reportSettings`, once at the start of the server: one error with every value it refuses, a warning for each other invalid value and each unknown `MIRABASE_*` name |
| `generated/known-names.ts` | the `MIRABASE_*` names the check knows, in two lists: those the engine reads, which alone are offered as a correction, and those of the Compose and Helm files, scripts, clients and tests |

`scripts/quality/env-reference.mjs` writes the settings' part of `docs/environment-variables.md` and `.env.example` from
the definitions, and the list of known names. A test fails when a committed file differs.

## Add a setting

1. Define it in `definitions.ts`.
2. Read it with `readSetting(env, "NAME")`, with the name written out where it is read.
3. When it is read through `engine.env`, add it to `CONFIG_KEYS` in `engine.ts`.
4. Run `pnpm env:reference`.

`onInvalid` decides what a wrong value does: `stop` refuses every start, `stop-when-used` (when omitted) refuses the start
of the feature that reads it, `ignore` uses the default. Keep the behaviour a variable has today when you move it here.

## What moves next

Most variables are still read where they are used and described in `docs/environment-variables.json`. The order, by how much
a silent mistake costs:

1. Speech and image recognition (`recognition/`, `MIRABASE_OCR_*`, `MIRABASE_ASR_*`): the other half of the model settings.
   Several fall back to a default on an invalid value without saying so.
2. The vector index and the object store (`search-projection/`, `object-store/`, `QDRANT_*`): connections and credentials.
3. Everything in `CONFIG_KEYS` (`engine.ts`). When all of them are definitions, a `runtime: true` field can replace the
   list, and a name can no longer be forgotten in it.
4. Limits and rates of the developer API (`MIRABASE_DEVELOPER_*`), about a quarter of all variables and nearly all plain
   integers.
5. Retrieval and context switches (`recall/`), then the job periods and retention times (`lifecycle/`, `jobs/`).
6. Hosted-only variables, plugins, the starter and the command-line tools.

Move one directory per change, with its entries in `docs/environment-variables.json`.

## Which model is used

`roleModel(role, env)` in `adapters/llm.ts` answers it: the primary endpoint of the role, a plugin, or nothing. Records,
keys and messages ask there. `adapters/role-model.test.ts` fails when other code reads an `LLM_*MODEL` variable.

One place is left. The key of saved distillation replies (`processing/stage-cache.ts`) reads the `LLM_*` names through
`engine.env`, which withholds them, so the key says `not_configured` whatever the model is, and a changed model can get
replies the previous one gave. Putting the model into the key makes every saved reply unusable once, unless the old key
is still accepted; `contract-tests/engine-env-reads.test.ts` lists the names as withheld on purpose. The choice
between a one-time loss and accepting the old key comes before the change.
