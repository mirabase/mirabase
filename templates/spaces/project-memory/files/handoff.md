# Hand-off

Wednesday 2026-06-17, 17:20. Written by Codex at the end of a session with Joon, for whoever goes on.

**Where it stopped.** The last session stopped in the job that ends an offer on the waiting list.
One test fails, and the reason is known.

- Branch `waiting-list`, last commit `Offer the place when a booking is cancelled`. Nothing is uncommitted.
- The failing test is `src/booking/offer-expiry.test.ts`, "an offer ends at loading time when less than three hours are
  left". It expects `2026-06-18T16:00:00Z` and gets `2026-06-18T17:10:00Z`.
- The code adds three hours to the time of the offer and never looks at loading time.

**Do this first.** In `src/booking/offers.ts`, end the offer at the earlier of two times: three hours after it was made,
or `loadingTime(firing)` from `src/time/studio-time.ts`. The test then passes without other changes.

**Then.**

1. When an offer ends, offer the place to the next member in the same transaction that ends the old one.
2. Write the mail "Your place is still free until ..." in English and Dutch.
3. Ask Joon to look at the page on the kiln tablet.

**Leave alone.** Offers during the night: Nele has not decided. The list is in [progress.md](progress.md).

**Tried and dropped.** One timer per offer in the worker's memory. A restart of the worker lost all of them. The end of
an offer is a row in the job table, like every other job ([decision 6](decisions/0006-jobs-in-postgres.md)).
