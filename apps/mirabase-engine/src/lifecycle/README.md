# lifecycle

Deletion, purge, export and the retention sweeps. Layer: domain.

- **Entry points:** `purge.ts` and `purge-relational.ts` (purging an Entry and what was derived from it),
  `release-objects.ts` (originals in the object store), `export.ts`, and one `*-retention.ts` per retained table.
- **The hourly cleanup:** `change-event-retention.ts` lists the steps; `retention-run.ts` runs each one with its own
  time limit, error handling and metrics, so a new step goes through it (billing alone is not aborted at its limit: it
  goes on beside the next runs); `sweep-cursor.ts` keeps where a pass over all files or Spaces stopped, so that it goes
  on there after a restart.
- **Invariants:** a delete first writes a tombstone, which hides the Entry from every read at once; cleanup jobs then
  remove what was derived from it. Originals are kept until purge, so a restore does not need the client to upload
  again.
