# Architecture

One Node.js 24 process serves the pages and the API. A second process from the same code, the worker, runs the
background jobs. Both talk to one PostgreSQL 17 database. There is nothing else to run.

```text
browser or kiln tablet -> web (Fastify, HTML from the server) -> PostgreSQL
                                                                    ^
                          worker (mails, invoices, offers) ---------+
```

| Folder | What is in it |
|---|---|
| `src/web/` | Routes and page templates |
| `src/booking/` | Firings, bookings, the waiting list |
| `src/billing/` | Fees, invoices, credit notes, Stripe |
| `src/jobs/` | The job table and the worker ([decision 6](decisions/0006-jobs-in-postgres.md)) |
| `src/time/studio-time.ts` | The only file that turns a time into a studio's local time ([decision 8](decisions/0008-times-in-the-studio-zone.md)) |
| `src/db/money.ts` | `toCents()`, for amounts that come from SQL |
| `migrations/` | Numbered SQL files, run in order at the start of a release |

A booking takes a number of half shelves in one firing. The database refuses two firings in one kiln at the same time
([decision 3](decisions/0003-database-refuses-overlaps.md)); the code only turns that refusal into a readable message.

The kiln tablet at Old Dairy shows the same pages as every other browser. It is old, so read
[the trap about it](traps/kiln-tablet-is-old.md) before you use a new browser feature.
