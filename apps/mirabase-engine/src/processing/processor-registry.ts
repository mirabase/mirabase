import { CHUNKER_PARAMS, CHUNKER_VERSION } from "@mirabase/chunking"
import { PARSER_VERSION } from "@mirabase/document-parsing"
import { LOCATOR_VERSION } from "@mirabase/evidence"
import { TOKENIZER_VERSION } from "@mirabase/lexical"

import { hashFingerprintValue } from "./fingerprint-hash.js"
import type { ProcessorIdentity } from "./lineage-types.js"

/**
 * The one registry of processor versions.
 *
 * Every processing run records the versions of the components that produced its output: `processing_runs.
 * processor_version` (the main processor), `config_hash` (a hash of the component table) and, from core migration
 * `x6-lineage` on, `processor_components` (the table itself, readable). The reprocess fingerprint takes its default
 * provider versions from here too (`fingerprint.ts`), so a lineage row and a cache key can no longer disagree about
 * which parser ran.
 *
 * The versions live in the packages that own the code (`CHUNKER_VERSION` in `@mirabase/chunking`, `TOKENIZER_VERSION`
 * in `@mirabase/lexical`, `PARSER_VERSION` in `@mirabase/document-parsing`, `LOCATOR_VERSION` in `@mirabase/evidence`);
 * each package pins its output to its version with a golden test. The engine-only contracts below are versioned here.
 * Whoever changes an output bumps its version; `processing/stale-derivations.ts` then lists the versions processed
 * with an older one, and `reprocess-stale` reprocesses them. No dated backfill marker is needed for such a change.
 *
 * Literal versions at the call sites of `beginRun` are not allowed (`processor-registry.test.ts` scans for them).
 */

/**
 * The engine-side embedding contract: which text is embedded (`chunkIndexText`) and how vectors are checked. Before the
 * registry every run recorded the literal "1"; this starts at "2".
 */
export const EMBEDDER_CONTRACT_VERSION = "2"
/** The publication contract (`ingest/stage-publish.ts`). */
export const PUBLISHER_VERSION = "2"
/** The snapshot contract (`processing/url-snapshot.ts`). */
export const SNAPSHOTTER_VERSION = "2"
/** The capture schema (`processing/lineage-stage.ts`). */
export const CAPTURE_VERSION = "2"
/** The engine-side table chunking (`tables/chunks.ts`) and native note sections (`ingest/native-note-sections.ts`). */
export const STRUCTURED_CHUNKER_VERSION = "1"

/** A component table: names to versions (or, for `dimensions`, a number). Stored as `processor_components`. */
export type ProcessorComponents = Readonly<Record<string, string | number>>

export type RegisteredStage = "capture" | "normalize" | "index" | "reembed" | "snapshot" | "publish"

/** What the index stage needs to know about the embedder. */
export type EmbedderShape = { readonly model: string; readonly dimensions: number }

/** The processor name written for each stage; unchanged from the literals it replaces. */
const NAMES: Readonly<Record<RegisteredStage, string>> = {
  capture: "mirabase-capture",
  normalize: "mirabase-parser",
  index: "mirabase-embedder",
  reembed: "mirabase-reembed",
  snapshot: "mirabase-snapshotter",
  publish: "mirabase-publisher",
}

/** Hash of the chunker's parameters; part of the chunker's identity next to its version. */
export const CHUNKER_PARAMS_HASH = hashFingerprintValue(CHUNKER_PARAMS)

/** The components of the normalize stage: the built-in parser. */
export function normalizeComponents(): ProcessorComponents {
  return { parser: PARSER_VERSION }
}

/**
 * The components of the index stage that do not depend on the embedder: how the text is cut, tokenized and located.
 * The reprocess fingerprint folds these into its index provider (`fingerprint.ts`).
 */
export function indexPipelineComponents(): ProcessorComponents {
  return {
    chunker: CHUNKER_VERSION,
    chunker_params: CHUNKER_PARAMS_HASH,
    structured_chunker: STRUCTURED_CHUNKER_VERSION,
    tokenizer: TOKENIZER_VERSION,
    locator: LOCATOR_VERSION,
    embedder_contract: EMBEDDER_CONTRACT_VERSION,
  }
}

export function processorComponents(stage: RegisteredStage, embedder?: EmbedderShape): ProcessorComponents {
  switch (stage) {
    case "capture":
      return { capture: CAPTURE_VERSION }
    case "normalize":
      return normalizeComponents()
    case "index":
      return { ...indexPipelineComponents(), ...(embedder === undefined ? {} : { dimensions: embedder.dimensions }) }
    case "reembed":
      return { embedder_contract: EMBEDDER_CONTRACT_VERSION, ...(embedder === undefined ? {} : { dimensions: embedder.dimensions }) }
    case "snapshot":
      return { snapshotter: SNAPSHOTTER_VERSION }
    case "publish":
      return { publisher: PUBLISHER_VERSION }
  }
}

/** The main processor version of a stage: what `processing_runs.processor_version` records. */
export function processorVersion(stage: RegisteredStage): string {
  switch (stage) {
    case "capture":
      return CAPTURE_VERSION
    case "normalize":
      return PARSER_VERSION
    case "index":
    case "reembed":
      return EMBEDDER_CONTRACT_VERSION
    case "snapshot":
      return SNAPSHOTTER_VERSION
    case "publish":
      return PUBLISHER_VERSION
  }
}

/**
 * The identity a run of this stage records. `configHash` is the hash of the component table (canonical JSON, the same
 * hash the reprocess fingerprint uses), so two runs with equal components have equal config hashes.
 */
export function processorIdentity(stage: RegisteredStage, embedder?: EmbedderShape): ProcessorIdentity {
  const components = processorComponents(stage, embedder)
  return {
    name: NAMES[stage],
    version: processorVersion(stage),
    ...(embedder === undefined || (stage !== "index" && stage !== "reembed") ? {} : { modelId: embedder.model }),
    configHash: hashFingerprintValue(components),
    components,
  }
}

/** The stage whose processor wrote a run, by the processor name the registry gives it; undefined for other writers. */
export function registeredStageOf(processorName: string): RegisteredStage | undefined {
  return REGISTERED_STAGES.find((stage) => NAMES[stage] === processorName)
}

export const REGISTERED_STAGES: readonly RegisteredStage[] = ["capture", "normalize", "index", "reembed", "snapshot", "publish"]
