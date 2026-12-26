# The kiln tablet has a browser from 2018

**What you see.** A page works on your computer and is dead on the tablet at Old Dairy: no error, the buttons do nothing.

**Why.** The tablet stopped at iOS 12. Its Safari does not know `?.` or `??`, and one such character stops the whole
script. It also has no `<dialog>` and no `Array.prototype.at`.

**What to do.**

- Scripts for pages go through `npm run build`, which translates the syntax for Safari 12. Never put a script straight into
  a page template: nothing translates it.
- The build does not add missing functions. Use `list[list.length - 1]`, and a plain page in place of a `<dialog>`.
- `npm run check:tablet` finds most of it. Joon still tries each page on the tablet.

Seen on 2026-03-19 and again on 2026-05-21, both times with a script inside a template.
