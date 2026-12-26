// A Space for a test or a demo: a new one on the engine in MIRABASE_API_URL and MIRABASE_API_KEY, or on the stub.
import { randomUUID } from "node:crypto";
import { startStub } from "./stub.mjs";

export async function openSpace(name) {
  const { MIRABASE_API_URL: url, MIRABASE_API_KEY: key } = process.env;
  const stub = url && key ? undefined : await startStub({ space: `ext:${name}` });
  const target = stub ?? { url: url.replace(/\/+$/, ""), key, space: `ext:${name}-${randomUUID().slice(0, 13)}` };
  const api = async (method, route, body) => {
    const headers = { Authorization: `Bearer ${target.key}`, ...(body && { "Content-Type": "application/json" }) };
    const response = await fetch(`${target.url}${route}`, { method, body: body && JSON.stringify(body), headers });
    if (!response.ok && response.status !== 404) {
      const { error } = await response.json().catch(() => ({}));
      throw new Error(`${method} ${route}: HTTP ${response.status} ${error?.message ?? ""}`.trim());
    }
    return response;
  };
  const root = `/v2/spaces/${target.space}`;
  // Fails when there is a Space with this name already, so close() only ever deletes a Space that was made here.
  const external_id = target.space.replace(/^ext:/, "");
  const made = stub ? undefined : await (await api("POST", "/v2/spaces", { name: external_id, external_id })).json();
  const read = async (path) => {
    const response = await api("GET", `${root}/files?${new URLSearchParams({ path })}`);
    return response.ok ? response.text() : undefined;
  };
  const list = async (path) => {
    const response = await api("GET", `${root}/tree?${new URLSearchParams({ path, limit: "100" })}`);
    if (!response.ok) return [];
    const { data } = await response.json();
    return (await Promise.all(data.map((item) => (item.kind === "file" ? [item.path] : list(item.path))))).flat();
  };
  /** How many versions a file has. */
  const versions = async (path) => {
    const { data } = await (await api("GET", `${root}/files/versions?${new URLSearchParams({ path })}`)).json();
    return data.length;
  };
  /** Deletes the Space, or says why it stays: a principal's first Space is its default Space, which cannot be deleted. */
  const close = async () => {
    if (stub) return stub.close();
    await api("DELETE", `/v2/spaces/${made.id}`).catch((error) => console.log(`\nThe Space "${external_id}" is still there: ${error.message}`));
  };
  return { ...target, stub, read, list, versions, engine: stub ? "stub" : target.url, close };
}
