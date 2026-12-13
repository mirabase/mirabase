import { createHash } from "node:crypto"

export function hashBytes(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex")
}

/** The classification freshness predicate builds the same UTF-8 frame in SQL for the document text. */
export function frameHashPart(part: number | string): string {
  const value = String(part)
  return `${Buffer.byteLength(value, "utf8")}:${value};`
}

// Input is batched before it is fed to the digest. SHA-256 is streaming, so update(a).update(b) equals update(a+b);
// batching only reduces the number of calls. Do not change the frame format (`length:value;`): it prevents ambiguity,
// so ["a","b"] and ["ab",""] hash differently, and lineage-hash.test.ts pins golden values.
const HASH_FLUSH_BYTES = 8192

export function hashParts(parts: readonly (number | string)[]): string {
  const digest = createHash("sha256")
  let pending = ""
  for (const part of parts) {
    pending += frameHashPart(part)
    if (pending.length >= HASH_FLUSH_BYTES) {
      digest.update(pending)
      pending = ""
    }
  }
  if (pending.length > 0) digest.update(pending)
  return digest.digest("hex")
}
