// Writes a synthetic library into a Space of its own: node evaluation/seed.mjs <library.json> ext:<new id>
// The key has to be allowed to create a Space and to write to it.
import { readFileSync } from "node:fs";

const [file, space] = process.argv.slice(2);
const { MIRABASE_API_URL: url, MIRABASE_API_KEY: key } = process.env;
if (!file || !space?.startsWith("ext:") || !url || !key) throw new Error("usage: MIRABASE_API_URL=… MIRABASE_API_KEY=… node seed.mjs <library.json> ext:<new id>");
const base = `${url}/v2/spaces/${encodeURIComponent(space)}`;

async function send(method, target, body, type = "application/json") {
  const response = await fetch(target, { method, headers: { authorization: `Bearer ${key}`, "content-type": type }, body });
  if (!response.ok) throw new Error(`${method} ${new URL(target).pathname}: HTTP ${response.status} ${await response.text()}`);
}

const { entries } = JSON.parse(readFileSync(file, "utf8"));
await send("PUT", base, "{}");
for (const { kind, path, title, text, occurred_at } of entries) {
  const date = occurred_at && { occurred_at };
  if (kind === "file") await send("PUT", `${base}/files?${new URLSearchParams({ path, ...date })}`, text, "text/markdown");
  else await send("POST", `${base}/ingest`, JSON.stringify({ kind: "text", title, text, ...date }));
}
console.log(`${entries.length} entries written to ${space}`);
