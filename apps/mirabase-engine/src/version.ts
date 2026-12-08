/** Kept in one module so every protocol surface reports the package release version. */
export const MIRABASE_ENGINE_VERSION = "0.11.0-rc.3" as const

/** REST contract negotiation is independent from the package release number. */
export const MIRABASE_CONTRACT_VERSION = "1.0" as const
export const MIRABASE_SUPPORTED_CONTRACT_VERSIONS = [MIRABASE_CONTRACT_VERSION] as const

/** MCP negotiates its own protocol version during initialize. */
export const MIRABASE_MCP_PROTOCOL_VERSION = "2024-11-05" as const

/**
 * MCP protocol versions the Developer API's `/mcp` (`cloud_developer`) accepts, newest first. `initialize` answers with
 * the version the client asked for when it is listed, otherwise with the first one. The `/mcp` of other deployment modes
 * does not negotiate: it always answers with the version above.
 */
export const MIRABASE_DEVELOPER_MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const

/**
 * SHA-256 of the hosted service's `/v1` contract, which this repository does not include. `/.well-known/mirabase`
 * reports it as `public_spec_sha256` and responses carry it in `Mirabase-Spec-SHA256`; the developer API is described
 * by the two documents below.
 */
export const MIRABASE_PUBLIC_SPEC_SHA256 =
  "dd3e24d0db3487b9e54f7adc7398135368670f6a62ab4cae12375b1f3bb7cc35" as const

/**
 * SHA-256 of the generated Developer API artifact (`schema/tsp-output/developer/openapi.yaml`), independent of the
 * digest above: every operation of the developer API, planned ones and optional features included. The console and
 * operator operations of the hosted service are not part of this repository. `npm --prefix schema run compile`
 * regenerates the artifact; update this literal by hand when it changes (the SDK code generators record the same
 * digest in their headers). `/.well-known/mirabase` reports it on `cloud_developer` only.
 */
export const MIRABASE_DEVELOPER_SPEC_SHA256 =
  "fa6afde75cb7130da31293fd3f0f0b2a80c01e766acdefc27785ca0d334179e8" as const

/**
 * SHA-256 of the public Developer API document (`schema/tsp-output/developer/openapi.public.yaml`), the bytes
 * `GET /v2/openapi.yaml` serves and its `ETag`. It is the artifact above without the operations this build does not
 * serve (`schema/scripts/developer-public-spec.mjs`, `schema/open-build.json`). Update it by hand together with the
 * digest above; `GET /v2/openapi.yaml` answers 503 while it does not match the file.
 */
export const MIRABASE_DEVELOPER_PUBLIC_SPEC_SHA256 =
  "8a657ef362d7b0efdc72cfc2f57adc9a1d3d80ff851546dd13926f287c5e2fe7" as const
