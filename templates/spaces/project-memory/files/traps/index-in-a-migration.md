# An index that locks the bookings

**What you see.** Either the release stops with `CREATE INDEX CONCURRENTLY cannot run inside a transaction block`, or it
works and nobody can book for a minute.

**Why.** A plain `CREATE INDEX` blocks writes to the table until it is done. `CREATE INDEX CONCURRENTLY` does not, but it
cannot run in a transaction, and our migration runner puts every file in one.

**What to do.** Put the index in a migration file of its own, and make its first line `-- no-transaction`.
The runner then leaves the transaction out.

If it fails halfway, an invalid index stays behind. Drop it before you try again:

```sql
DROP INDEX CONCURRENTLY IF EXISTS bookings_member_id_idx;
```

Seen on 2026-04-14: 70 seconds without bookings at noon.
