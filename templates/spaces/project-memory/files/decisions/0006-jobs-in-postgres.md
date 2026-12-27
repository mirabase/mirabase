# 6. Background jobs live in PostgreSQL

Status: accepted on 2026-03-06. Replaces [decision 2](0002-redis-for-jobs.md)

We stopped using Redis for background jobs because a change to a booking and the mail about it could not be saved in one
transaction.

On 3 March Old Dairy moved a firing with eleven members in it. The database rolled the change back. The jobs were already
in Redis, so eleven people got a mail about a move that had not happened. Three of them came to the studio on the wrong
day.

Now a job is a row in the table `jobs`, written in the same transaction as the change it belongs to. No change, no mail.
The worker takes jobs with `SELECT ... FOR UPDATE SKIP LOCKED` and looks for new ones every two seconds.

What this asks of us:

- A job can run twice, when the worker stops between doing the work and saying so. Every job must be safe to repeat. Mails
  carry the job's id, and we do not send the same id again.
- We wrote retries ourselves: five tries, then the job waits for a person.

We looked at keeping Redis and adding an outbox table. That is this table plus Redis.

The busiest day so far had about 600 jobs. Look at this again when the oldest waiting job is often more than a minute old.
