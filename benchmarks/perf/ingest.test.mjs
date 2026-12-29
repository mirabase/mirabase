import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { client, retryAfter } from "./client.mjs";
import { ingest, latencies } from "./ingest.mjs";
import { benchmark, markdown, settings } from "./run.mjs";

test("nearest-rank latencies include the slowest small sample and do not reorder input", () => {
  const ms = Array.from({ length: 100 }, (_, i) => 100 - i);
  assert.deepEqual(latencies(ms), { count: 100, p50: 50, p95: 95, p99: 99 });
  assert.equal(ms[0], 100);
  assert.equal(latencies([2, 3, 1]).p95, 3);
  assert.equal(latencies([]).p50, null);
});

test("validate the workload and destination before making any requests", () => {
  const options = (size) => settings(["ingest", "--size", size]);
  assert.equal(options("1k").size, 1000);
  assert.equal(options("10k").size, 10000);
  assert.equal(options("100k").size, 100000);
  for (const size of ["-1", "0", "1.5k", "100001"]) assert.throws(() => options(size));
  assert.throws(() => settings(["ingest", "--concurrency", "0"]));
  assert.throws(() => client("https://api.mirabase.io", "test"), /self-hosted/u);
  assert.throws(() => client("http://example.org", "test"), /HTTPS/u);
  assert.throws(() => client("http://localhost", "test\nkey"), { message: "Set a valid MIRABASE_API_KEY for the test deployment." });
  assert.throws(() => client("http://127.0.0.1:4379", ""), /MIRABASE_API_KEY/u);
});

test("Retry-After takes precedence over the fallback", () => {
  assert.equal(retryAfter("2", 30), 2000);
  assert.equal(retryAfter("Thu, 01 Jan 1970 00:00:03 GMT", 1, 1000), 2000);
  assert.equal(retryAfter(null, 30), 30000);
  assert.equal(retryAfter("invalid", 1), 1000);
});

test("walk a real HTTP exchange, count both kinds of 429, and wait for indexing and queue drain", async (t) => {
  const files = [];
  const checks = new Map();
  let spaceName;
  let cleaned;
  let spacesPolled = 0;
  let attempts = 0;
  const server = createServer(async (req, res) => {
    const reply = (data, status = 200) => {
      res.writeHead(status, { "content-type": "application/json", "retry-after": "0" });
      res.end(JSON.stringify(data));
    };
    let body = "";
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, "http://localhost");
    if (req.headers.authorization !== "Bearer test-only-key") return reply({}, 401);
    if (url.pathname === "/.well-known/mirabase") return reply({ service_version: "test-version" });
    if (url.pathname === "/v2/limits") return reply({ data: [{ name: "requests_per_minute_write", value: 6000 }] });
    if (url.pathname === "/v2/spaces" && req.method === "POST") {
      spaceName = JSON.parse(body).name;
      return reply({ name: spaceName, id: "temp", is_default: false }, 201);
    }
    if (url.pathname === "/v2/spaces/temp/files" && req.method === "PUT") {
      if (req.headers["if-none-match"] !== "*") return reply({}, 400);
      attempts++;
      if (attempts <= 2) return reply({ error: { code: attempts === 1 ? "ingest_backlog" : "rate_limited" } }, 429);
      const id = String(files.push({ path: url.searchParams.get("path"), type: req.headers["content-type"], body }));
      return reply({ entry: { id }, version_id: "v" + id }, 201);
    }
    const id = /^\/v2\/entries\/(\d+)\/processing$/u.exec(url.pathname)?.[1];
    if (id) {
      checks.set(id, (checks.get(id) ?? 0) + 1);
      return reply({ version_id: "v" + id, knowledge_state: checks.get(id) > 1 ? "indexed" : "searchable" });
    }
    if (url.pathname === "/v2/spaces/temp/processing") {
      const pending = ++spacesPolled === 1 ? 1 : 0;
      return reply({ counts: { queued: 0, processing: 0, searchable: pending, ready: files.length - pending, failed: 0 } });
    }
    if (url.pathname === "/v2/spaces/temp" && req.method === "DELETE") {
      cleaned = url.searchParams.get("confirm_name");
      return reply({ deleted: true });
    }
    return reply({}, 404);
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const config = settings(["ingest", "--size", "3", "--poll-ms", "2", "--timeout-seconds", "5"]);
  const result = await benchmark(config, { MIRABASE_API_URL: `http://127.0.0.1:${server.address().port}`, MIRABASE_API_KEY: "test-only-key" });
  assert.equal(cleaned, spaceName);
  assert.match(cleaned, /^perf-ingest-/u);
  assert.equal(files.length, 3);
  assert.equal(new Set(files.map((file) => file.path)).size, 3);
  assert.ok(files.some((file) => file.type === "text/csv" && file.body.includes("ticket-000003")));
  assert.equal(spacesPolled, 2);
  assert.equal(result.entry_checks, 6);
  assert.equal(result.indexed, 3);
  assert.equal(result.time_to_indexed_ms.count, 3);
  assert.equal(result.throttles.ingest_backlog.count, 1);
  assert.equal(result.throttles.rate_limited.count, 1);
  assert.equal(result.error_rate, 0);
  assert.match(markdown(result), /MIRABASE_DEVELOPER_WRITE_RPM \| 6000/u);
  assert.doesNotMatch(JSON.stringify(result), /test-only-key/u);
});

test("rejected writes, failed indexing and replaced versions are not successful samples", async () => {
  let id = 0;
  async function request(path, options) {
    if (options?.method === "PUT") {
      if (++id === 3) throw new Error("PUT HTTP 500");
      return { entry: { id: String(id) }, version_id: "v1" };
    }
    if (path.includes("/spaces/")) return { counts: { queued: 0, processing: 0, searchable: 0, ready: 1, failed: 1 } };
    if (path.includes("/entries/1/")) return { version_id: "v2", knowledge_state: "indexed" };
    return { version_id: "v1", knowledge_state: "failed" };
  }
  const result = await ingest(request, "s", { size: 3, seed: 42, concurrency: 2, pollMs: 1 }, AbortSignal.timeout(1000));
  assert.equal(result.uploaded, 2);
  assert.equal(result.indexed, 0);
  assert.equal(result.error_rate, 1);
  assert.deepEqual(result.errors, { "PUT HTTP 500": 1, "indexing failed": 1, "unexpected version": 1 });
});
