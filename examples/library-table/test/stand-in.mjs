// Stand-ins for a test: a library server with the listing and text routes, and a model that reads marked lines.
// The model is not a language model. A line `@ issue | claim` in a text is a statement; statements with the same issue
// form a group; two of a group contradict each other unless a claim says "fits", or "replaces" for a change.
import { createServer } from "node:http";
import { PROBE } from "../model.mjs";
import { CHECK, FIND, GROUP, PLACE, TOPICS } from "../questions.mjs";
import { EXTRACT } from "../table.mjs";

async function listen(handle) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request.setEncoding("utf8")) body += chunk;
    const url = new URL(request.url, "http://stand-in");
    requests.push({ method: request.method, url, headers: request.headers, body });
    const send = (status, value, headers = {}) => response.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(value));
    await handle({ url, headers: request.headers, body: body && JSON.parse(body), send, drop: () => request.socket.destroy(), count: requests.length });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

/**
 * `texts`: [{ title, path?, text?, space?, ...Entry fields }], the oldest first. An Entry without `text` has no text
 * view. The routes refuse what the API refuses. `fail(url, count)` returns [status, body, headers], or "drop", to fail.
 */
export function startLibrary(texts, { page = 2, window = 50, fail = () => undefined, key = "library-secret" } = {}) {
  const entries = texts.map(({ text, path, space = "default", ...entry }, at) => ({
    space, text, shown: {
      id: `ent_${at}`, latest_version_id: `ver_${at}`, metadata: {}, source_type: path ? "file" : "note", ...entry,
      title: entry.title ?? path.split("/").at(-1), file: path ? { path } : null, knowledge: { state: text === undefined ? "failed" : "indexed", ...entry.knowledge },
    },
  })).reverse();
  return listen(({ url, headers, send, drop, count }) => {
    const failure = fail(url, count);
    if (failure === "drop") return drop();
    if (failure) return send(...failure);
    const refuse = (status, code, message = code) => send(status, { error: { code, message } });
    if (headers.authorization !== `Bearer ${key}`) return refuse(401, "unauthorized");
    const given = Object.fromEntries(url.searchParams);
    const only = (...names) => Object.keys(given).every((name) => names.includes(name));
    if (url.pathname === "/v2/entries") {
      if (!only("space_id", "limit", "cursor") || !(given.limit <= 100)) return refuse(422, "invalid_request");
      const visible = entries.filter((entry) => !given.space_id || entry.space === given.space_id).map((entry) => entry.shown);
      const from = Number(given.cursor ?? 0);
      const to = from + page;
      return send(200, { data: visible.slice(from, to), ...(to < visible.length && { next_cursor: String(to) }) });
    }
    const { shown, text } = entries.find((entry) => url.pathname === `/v2/entries/${entry.shown.id}/content`) ?? {};
    if (!only("view", "version", "offset", "max_chars") || given.view !== "text" || !(given.max_chars <= 100_000)) return refuse(422, "invalid_request");
    if (given.version !== shown?.latest_version_id) return refuse(404, "not_found");
    if (text === undefined) return refuse(422, "view_not_available", "this version has no text view");
    // Offsets count code points, as in the API.
    const points = [...text];
    const next = Number(given.offset) + window;
    return send(200, { text: points.slice(Number(given.offset), next).join(""), content_window: { truncated: next < points.length, ...(next < points.length && { next_offset: next }) } });
  });
}

const marked = (text) => [...text.matchAll(/^@ (.+?) \| (.+)$/gmu)].map(([line, issue, claim]) => ({ issue, claim, quote: line }));
const lines = (text) => [...text.matchAll(/^(\d+): (.*)$/gmu)].map(([, id, rest]) => ({ id: Number(id), rest }));

export function answer(system, user) {
  if (system === PROBE) return {};
  if (system === EXTRACT) {
    const text = user.slice(user.indexOf("<entry>"));
    return { author: /\bby\b/u.test(text) ? "saved" : "you", date: /dated (\S+)/u.exec(text)?.[1] ?? null, about: "a text", topic: /subject (\w+)/u.exec(text)?.[1] ?? "other", statements: marked(text), more: false };
  }
  if (system === GROUP) {
    const known = new Map([...user.matchAll(/^(g\d+): (.*)$/gmu)].map(([, id, name]) => [name, id]));
    const groups = Map.groupBy(lines(user), ({ rest }) => rest.split(" | ")[0]);
    const add = {};
    const fresh = [];
    for (const [name, list] of groups) {
      const ids = list.map(({ id }) => id);
      if (known.has(name)) add[known.get(name)] = ids;
      else fresh.push({ name, statements: ids });
    }
    return { add, new: fresh };
  }
  if (system === FIND) {
    const ids = [...user.matchAll(/^(\d+) \|/gmu)].map(([, id]) => Number(id));
    return { pairs: ids.flatMap((a, at) => ids.slice(at + 1).map((b) => [a, b])) };
  }
  if (system.startsWith(CHECK)) {
    const claims = [...user.matchAll(/^Statement \d: (.*)$/gmu)].map(([, claim]) => claim).join("\n");
    const verdict = claims.includes("fits") ? "compatible" : claims.includes("replaces") ? "changed" : "contradiction";
    return { verdict, reason: "because" };
  }
  if (system.startsWith(TOPICS)) return { topics: [...user.matchAll(/^(\w+) \(\d+\)$/gmu)].map(([, name]) => ({ section: "All", name, covers: name })) };
  if (system === PLACE) {
    const topics = new Map([...user.matchAll(/^(t\d+): (\w+)\./gmu)].map(([, id, name]) => [name, id]));
    const placed = {};
    for (const { id, rest } of lines(user)) (placed[topics.get(rest.split(" | ")[1])] ??= []).push(id);
    return { placed };
  }
  throw new Error("unknown prompt");
}

/**
 * `change(content, count, system, body)` returns another answer, [status, body, headers] to refuse with, "drop" to break
 * the connection, or { finish, usage } to change what comes with the answer.
 */
export function startModel(change = (content) => content, usage = { prompt_tokens: 1000, completion_tokens: 100 }, key = "model-secret") {
  return listen(({ headers, body, send, drop, count }) => {
    if (headers.authorization !== `Bearer ${key}`) return send(401, { error: { message: "wrong key" } });
    const [system, user] = body.messages.map((message) => message.content);
    const standard = JSON.stringify(answer(system, user));
    const changed = change(standard, count, system, body);
    if (changed === "drop") return drop();
    if (Array.isArray(changed)) return send(...changed);
    const { content = standard, finish = "stop", ...rest } = typeof changed === "string" ? { content: changed } : changed;
    return send(200, { choices: [{ message: { content }, finish_reason: finish }], usage: "usage" in rest ? rest.usage : usage });
  });
}
