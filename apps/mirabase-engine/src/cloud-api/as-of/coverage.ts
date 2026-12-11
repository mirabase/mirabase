/**
 * What `as_of=T` means, and the one table that says how each layer answers it.
 *
 * > `as_of=T` returns, with today's permissions, the part of the Space's committed state at T that the caller can still
 * > read today. It is selection, not time travel.
 *
 * Each layer does one of four things, fixed here and reported on every response that took `as_of`
 * (`Mirabase-As-Of-Coverage`, and `as_of.coverage` where `as_of` is an object):
 *
 * - `version`: the version an entry had at T (a version read; no lower bound).
 * - `replay`: the state at T rebuilt from history (paths, trash state, memory status).
 * - `filter`: only what the present index still holds as it was at T. What changed since so that the index no longer
 *   holds it (an entry's later version, a memory closed since) is reported (`as_of.not_searchable`), not returned. A
 *   memory found through the index is read as it stood at T where history has it (its wording and status then, as the
 *   memory list reads it), so one reworded since under the same id comes back with its earlier wording.
 * - `omitted`: describes the present only, so it is left out at a moment.
 */

export const AS_OF_MODES = ["version", "replay", "filter", "omitted"] as const
export type AsOfMode = (typeof AS_OF_MODES)[number]

/**
 * The parts a read can touch. `files` is an entry's content (by id: `version`; by path and in the tree: `replay`);
 * `memories` the memory list and read; `passages` retrieval's passages; `memory_view`, `knowledge`, `changes`,
 * `standing` and `fresh` the context pack's sections that are not passages.
 */
export const AS_OF_LAYERS = ["files", "memories", "passages", "memory_view", "knowledge", "changes", "standing", "fresh"] as const
export type AsOfLayer = (typeof AS_OF_LAYERS)[number]

export type AsOfCoverage = Partial<Readonly<Record<AsOfLayer, AsOfMode>>>

/** What each route reports. The context pack's sections are those it reads without a moment. */
export const AS_OF_ROUTE_COVERAGE = {
  "files.by_id": { files: "version" },
  "files.by_path": { files: "replay" },
  tree: { files: "replay" },
  memories: { memories: "replay" },
  "retrieval.search": { passages: "filter", memories: "filter" },
  "retrieval.answer": { passages: "filter", memories: "filter" },
  "retrieval.context": {
    passages: "filter", memories: "filter", memory_view: "omitted", knowledge: "omitted", changes: "omitted", standing: "omitted", fresh: "omitted",
  },
} as const satisfies Readonly<Record<string, AsOfCoverage>>

export type AsOfRoute = keyof typeof AS_OF_ROUTE_COVERAGE

function ordered(coverage: AsOfCoverage): readonly (readonly [AsOfLayer, AsOfMode])[] {
  return AS_OF_LAYERS.flatMap((layer) => {
    const mode = coverage[layer]
    return mode === undefined ? [] : [[layer, mode] as const]
  })
}

/** `Mirabase-As-Of-Coverage`: `files=replay;memories=replay`, layers in the order of `AS_OF_LAYERS`. */
export function coverageHeader(coverage: AsOfCoverage): string {
  return ordered(coverage).map(([layer, mode]) => `${layer}=${mode}`).join(";")
}

/** The `coverage` field of an `as_of` object: the same layers, as a JSON object in the same order. */
export function coverageField(coverage: AsOfCoverage): Readonly<Record<string, AsOfMode>> {
  return Object.fromEntries(ordered(coverage))
}
