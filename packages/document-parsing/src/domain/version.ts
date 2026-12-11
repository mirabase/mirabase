/**
 * The version of the built-in parser's output, read by the engine's processor registry
 * (`apps/mirabase-engine/src/processing/processor-registry.ts`): written into every normalize run and used as the
 * default parser version of the reprocess fingerprint (`processing/fingerprint.ts`).
 *
 * Bump it whenever the stored document text or its metadata changes for any input: text decoding and cleaning, page
 * joining, title rules, OCR and speech assembly, and the engine-side parse rules that build on them. The golden test
 * (`tests/parser-version.test.ts`) pins the output of a fixture together with it. Lineage used the literal "1" before
 * the registry and the reprocess fingerprint used "2"; this starts at "3" so neither is mistaken for it.
 */
export const PARSER_VERSION = "3"
