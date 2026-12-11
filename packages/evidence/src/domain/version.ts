/**
 * The version of the chunk locators this package computes (`chunkLocatorSets`, `chunkLocatorColumns`), read by the
 * engine's processor registry (`apps/mirabase-engine/src/processing/processor-registry.ts`) and written into every
 * index run.
 *
 * Bump it whenever a locator computed for a chunk changes for any input: page, region, timeline, heading path or the
 * byte ranges. The golden test (`tests/locator-version.test.ts`) pins the output of a fixture together with it.
 * Versions written before the registry existed recorded no locator version; this starts at "2".
 */
export const LOCATOR_VERSION = "2"
