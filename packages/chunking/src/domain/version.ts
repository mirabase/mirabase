/**
 * The version of this chunker's output, read by the engine's processor registry
 * (`apps/mirabase-engine/src/processing/processor-registry.ts`) and written into every index run it takes part in.
 *
 * Bump `CHUNKER_VERSION` whenever the chunks or their ranges change for any input: a change of `CHUNKER_PARAMS`, of the
 * break rules, of the overlap or URL handling, of citation sections. The golden test (`tests/chunker-version.test.ts`)
 * pins the output of a fixture together with this number, so a changed output with an unchanged number fails there.
 * Versions written before the registry existed carried the literal "1" for the whole index stage; this starts at "2".
 */
export const CHUNKER_VERSION = "2"

/** The parameters of the paragraph chunker. Part of its identity: the registry hashes them into the run's config. */
export const CHUNKER_PARAMS = {
  /** Paragraphs are packed up to this many characters. */
  targetChars: 600,
  /** The tail carried from the previous chunk, in characters. */
  overlapChars: 80,
  /** A single paragraph longer than this is split. */
  hardMaxChars: 900,
  /** Separator used to join paragraphs. */
  join: "\n\n",
  /**
   * Break candidates in priority order: newline, sentence end, ellipsis, period, semicolon, comma. The first one found
   * in the second half of the window wins.
   */
  breaks: ["\n", "。", "！", "？", "…", ". ", "；", "; ", "，"],
} as const
