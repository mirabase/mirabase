# Proposal for a Timneh handoff to a Mirabase Space

A release owner changes the launch date in a personal [Timneh](https://github.com/knotport-ai/timneh) note. Can a teammate's agent find the new date and cite the exact project file version without seeing the owner's other notes?

We propose a small joint walkthrough. Timneh users would see exactly what leaves their node. Mirabase users would see which decision a fresh agent can act on and where it came from. This is a request for feedback. The two projects have yet to test the handoff together.

## What we could build together

- **Mirabase contributors** can supply the synthetic example, a disposable Space, the retrieval checks and a short recording of the result.
- **Feedback requested from Timneh maintainers** — Is an owner-side `getEntry(id)` read the right way to preview one ordinary context entry? What should the owner see if the entry has been archived or access has ended?
- **Together**, review one successful handoff and one cancelled handoff. If both projects find the example useful, agree on where to publish it and how to credit the contributors. The walkthrough can live entirely in Mirabase.

The pilot uses two independently managed installations. One person reviews each transfer. It requires no background sync, new node features or shared credentials.

## The walkthrough

1. **Start with two synthetic notes.** On a test node, create an editable context entry containing `Quokka ships on Friday.` and a separate private note containing `PRIVATE-QUOKKA-7F3`. Give a project editor read and write access to an empty test Space. Give a separate agent [read access](../mcp.md#give-the-agent-its-own-key) only to that Space.
2. **Review one sentence.** On the owner's machine, use the [Timneh SDK](https://github.com/knotport-ai/timneh/tree/main/packages/sdk-js#read-and-write-entries) to read the selected entry by ID. Show the owner the current text, destination Space, path and audience. Explain that project readers with history access can see older versions. Ask for approval. Copy only the approved sentence. Keep the entry ID, prior versions, profile and other metadata on the owner's machine.
3. **Publish once.** Use the editor to [write the file](../walkthrough.md#2-write-a-file) at `/decisions/quokka.md` with `If-None-Match: *`. Keep the returned `version_id` locally. Verify that the first query below finds Friday.
4. **Change the date.** Edit the same Timneh entry to read `Quokka ships on Monday.` Preview it again and cancel. Verify that the file version is unchanged. Then repeat the preview and approve. Update the same file with `If-Match` set to the quoted first version ID. Stop on a conflict and review the change with the editor. Save the new `version_id`.
5. **Hand off.** Once the edited version is searchable, start a fresh agent session with just the reader key and the question below. Keep the old conversation, the owner's node and the editor's credentials out of this session.

For each query, replace `<space-id>` with the test Space ID and send this body to `POST /v2/retrieval/context`.

```json
{
  "task": "When does Quokka ship?",
  "space_ids": ["<space-id>"],
  "tier": "fast",
  "render": "compact",
  "budget_tokens": 500
}
```

## What counts as a pass

| Check | Expected observation |
| --- | --- |
| Recency and provenance | The final `rendered.text` contains Monday and omits Friday. Match the citation to `items[].citation_id`. That item's path and `version_id` must match the edited file and its write receipt. |
| Privacy | Inspect both outgoing writes and both packs locally. The private marker must be absent throughout. A reader outside the test Space must receive no project content. |
| Consent | Cancelling creates no version. Stop before copying if the entry is unavailable, has changed since review or can no longer be shared. |
| Budget | Record `tokens_used` for each compact pack and check it is at most 500. This measures the pack alone. |

The test measures retrieval of a versioned file. It makes no prediction about a model's answer or the timing of memory extraction. Withdrawing source access stops further transfers. The project manages its existing copy, version history and reader access separately. Retire the test keys and Space after the walkthrough.
