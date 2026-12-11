/**
 * The version of this package's tokenization, read by the engine's processor registry
 * (`apps/mirabase-engine/src/processing/processor-registry.ts`) and written into every index run.
 *
 * Bump it whenever the tokens of a document or a query change for any input (`documentTokens`, `segmentForFts`,
 * `normalizeForMatch`, `chunkIndexText`, the stopwords): stored lexemes and `fts` columns were computed with the old
 * rules, and the stale-derivation query (`processing/stale-derivations.ts`) finds the versions to reindex by this number.
 * The golden test (`tests/tokenizer-version.test.ts`) pins the output of a fixture together with it. Versions written
 * before the registry existed recorded no tokenizer at all; this starts at "2".
 */
export const TOKENIZER_VERSION = "2"
