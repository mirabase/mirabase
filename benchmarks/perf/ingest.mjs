import { setTimeout as sleep } from "node:timers/promises";
import { corpus } from "./corpus.mjs";

// Nearest rank. An empty sample has no latency.
export function latencies(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const rank = (p) => sorted.length === 0 ? null : Number(sorted[Math.ceil(sorted.length * p / 100) - 1].toFixed(2));
  return { count: sorted.length, p50: rank(50), p95: rank(95), p99: rank(99) };
}

async function pool(iterator, concurrency, visit) {
  async function worker() {
    for (let next = iterator.next(); !next.done; next = iterator.next()) await visit(next.value);
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
}

export async function ingest(request, space, { size, seed, concurrency, pollMs }, signal) {
  const root = `/v2/spaces/${encodeURIComponent(space)}`;
  const pending = new Set();
  const puts = [];
  const indexed = [];
  const errors = {};
  let checks = 0;
  let bytes = 0;
  let writesDone = false;
  const start = performance.now();

  function failed(reason) {
    errors[reason] = (errors[reason] ?? 0) + 1;
  }

  async function write(file) {
    const sent = performance.now();
    try {
      const result = await request(`${root}/files?path=${encodeURIComponent(file.path)}`, {
        method: "PUT",
        headers: { "content-type": file.contentType, "if-none-match": "*" },
        body: file.body,
      });
      if (!result.entry?.id || !result.version_id) return failed("invalid PUT receipt");
      bytes += Buffer.byteLength(file.body);
      puts.push(performance.now() - sent);
      pending.add({ id: result.entry.id, version: result.version_id, sent });
    } catch (error) {
      signal.throwIfAborted();
      failed(error.message);
    }
  }

  async function check(entry) {
    checks++;
    try {
      const result = await request(`/v2/entries/${encodeURIComponent(entry.id)}/processing`);
      if (result.version_id !== entry.version) failed("unexpected version");
      else if (result.knowledge_state === "indexed") indexed.push(performance.now() - entry.sent);
      else if (result.knowledge_state === "failed" || result.status === "discarded") failed("indexing failed");
      else return; // "searchable" entries may still be enriching.
    } catch (error) {
      signal.throwIfAborted();
      failed(error.message);
    }
    pending.delete(entry);
  }

  // Poll a snapshot per pass. New PUTs never wait for indexing, and a slow entry cannot block the next one.
  async function observe() {
    while (!writesDone || pending.size > 0) {
      await sleep(pollMs, undefined, { signal });
      await pool([...pending].values(), concurrency, check);
    }
  }

  // Observe the Space independently, so the cost of the final per-entry checks is not added to drain time.
  async function uploadAndDrain() {
    await pool(corpus(size, seed), concurrency, write);
    writesDone = true;
    const end = performance.now();
    for (;;) {
      const { counts } = await request(`${root}/processing`);
      if (counts.queued + counts.processing + counts.searchable === 0 && counts.ready + counts.failed >= puts.length) {
        return { counts, upload_ms: end - start, drain_ms: performance.now() - end };
      }
      await sleep(pollMs, undefined, { signal });
    }
  }

  const [timing] = await Promise.all([uploadAndDrain(), observe()]);
  return {
    uploaded: puts.length, indexed: indexed.length, bytes, entry_checks: checks,
    files_per_second: Number((1000 * puts.length / timing.upload_ms).toFixed(2)),
    upload_ms: Math.round(timing.upload_ms), drain_ms: Math.round(timing.drain_ms), counts: timing.counts,
    put_ms: latencies(puts), time_to_indexed_ms: latencies(indexed),
    errors, error_rate: (size - indexed.length) / size,
  };
}
