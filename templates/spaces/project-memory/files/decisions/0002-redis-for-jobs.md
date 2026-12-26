# 2. Redis for background jobs

Status: replaced by [decision 6](0006-jobs-in-postgres.md) on 2026-03-06

Mails and invoices run as background jobs in BullMQ, with Redis as the queue.

Joon had used it before, and it was working within an afternoon. It has retries, delays and a page that shows the queue.

We looked at a job table in PostgreSQL and thought we would write too much of it ourselves.
