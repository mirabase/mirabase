import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Mirabase } from "@mirabase/sdk";

import { evaluateQuestions, type Row } from "./promptfooconfig.ts";
import questions from "./questions.json" with { type: "json" };

// Write both calendars before rescheduling only the Lantern workshop.
const files = [
  ["lantern-calendar-original.md", "/lantern/calendar.md"],
  ["harbor-calendar.md", "/harbor/calendar.md"],
  ["lantern-calendar.md", "/lantern/calendar.md"],
  ["lantern-lab.md", "/lantern/lab.md"],
  ["lantern-reading.md", "/lantern/reading.md"],
  ["harbor-lab.md", "/harbor/lab.md"],
];

export async function runQuestions(mb: Mirabase, space: string, devOnly: boolean) {
  const versions = new Map<string, string>();
  for (const [file, path] of files) {
    const text = await readFile(new URL(`./files/${file}`, import.meta.url), "utf8");
    const previous = versions.get(path);
    const receipt = await mb.files.write(path, text, {
      space, contentType: "text/markdown",
      ...(previous ? { ifMatch: `"${previous}"` } : { createOnly: true }),
    });
    await mb.processing.wait(receipt, { until: "searchable" });
    versions.set(path, receipt.version_id);
  }
  // A fresh write can be searchable before the Space finishes indexing it.
  const { counts } = await mb.spaces.waitUntil({ space, until: "ready" });
  if (counts.failed) throw new Error(`${counts.failed} files failed to process in ${space}`);
  const cases = devOnly ? questions.filter(({ id }) => id.startsWith("dev-")) : questions;
  return evaluateQuestions(mb, space, versions, cases);
}

export function report(rows: Row[], log: (line: string) => void = console.log): boolean {
  for (const row of rows) {
    const result = row.success ? "PASS" : `FAIL ${row.reason}`;
    log(`${row.id}  ${row.tokens ?? "—"} tokens  ${row.ms?.toFixed(1) ?? "—"} ms  ${result}`);
  }
  log("\n| Split | Passed | Mean context tokens | Retrieval p50 / p95 (ms) |");
  log("| --- | ---: | ---: | ---: |");
  for (const split of ["dev", "held-out"]) {
    const group = rows.filter(({ id }) => id.startsWith(`${split}-`));
    if (!group.length) continue;
    const passed = group.filter((row) => row.success).length;
    const tokens = group.reduce((sum, row) => sum + (row.tokens ?? Number.NaN), 0);
    const times = group.map((row) => row.ms ?? Number.NaN).sort((a, b) => a - b);
    const percentile = (p: number) => times[Math.ceil(p * group.length) - 1].toFixed(0);
    const mean = Number.isFinite(tokens) ? (tokens / group.length).toFixed(1) : "—";
    const latency = times.every(Number.isFinite) ? `${percentile(0.5)} / ${percentile(0.95)}` : "—";
    log(`| ${split} | ${passed}/${group.length} | ${mean} | ${latency} |`);
  }
  return rows.length > 0 && rows.every((row) => row.success);
}

if (import.meta.main) {
  const { MIRABASE_API_URL: baseUrl, MIRABASE_API_KEY: apiKey } = process.env;
  if (!baseUrl || !apiKey || !["localhost", "127.0.0.1", "[::1]"].includes(new URL(baseUrl).hostname)) {
    throw new Error("Load MIRABASE_API_URL and MIRABASE_API_KEY from the local starter first.");
  }
  const mb = new Mirabase({ baseUrl, apiKey });
  const space = await mb.spaces.create({ name: `Context tests ${randomUUID()}` });
  console.log("Test Space", space.id);
  const rows = await runQuestions(mb, space.id, process.argv.includes("--dev"));
  if (!report(rows)) process.exitCode = 1;
}
