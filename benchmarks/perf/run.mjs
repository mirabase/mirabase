import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { arch, availableParallelism, cpus, platform, totalmem } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { client } from "./client.mjs";
import { ingest } from "./ingest.mjs";

const usage = "node benchmarks/perf/run.mjs ingest --size 1k [--seed 42] [--concurrency 4] [--poll-ms 250] [--timeout-seconds 1800]";
const number = { type: "string" };

export function settings(args) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { size: number, seed: number, concurrency: number, "poll-ms": number, "timeout-seconds": number },
  });
  if (positionals.length !== 1 || positionals[0] !== "ingest") throw new Error(usage);
  function integer(name, fallback, min, max) {
    const value = values[name] ?? String(fallback);
    if (!/^\d+$/u.test(value) || Number(value) < min || Number(value) > max) throw new Error(`--${name} must be an integer from ${min} to ${max}`);
    return Number(value);
  }
  return {
    size: integerSize(values.size ?? "1k"),
    seed: integer("seed", 42, 0, 0xffffffff),
    concurrency: integer("concurrency", 4, 1, 64),
    pollMs: integer("poll-ms", 250, 1, 60_000),
    timeoutSeconds: integer("timeout-seconds", 1800, 1, 86_400),
  };
}

function integerSize(value) {
  if (!/^\d+k?$/u.test(value)) throw new Error("Use --size 1k, 10k, 100k or a file count.");
  const size = Number(value.replace(/k$/u, "000"));
  if (size < 1 || size > 100_000) throw new Error("Use a size between 1 and 100000 files.");
  return size;
}

function revision() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: import.meta.dirname, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "unknown";
  }
}

export async function benchmark(config, env) {
  const run = randomUUID();
  const name = `perf-ingest-${run}`;
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(config.timeoutSeconds * 1000)]);
  const url = env.MIRABASE_API_URL ?? "http://127.0.0.1:4379";
  const key = env.MIRABASE_API_KEY;
  const { request, throttles } = client(url, key, signal);
  const { service_version } = await request("/.well-known/mirabase");
  const limits = await request("/v2/limits");
  const rates = Object.fromEntries(limits.data.filter(({ name }) => name.includes("requests_per_minute")).map(({ name, value }) => [name, value]));
  const space = await request("/v2/spaces", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
  if (!space.id || space.is_default !== false || space.name !== name) throw new Error("Expected a new, non-default benchmark Space.");

  const started = new Date().toISOString();
  try {
    const measurement = await ingest(request, space.id, config, signal);
    return {
      run, started, scenario: "ingest", commit: revision(), service_version,
      deployment: env.MIRABASE_DEPLOYMENT ?? "self-hosted", embedding: env.MIRABASE_EMBEDDING ?? "unspecified",
      client: { node: process.version, undici: process.versions.undici, platform: platform(), arch: arch(), cpu: cpus()[0]?.model, cpus: availableParallelism(), memory_bytes: totalmem() },
      config, rates, throttles, ...measurement,
    };
  } finally {
    stop.abort();
    // A separate deadline lets cleanup run after the benchmark times out.
    try {
      const cleanup = client(url, key, AbortSignal.timeout(30_000));
      await cleanup.request(`/v2/spaces/${encodeURIComponent(space.id)}?confirm_name=${encodeURIComponent(name)}`, { method: "DELETE" });
    } catch {
      console.error(`Could not remove benchmark Space ${name}. Check it on the test deployment.`);
    }
  }
}

export function markdown(r) {
  const { size, seed, concurrency, pollMs, timeoutSeconds } = r.config;
  const command = `node benchmarks/perf/run.mjs ingest --size ${size} --seed ${seed} --concurrency ${concurrency} --poll-ms ${pollMs} --timeout-seconds ${timeoutSeconds}`;
  const row = (label, values) => `| ${label} | ${values.count} | ${values.p50 ?? "–"} | ${values.p95 ?? "–"} | ${values.p99 ?? "–"} |`;
  return [
    `### Ingest (synthetic), ${r.started}`, "",
    "| | Value |", "|---|---|",
    `| Mirabase commit | ${r.commit} |`,
    `| Deployment | ${r.deployment}, service_version ${r.service_version}, embedding ${r.embedding} |`,
    `| Client | ${r.client.platform}/${r.client.arch}, ${r.client.cpu}, ${r.client.cpus} logical CPUs, ${(r.client.memory_bytes / 2 ** 30).toFixed(1)} GiB, Node ${r.client.node} |`,
    `| Command | \`${command}\` |`,
    `| MIRABASE_DEVELOPER_WRITE_RPM | ${r.rates.requests_per_minute_write ?? "unknown"} |`,
    `| MIRABASE_DEVELOPER_READ_RPM | ${r.rates.requests_per_minute_read ?? "unknown"} |`,
    `| PUT throughput | ${r.files_per_second} files/s (${r.uploaded} files in ${r.upload_ms} ms) |`,
    `| Queue drain after PUTs | ${r.drain_ms} ms |`,
    `| Indexed | ${r.indexed}/${size} |`,
    `| File error rate | ${(100 * r.error_rate).toFixed(3)}% |`,
    ...Object.entries(r.throttles).map(([code, t]) => `| HTTP 429 ${code} | ${t.count} responses, ${t.wait_ms} ms waited |`),
    "", "| Latency (ms) | Count | p50 | p95 | p99 |", "|---|---:|---:|---:|---:|",
    row("PUT", r.put_ms), row("PUT to observed indexed", r.time_to_indexed_ms),
  ].join("\n");
}

async function main() {
  if (process.argv.includes("--help")) return console.log(usage);
  const report = await benchmark(settings(process.argv.slice(2)), process.env);
  const dir = join(import.meta.dirname, "results");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, report.run + ".json");
  writeFileSync(file, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  console.log(markdown(report));
  console.log(`\nResult: ${file}`);
  if (report.error_rate || report.counts.failed) process.exitCode = 1;
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
