# Ingest benchmark

Measure file upload throughput, time from PUT to indexing, and the time the processing queue takes to drain.
Use Node 24 with its built-in Undici client and a **dedicated self-hosted test deployment**. Do not run a load
test on Mirabase Cloud or a production account. No external dataset, model key or extra npm package is needed.

## Run against the development stack

In a checkout with the [development prerequisites](../../CONTRIBUTING.md), put the following two lines in
the root `.env.dev` **before** starting `pnpm dev`. Preserve any other settings. The server reads this file
on startup. Setting the variables only in the benchmark shell does not change the engine's limits.

```dotenv
MIRABASE_DEVELOPER_WRITE_RPM=6000
MIRABASE_DEVELOPER_READ_RPM=60000
```

Start `pnpm dev` in one terminal. Wait for the initial TypeScript watch build to finish
(`.dev-stack/tsc.log` shows `Watching for file changes`) and the engine to be ready after any restart.
Keep the source unchanged during measurement. In another terminal at the repository root, run the following commands.

```sh
eval "$(bash scripts/dev/stack.sh env)"
MIRABASE_DEPLOYMENT="pnpm dev" MIRABASE_EMBEDDING=hash node benchmarks/perf/run.mjs ingest --size 1k
```

Use those labels only for a dev stack with hash embeddings. For another test deployment, set
`MIRABASE_API_URL` and `MIRABASE_API_KEY` in your environment. Use HTTPS outside localhost.
The key must be able to create, write to,
read and delete a Space. The runner creates a uniquely named Space and requests its removal when the run
ends. If interrupted, look for a leftover `perf-ingest-…` Space. Do not publish credentials.

For a run with the default per-key limits (120 writes and 1,200 reads per minute), remove the two overrides,
restart the test server and repeat the command. The report reads the actual limits from `GET /v2/limits`.
A capacity run and a rate-limited run answer different questions.

## Workload

- `--size` accepts `1k`, `10k`, `100k` or an integer from 1 to 100,000. Use `--size 10` for a smoke test.
- `--seed` defaults to 42. Each 100 files contain 79 Markdown notes, 20 conversations saved as Markdown
  transcripts and one CSV table. All use the same file PUT endpoint. The generator also yields a matching
  query and task for each document. This scenario does not run retrieval.
- `--concurrency` sets the number of upload workers and the separate pool of status readers (default 4 each).
- `--poll-ms` sets the pause between polling passes (default 250 ms).
- `--timeout-seconds` bounds the run including waits (default 1,800 seconds). Raise it for larger corpora
  or slower deployments.

## Read the result

The command prints a Markdown table and saves JSON in `benchmarks/perf/results/<run-id>.json`.
The commit and machine describe the client checkout and host. For a remote engine, also record the server
commit, configuration, CPU and memory when sharing the table. See [Measuring](../../docs/measuring.md).

- **Files/s** counts accepted file PUTs over the upload interval, including retries. Setup and cleanup are excluded.
- **PUT to observed indexed** starts just before the initial PUT and ends when
  `GET /v2/entries/{id}/processing` reports `knowledge_state: "indexed"` for the returned version.
  This is an upper bound. It includes client and network time, polling delays and time spent waiting for a
  reader. The number of status reads and both configured pools matter when comparing runs.
- **Queue drain** starts after uploads finish and ends when `GET /v2/spaces/{id}/processing` accounts for
  the accepted writes and no entries are queued, processing or still enriching.
- Latency percentiles use nearest rank. The file error rate counts files without a successful indexing
  observation. See `errors` in the JSON for the breakdown. HTTP 429 `ingest_backlog` and `rate_limited`
  responses are retried following `Retry-After` and reported separately. Wait time is summed across
  requests, so overlapping waits can exceed wall time.

Run the offline tests from the repository root with `node --test benchmarks/perf/*.test.mjs`.
