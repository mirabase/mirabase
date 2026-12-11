import { z } from "zod"

import { hashJson } from "./fingerprint-hash.js"
import { hashBytes, hashParts } from "./lineage-hash.js"
import { indexPipelineComponents, processorVersion, type ProcessorComponents } from "./processor-registry.js"

export { hashFingerprintValue } from "./fingerprint-hash.js"

const IdentifierSchema = z.string().trim().min(1).max(256)
const SecretKeyPattern = /(?:api[_-]?key|password|secret|token)/i

const ProcessorFingerprintSchema = z
  .object({
    prompt: z.string().max(1_000_000).optional(),
    schema: z.string().max(1_000_000).optional(),
    provider_id: IdentifierSchema.optional(),
    provider_version: IdentifierSchema.optional(),
    model_id: IdentifierSchema.optional(),
    config: z.record(z.string(), z.json()).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    for (const key of Object.keys(value.config ?? {})) {
      if (SecretKeyPattern.test(key)) {
        context.addIssue({
          code: "custom",
          message: "processor config must not contain secrets",
          path: ["config", key],
        })
      }
    }
  })

function timezoneIsValid(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value }).format(new Date(0))
    return true
  } catch (error) {
    if (error instanceof RangeError) return false
    throw error
  }
}

export const ReprocessRequestSchema = z
  .object({
    idempotency_key: IdentifierSchema,
    source_version_id: IdentifierSchema.optional(),
    normalize: ProcessorFingerprintSchema.optional(),
    index: ProcessorFingerprintSchema.optional(),
    correction: z.string().max(1_000_000).optional(),
    timezone: z.string().trim().min(1).max(128).refine(timezoneIsValid, "invalid IANA timezone").optional(),
  })
  .strict()

export type ReprocessRequest = z.infer<typeof ReprocessRequestSchema>

export const FINGERPRINT_COMPONENTS = [
  "source_bytes",
  "source_artifact",
  "normalize_prompt",
  "normalize_schema",
  "normalize_provider",
  "normalize_model",
  "normalize_config",
  "index_prompt",
  "index_schema",
  "index_provider",
  "index_model",
  "index_config",
  "correction",
  "timezone",
] as const

export type FingerprintComponent = (typeof FINGERPRINT_COMPONENTS)[number]
export type FingerprintComponentHashes = Readonly<Record<FingerprintComponent, string>>

const HashSchema = z.string().regex(/^[0-9a-f]{64}$/)
const FingerprintComponentHashesSchema = z
  .object({
    source_bytes: HashSchema,
    source_artifact: HashSchema,
    normalize_prompt: HashSchema,
    normalize_schema: HashSchema,
    normalize_provider: HashSchema,
    normalize_model: HashSchema,
    normalize_config: HashSchema,
    index_prompt: HashSchema,
    index_schema: HashSchema,
    index_provider: HashSchema,
    index_model: HashSchema,
    index_config: HashSchema,
    correction: HashSchema,
    timezone: HashSchema,
  })
  .strict()

export function parseFingerprintComponentHashes(value: unknown): FingerprintComponentHashes {
  return FingerprintComponentHashesSchema.parse(value)
}


type SourceFingerprint = {
  readonly bytesHash: string
  readonly artifactHash: string
}

export type ProcessingFingerprint = {
  readonly cacheKey: string
  readonly sourceHash: string
  readonly components: FingerprintComponentHashes
}

export function processingFingerprint(
  request: ReprocessRequest,
  source: SourceFingerprint,
  embedderModel: string,
  indexPipeline: ProcessorComponents = indexPipelineComponents(),
): ProcessingFingerprint {
  const normalize = request.normalize
  const index = request.index
  // The default versions come from the processor registry (`processor-registry.ts`), the same numbers the lineage of a
  // run records: when a package bumps its version (parser, chunker, tokenizer, locator), the cache key changes with it,
  // so a later reprocess redoes that stage and does not reuse an old result. It is used only when reprocess is called
  // and triggers no rerun by itself (`reprocess-stale` is the command that does). The index provider always carries the
  // built-in index pipeline (chunking, tokenization, locators): an external embedder does not replace them.
  const normalizeProvider = {
    id: normalize?.provider_id ?? "mirabase-parser",
    version: normalize?.provider_version ?? processorVersion("normalize"),
  }
  const indexProvider = {
    id: index?.provider_id ?? "mirabase-embedder",
    version: index?.provider_version ?? processorVersion("index"),
    pipeline: { ...indexPipeline },
  }
  const components: FingerprintComponentHashes = {
    source_bytes: source.bytesHash,
    source_artifact: source.artifactHash,
    normalize_prompt: hashBytes(normalize?.prompt ?? "normalize-prompt-v1"),
    normalize_schema: hashBytes(normalize?.schema ?? "document-schema-v1"),
    normalize_provider: hashJson(normalizeProvider),
    normalize_model: hashBytes(normalize?.model_id ?? "builtin-parser"),
    normalize_config: hashJson(normalize?.config ?? {}),
    index_prompt: hashBytes(index?.prompt ?? "embedding-prompt-v1"),
    index_schema: hashBytes(index?.schema ?? "embedding-schema-v1"),
    index_provider: hashJson(indexProvider),
    index_model: hashBytes(index?.model_id ?? embedderModel),
    index_config: hashJson(index?.config ?? {}),
    correction: hashBytes(request.correction ?? ""),
    timezone: hashBytes(request.timezone ?? "UTC"),
  }
  return {
    cacheKey: hashParts(["processing-fingerprint-v1", ...FINGERPRINT_COMPONENTS.map((key) => components[key])]),
    sourceHash: source.bytesHash,
    components,
  }
}

export function reprocessRequestHash(request: ReprocessRequest): string {
  return hashParts([
    "reprocess-options-v1",
    request.source_version_id ?? "",
    request.normalize?.prompt ?? "",
    request.normalize?.schema ?? "",
    request.normalize?.provider_id ?? "",
    request.normalize?.provider_version ?? "",
    request.normalize?.model_id ?? "",
    hashJson(request.normalize?.config ?? {}),
    request.index?.prompt ?? "",
    request.index?.schema ?? "",
    request.index?.provider_id ?? "",
    request.index?.provider_version ?? "",
    request.index?.model_id ?? "",
    hashJson(request.index?.config ?? {}),
    request.correction ?? "",
    request.timezone ?? "",
  ])
}
