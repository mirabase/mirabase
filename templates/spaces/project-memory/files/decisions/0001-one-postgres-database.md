# 1. One PostgreSQL database

Status: accepted on 2026-01-14

We keep everything in one PostgreSQL database, with a backup every night and one before each release.

Two people run this next to other work. One database means one backup, one thing to update, and one place to look when a
number is wrong.

We looked at SQLite. It would do for one studio. We did not take it, because the web process and the worker both write,
and because we wanted the database itself to refuse overlapping firings ([decision 3](0003-database-refuses-overlaps.md)).

Look at this again when one studio's data has to stay in another country.
