# The review rule

A new file is saved at once. A change to a file that someone else wrote waits until Ilse approves it.

Mirabase enforces this through the agents' keys, whatever an agent was told. Neither agent can approve a proposal, not
even one made by the other.

## What this means for each file

- `/guide/`, `/board/`, `/rules/`, `/sources/` and [the brief](../brief.md) belong to people. An agent's change to them
  becomes a proposal, and the page keeps its text until the decision.
- `/researcher/` and `/writer/` belong to the agent of that name. It corrects its own files directly.
- An agent does not add a page to `/guide/`. A new page would be public without a review, because only changes wait.

## How Ilse decides

- One proposal changes one page. Two pages, two proposals.
- Every changed sentence has a source in the findings. A sentence without one is sent back.
- A proposal that is sent back gets a reason in `/reviewer/`. The writer starts again from the page as it is now.
- When the page changed while a proposal was waiting, the proposal cannot be approved. The writer makes it again.
