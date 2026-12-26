// Stands in for Mirabase in `subagent-handoff` and `langgraph-to-openai-agents`: read, write, move, find and list files,
// search, and what a key may do.
// Status codes, error fields and headers are copied from an engine. Like a Space made with 0.12.0 does for an agent's key,
// it refuses to replace a file without If-Match. The same tests run against a real engine when MIRABASE_API_URL and
// MIRABASE_API_KEY are set (see space.mjs), so a difference would show there. Search here only counts shared words.
import { createServer } from "node:http";

export async function startStub({ key = "mb_live_stub", space = "ext:stub" } = {}) {
  const files = new Map(); // path -> versions, oldest first
  const requests = [];
  let count = 0;
  let down = false;
  let readOnly = false;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request.setEncoding("utf8")) body += chunk;
    const url = new URL(request.url, "http://stub");
    requests.push({ method: request.method, url: request.url, headers: request.headers, body });
    const send = (status, value, headers = {}) =>
      response
        .writeHead(status, { "Content-Type": "application/json", ...headers })
        .end(typeof value === "string" ? value : JSON.stringify(value));
    const refuse = (status, code, field, message) => send(status, { error: { code, field, message, status } });

    if (down) return refuse(503, "unavailable", undefined, "stopped for a test");
    if (request.headers.authorization !== `Bearer ${key}`) return refuse(401, "unauthorized", undefined, "invalid API key");
    const route = decodeURIComponent(url.pathname);

    if (route === "/v2/whoami") {
      return send(200, { effective_capabilities: ["knowledge:read", ...(readOnly ? [] : ["knowledge:write"])] });
    }
    if (route === `/v2/spaces/${space}` && request.method === "GET") {
      return send(200, { id: "col_stub", name: space.replace(/^ext:/, ""), access_role: "editor" });
    }

    const badPath = (path) => {
      if (!path.startsWith("/")) return "path must start with /";
      if (path !== "/" && path.slice(1).split("/").includes("")) return "path has an empty segment; use a single / and no trailing /";
      const dots = path.split("/").find((part) => part === "." || part === "..");
      return dots && `"${dots}" is not allowed as a path segment: paths are absolute and have no relative segments`;
    };

    if (route === "/v2/retrieval/search" && request.method === "POST") {
      if (!Object.values(JSON.parse(body)).every((value) => typeof value !== "string" || value.isWellFormed())) {
        return refuse(422, "validation_error", "body", "strings in the request body must be valid Unicode (unpaired surrogate)");
      }
      const { query, space_ids: spaces, path: under = "/", limit = 20, max_per_entry: _, ...unknown } = JSON.parse(body);
      if (Object.keys(unknown).length > 0) return refuse(422, "validation_error", Object.keys(unknown)[0], "Unrecognized key");
      if (badPath(under)) return refuse(422, "invalid_path", "path", badPath(under));
      if (spaces?.[0] !== space) return send(200, { data: [], partial: false });
      const asked = new Set(query.toLowerCase().match(/\w{3,}/g) ?? []);
      const data = [...files]
        .filter(([path]) => path === under || path.startsWith(under === "/" ? "/" : `${under}/`))
        .map(([path, versions]) => {
          const { id, text } = versions.at(-1);
          const score = new Set((text.toLowerCase().match(/\w{3,}/g) ?? []).filter((word) => asked.has(word))).size;
          return { path, version_id: id, title: path.split("/").at(-1), text: text.slice(0, 1500), score, source_type: "file" };
        })
        .filter((hit) => hit.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);
      return send(200, { data, partial: false });
    }

    if (route === "/v2/entries" && request.method === "GET") {
      const part = url.searchParams.get("q").toLowerCase();
      const found = url.searchParams.get("space_id") === space ? [...files.keys()] : [];
      return send(200, { data: found.filter((name) => name.toLowerCase().includes(part)).map((name) => ({ file: { path: name } })) });
    }
    if (route === `/v2/spaces/${space}/tree/operations` && request.method === "POST") {
      if (readOnly) return refuse(403, "forbidden", undefined, "missing capability knowledge:write");
      for (const { op, from, to } of JSON.parse(body).operations) {
        if (op !== "move") return refuse(422, "validation_error", "operations", "not in the stub");
        if (!files.has(from)) return refuse(404, "not_found", "operations[0].from", "Path not found");
        files.set(to, files.get(from));
        files.delete(from);
      }
      return send(200, {});
    }

    const path = url.searchParams.get("path") ?? "/";
    if (badPath(path)) return refuse(422, "invalid_path", "path", badPath(path));
    if (route === `/v2/spaces/${space}/tree` && request.method === "GET") {
      const base = path === "/" ? "/" : `${path}/`;
      const items = new Map();
      for (const [name, versions] of files) {
        if (!name.startsWith(base)) continue;
        const [first, ...rest] = name.slice(base.length).split("/");
        const item = rest.length > 0 ? { kind: "dir" } : { kind: "file", version_id: versions.at(-1).id };
        items.set(first, { path: base + first, name: first, ...item, modified_at: versions.at(-1).at });
      }
      if (items.size === 0 && path !== "/") return refuse(404, "not_found", "path", "Path not found");
      const sorted = [...items.values()].sort((a, b) => a.path.localeCompare(b.path));
      const from = Number(url.searchParams.get("cursor") ?? 0);
      const to = from + Number(url.searchParams.get("limit") ?? 20);
      return send(200, { data: sorted.slice(from, to), ...(to < sorted.length && { next_cursor: String(to) }) });
    }
    if (route === `/v2/spaces/${space}/files/versions` && request.method === "GET") {
      return send(200, { data: (files.get(path) ?? []).map(({ id }) => ({ id })).reverse() });
    }
    if (route !== `/v2/spaces/${space}/files`) {
      return refuse(404, "not_found", "space_id", "No Space you can see has this external_id");
    }
    const current = files.get(path)?.at(-1);
    if (request.method === "GET") {
      if (!current) return refuse(404, "not_found", "path", "Path not found");
      return send(200, current.text, {
        "Content-Type": "text/markdown",
        ETag: `"${current.id}"`,
        "Mirabase-Version-Id": current.id,
        "Mirabase-Entry-Id": "ent_stub",
        "Mirabase-Knowledge-State": "indexed",
      });
    }
    if (request.method === "PUT") {
      if (readOnly) return refuse(403, "forbidden", undefined, "missing capability knowledge:write");
      const { "if-match": match, "if-none-match": noneMatch } = request.headers;
      if (match && match.replaceAll(`"`, "") !== current?.id) return refuse(412, "precondition_failed", "If-Match", "changed");
      if (noneMatch === "*" && current) return refuse(412, "precondition_failed", "If-None-Match", "exists");
      if (current && !match) return refuse(428, "precondition_required", "If-Match", "this Space requires agents to send If-Match when overwriting a file");
      const id = `ver_${String(++count).padStart(16, "0")}`;
      files.set(path, [...(files.get(path) ?? []), { id, text: body, at: new Date(Date.now() + count).toISOString() }]);
      return send(current ? 200 : 201, { version_id: id }, { ETag: `"${id}"` });
    }
    return refuse(405, "method_not_allowed", undefined, "not in the stub");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    key,
    space,
    requests,
    stop: (value) => (down = value),
    limit: (value) => (readOnly = value),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
