# Stripe sends an event twice, or in the wrong order

**What you see.** A member gets two receipts for one payment, or a paid invoice goes back to "waiting for payment".

**Why.** Stripe may deliver a webhook event more than once and does not promise the order. When our answer is slow, it
sends the event again.

**What to do.**

- Save the event's id in `stripe_events` first. The column is unique; when the insert finds it there, answer 200 and stop.
- Do not trust the state inside the event. Fetch the payment from Stripe and store what it says now.
- Answer quickly. The work itself is a job ([decision 6](../decisions/0006-jobs-in-postgres.md)).

Seen on 2026-05-06: nine members of Salt Lane got two receipts.
