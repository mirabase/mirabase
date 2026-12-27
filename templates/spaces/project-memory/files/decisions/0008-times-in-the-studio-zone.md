# 8. Times are shown in the studio's time zone

Status: accepted on 2026-04-09

We store every moment as `timestamptz`, add hours to that moment, and turn it into the studio's local time last, when it
is shown.

On Saturday 28 March a firing started at 10:00 and needed 24 hours. That night the clocks went forward. We had added 24 to
the local hour, so the page said the kiln could be opened on Sunday at 10:00. It was ready at 11:00. The member who
opened it found it at 140 °C, and two glazed bowls cracked.

- A studio has a time zone with a name, such as `Europe/Brussels`. Never store an offset such as `+01:00`: it changes twice
  a year.
- How long a firing takes is a number of minutes.
- "18:00 on the day before" is a local time. Compute it in the studio's zone, then store the moment.

All of this happens in `src/time/studio-time.ts`. The clocks go back on 25 October 2026; there is a test for that night.
