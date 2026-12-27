# A sum from the database comes back as text

**What you see.** An invoice total such as 1,200,300 cents where 1,500 was expected. The digits of two numbers stand next
to each other.

**Why.** `SUM()` over an `integer` column is a `bigint` in PostgreSQL. The `pg` driver returns a `bigint` as a string,
because it may not fit into a JavaScript number. `"1200" + 300` is `"1200300"`.

**What to do.** Pass every amount that comes from SQL through `toCents()` in `src/db/money.ts`. It returns a number, and
throws when the value is not a whole number that is safe in JavaScript.

`COUNT(*)` is a `bigint` too, so the same happens with counts.

Seen on 2026-02-24 in a draft invoice. No member received it.
