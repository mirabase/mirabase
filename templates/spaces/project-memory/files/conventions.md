# Conventions

Changed last on 2026-06-04.

## Code

- Amounts are whole cents in an `integer` column. No floating point, no `numeric`.
- Times are `timestamptz` in the database. Only `src/time/studio-time.ts` turns them into local time.
- We say *firing*, *booking* and *half shelf* in code, pages and mails. Not *session*, *slot* or *unit*.
- A new dependency needs a decision. Two so far were refused because forty lines of our own did the job.
- Every text a member reads exists in English and Dutch, as a whole sentence in `src/text/`. Never build a sentence from
  parts: the word order differs.

## Tests

- `npm test` runs everything in about 40 seconds. It needs the test database: `npm run db:test` starts it.
- The tests run with `TZ=Pacific/Auckland` on purpose. Code that uses the computer's own time zone by mistake then fails
  here and not at a studio.
- A bug gets a failing test first. Name the test after what the member saw.

## Changes

- One change per pull request, under 400 lines where possible. The title says what a member or a studio notices.
- Migrations only go forward. To undo one, write the next one.
- Ask Nele before anything that mails members, changes a price, or drops a column.
- Joon reviews every page on the kiln tablet before it goes live.
