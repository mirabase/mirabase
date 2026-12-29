import { setTimeout as sleep } from "node:timers/promises";

// Use Node's bundled Undici (fetch). Never forward the key to a redirected request.
export function client(url, key, signal) {
  const base = new URL(url);
  if (base.username || base.password || base.search || base.hash || base.pathname !== "/" || !["http:", "https:"].includes(base.protocol)) {
    throw new Error("Use a Mirabase origin without a path or credentials.");
  }
  if (/(^|\.)mirabase\.io\.?$/i.test(base.hostname)) throw new Error("Use a dedicated self-hosted test deployment.");
  if (base.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)) {
    throw new Error("Use HTTPS for a remote test deployment.");
  }
  if (!key || !/^[!-~]+$/u.test(key)) throw new Error("Set a valid MIRABASE_API_KEY for the test deployment.");

  const throttles = {
    rate_limited: { count: 0, wait_ms: 0 },
    ingest_backlog: { count: 0, wait_ms: 0 },
  };
  async function request(path, options = {}) {
    for (;;) {
      const response = await fetch(base.origin + path, {
        ...options,
        headers: { authorization: `Bearer ${key}`, ...options.headers },
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      });
      const data = await response.json().catch(() => null);
      if (response.ok && response.status !== 202 && data !== null) return data;
      const code = data?.error?.code;
      if (response.status !== 429 || (code !== "rate_limited" && code !== "ingest_backlog")) {
        // Do not include request headers, file contents or the server's error body in a report.
        throw new Error(`${options.method ?? "GET"} HTTP ${response.status}`);
      }
      // Longer delays overflow Node's timer. The overall deadline will interrupt the wait first.
      const delay = Math.min(2_147_483_647, retryAfter(response.headers.get("retry-after"), code === "ingest_backlog" ? 30 : 1));
      throttles[code].count++;
      const start = performance.now();
      try {
        await sleep(delay, undefined, { signal });
      } finally {
        throttles[code].wait_ms += Math.round(performance.now() - start);
      }
    }
  }
  return { request, throttles };
}

export function retryAfter(header, fallback, now = Date.now()) {
  if (header === null) return fallback * 1000;
  if (/^\d+$/u.test(header)) return Number(header) * 1000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - now) : fallback * 1000;
}
