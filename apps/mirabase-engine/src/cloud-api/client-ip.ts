import { timingSafeEqual } from "node:crypto"
import { BlockList, isIP } from "node:net"

import { isCloudflareAddress } from "./edge-ranges.js"
import { EDGE_SECRET_HEADER, type TrustedProxy } from "../developer-api/trusted-proxy.js"

/**
 * Returns the client address from `X-Forwarded-For`. The leftmost values are client-supplied, so only the segment
 * appended by a trusted proxy counts: the `hops`-th from the right (1 behind a load balancer, plus one per additional
 * trusted proxy; `MIRABASE_CLIENT_IP_HOPS`). A missing header, too few segments or a value that is not an IP address
 * all map to the single `unknown` bucket. That is stricter (they share one allowance) and never falls back to a
 * client-supplied value.
 */
export function clientIpOf(forwardedFor: string | undefined, hops: number): string {
  const parts = forwardedFor?.split(",").map((part) => part.trim()).filter((part) => part !== "") ?? []
  const candidate = hops >= 1 && hops <= parts.length ? parts.at(-hops) : undefined
  return candidate !== undefined && isIP(candidate) !== 0 ? candidate : UNKNOWN_CLIENT_IP
}

export const UNKNOWN_CLIENT_IP = "unknown"

/**
 * Subrequests from Cloudflare Workers (cross-zone `fetch`) arrive with this fixed `CF-Connecting-IP`. The real source
 * is only in the `CF-Worker` header (the originating zone, which the Worker cannot change). Keyed by address, all
 * agents running on Workers would share one bucket.
 */
export const CLOUDFLARE_WORKER_SUBREQUEST_IP = "2a06:98c0:3600::103"
// Compared as an address, not as a string, so expanded and upper-case forms (`2A06:98C0:3600:0:0:0:0:103`) match.
const WORKER_SUBREQUEST = new BlockList()
WORKER_SUBREQUEST.addAddress(CLOUDFLARE_WORKER_SUBREQUEST_IP, "ipv6")

/** Prefix of the key that `requestClientIp` returns for Workers subrequests. */
export const WORKER_KEY_PREFIX = "cf-worker:"
export function isWorkerKey(key: string): boolean {
  return key.startsWith(WORKER_KEY_PREFIX)
}
/**
 * Checks for a zone name such as `example.com`: lower-case letters, digits, hyphens and dots, at least two labels, none
 * empty. Used only as a counter key, never resolved.
 */
function isZoneName(value: string): boolean {
  if (value.length > 253 || !/^[a-z0-9.-]+$/u.test(value)) return false
  const labels = value.split(".")
  return labels.length >= 2 && labels.every((label) => label.length >= 1 && label.length <= 63 && !label.startsWith("-") && !label.endsWith("-"))
}

/**
 * Returns the client address used as a counter key, according to the trusted-proxy configuration
 * (`developer-api/trusted-proxy.ts`):
 * - If the peer seen by the load balancer (`clientIpOf`) is not Cloudflare, `edge` is `off`, or the peer is Cloudflare
 *   without the correct zone secret header: the peer itself. A Worker of another account connecting straight to the
 *   origin is counted by its own egress address and not merged into one bucket.
 * - If the peer is Cloudflare with the secret header (constant-time comparison against the current and the previous
 *   secret): `CF-Connecting-IP`; `cf-worker:<zone>` when that is the Workers subrequest address; `unknown` when it is
 *   not an IP address.
 *
 * Never reads the leftmost `X-Forwarded-For` value, `X-Real-IP`, `X-Forwarded-Host` or `X-Forwarded-Proto`. The result
 * may not be an IP address (`unknown`, `cf-worker:…`); check before passing it where only an IP is accepted (Turnstile
 * `remoteip`).
 */
export function requestClientIp(header: (name: string) => string | undefined, trust: TrustedProxy): string {
  const peer = clientIpOf(header("x-forwarded-for"), trust.hops)
  if (!cameThroughTrustedEdge(header, trust, peer)) return peer
  const connecting = header("cf-connecting-ip")?.trim()
  if (connecting === undefined || isIP(connecting) === 0) return UNKNOWN_CLIENT_IP
  if (isIP(connecting) === 6 && WORKER_SUBREQUEST.check(connecting, "ipv6")) {
    const zone = header("cf-worker")?.trim().toLowerCase()
    return zone !== undefined && isZoneName(zone) ? `${WORKER_KEY_PREFIX}${zone}` : UNKNOWN_CLIENT_IP
  }
  return connecting
}

/**
 * The one rule for believing a header the edge sets (`CF-Connecting-IP`, `CF-IPCountry`): the edge is configured, the
 * peer the load balancer saw is a Cloudflare address, and the request carries the zone's secret header. Anything else
 * (a direct request to the origin, a Worker of another account, a DNS-only alias) can set those headers freely.
 */
function cameThroughTrustedEdge(header: (name: string) => string | undefined, trust: TrustedProxy, peer: string): boolean {
  if (trust.edge !== "cloudflare" || peer === UNKNOWN_CLIENT_IP || !isCloudflareAddress(peer)) return false
  return edgeSecretMatches(header(EDGE_SECRET_HEADER), trust.edgeSecrets ?? [])
}

/** Values the edge sends in the country header that are not countries: unknown, and its code for the Tor network. */
const NOT_A_COUNTRY: ReadonlySet<string> = new Set(["XX", "T1"])

/** A two-letter country code, upper case, or `undefined` for anything else. */
export function countryCodeOf(value: string | undefined): string | undefined {
  const code = value?.trim().toUpperCase()
  return code !== undefined && /^[A-Z]{2}$/u.test(code) && !NOT_A_COUNTRY.has(code) ? code : undefined
}

/**
 * The client's country as the trusted edge reports it (`CF-IPCountry`), by the same rule as `requestClientIp`: the
 * header counts only on a request that came through the deployment's own Cloudflare zone, so a client cannot supply
 * it. `undefined` when the edge is off, the request did not come through it, the header is missing or not a country,
 * or the request is a Workers subrequest (the country would be the Worker's, not a person's).
 *
 * The address is not looked at beyond that rule and nothing here keeps it.
 */
export function requestClientCountry(header: (name: string) => string | undefined, trust: TrustedProxy): string | undefined {
  const peer = clientIpOf(header("x-forwarded-for"), trust.hops)
  if (!cameThroughTrustedEdge(header, trust, peer)) return undefined
  const connecting = header("cf-connecting-ip")?.trim()
  if (connecting === undefined || isIP(connecting) === 0) return undefined
  if (isIP(connecting) === 6 && WORKER_SUBREQUEST.check(connecting, "ipv6")) return undefined
  return countryCodeOf(header("cf-ipcountry"))
}

function edgeSecretMatches(supplied: string | undefined, accepted: readonly string[]): boolean {
  if (supplied === undefined) return false
  const a = Buffer.from(supplied, "utf8")
  let matched = false
  for (const expected of accepted) {
    const b = Buffer.from(expected, "utf8")
    // Every candidate is compared; there is no early return on the first match.
    if (expected !== "" && a.length === b.length && timingSafeEqual(a, b)) matched = true
  }
  return matched
}
