import { z } from "zod"

import { hashBytes } from "./lineage-hash.js"

/**
 * Canonical JSON hashing shared by the reprocess fingerprint (`fingerprint.ts`) and the processor registry
 * (`processor-registry.ts`). In its own module so the registry and the fingerprint do not import each other.
 */
type JsonValue = z.infer<ReturnType<typeof z.json>>

function canonicalJson(value: JsonValue): string {
  if (value === null) return "null"
  if (typeof value === "string") return `string:${value.length}:${value}`
  if (typeof value === "number") return `number:${String(value)}`
  if (typeof value === "boolean") return value ? "boolean:true" : "boolean:false"
  if (Array.isArray(value)) return `array:[${value.map(canonicalJson).join(",")}]`
  const fields: string[] = []
  for (const key of Object.keys(value).sort()) {
    const item = value[key]
    if (item === undefined) throw new TypeError(`JSON object field ${key} is undefined`)
    fields.push(`${key.length}:${key}=${canonicalJson(item)}`)
  }
  return `object:{${fields.join(",")}}`
}

export function hashJson(value: JsonValue): string {
  return hashBytes(canonicalJson(value))
}

export function hashFingerprintValue(value: unknown): string {
  return hashJson(z.json().parse(value))
}
