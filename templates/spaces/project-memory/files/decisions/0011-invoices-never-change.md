# 11. An invoice never changes

Status: accepted on 2026-05-28

Once an invoice is sent, we never change it. A mistake is corrected with a credit note and, when needed, a new invoice.

In May we corrected two invoices of Old Dairy in place. The member had the old PDF, the bookkeeper had the new one, and
both had the number 2026-0412. It took them an afternoon to find out why the month did not add up.

- The table `invoices` has no route that updates an amount. Leave it that way.
- A credit note has its own number and names the invoice it corrects.
- An invoice that is still a draft can change freely. It gets its number when it is sent.
