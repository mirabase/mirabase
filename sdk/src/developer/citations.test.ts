import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { FakeDeveloperServer } from "../../test-support/fake-developer-server.js";
import { citationLabels, preferSourceCitations, withoutCitationMarks } from "./citations.js";
import { type ContextResponse, Mirabase, wrapOpenAI } from "./index.js";

// Citation ids by source (`f1`, `k1`, `m1`), and the service that answers with `c1`: both have to work.

const CONTEXT = "/v2/retrieval/context";
const ANSWER = "/v2/retrieval/answer";
const SEARCH = "/v2/retrieval/search";
const INGEST = "/v2/spaces/spc_1/ingest";

let server: FakeDeveloperServer;

beforeEach(async () => {
  server = await new FakeDeveloperServer().start();
});

afterEach(async () => {
  await server.stop();
});

const client = () => new Mirabase({ apiKey: "mb_live_test", baseUrl: server.url, space: "spc_1", sleep: async () => {} });

function pack(ids: string[], extra: Record<string, unknown> = {}) {
  return {
    pack_id: "pack_1",
    items: ids.map((id) => ({ citation_id: id, entry_id: `ent_${id}`, text: "We ship on Friday.", source: "knowledge" })),
    route: { purpose: "general", tier: "standard", rules_fired: [] },
    tokens_used: 20,
    budget_tokens: 4000,
    tokenizer: "cl100k_base",
    omitted: {},
    scope_used: {},
    partial: false,
    rendered: { text: `Cite a source by its id in brackets, such as [${ids[0] ?? "f1"}].`, tokens: 12 },
    ...extra,
  };
}

const sse = (events: [string, unknown][]) => events.map(([name, data], index) => `id: ${String(index + 1)}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");

describe("the request", () => {
  test("search, context, answer, a stream and knowledge.search ask for ids by source; the body is what it was", async () => {
    const final = { status: "answered", answer: "Friday [f1].", citations: [{ citation_id: "f1" }], pack_id: "pack_1" };
    server
      .route("POST", SEARCH, { json: { data: [] } })
      .route("POST", CONTEXT, { json: pack(["f1"]) })
      .queue("POST", ANSWER, { json: final })
      .queue("POST", ANSWER, { status: 200, headers: { "content-type": "text/event-stream" }, text: sse([["start", { request_id: "r", pack_id: "pack_1" }], ["final", final]]) })
      .route("GET", "/v2/spaces/spc_1/knowledge/items", { json: { data: [], truncated: false, tokens: 0 } });
    const mb = client();
    await mb.search("ship");
    await mb.context("ship");
    await mb.answer("When?");
    await mb.answer.stream("When?").finalAnswer();
    await mb.knowledge.search("ttl");
    expect(server.requests.map((request) => [request.path, request.headers["prefer"]])).toEqual([
      [SEARCH, "citations=source"],
      [CONTEXT, "citations=source"],
      [ANSWER, "citations=source"],
      [ANSWER, "citations=source"],
      ["/v2/spaces/spc_1/knowledge/items", "citations=source"],
    ]);
    // Request bodies are strict on every released service: the choice must never travel there.
    for (const request of server.requests) expect(request.body.toString()).not.toContain("citations");
  });

  test("a caller's own Prefer is kept, and its own choice of ids wins", () => {
    expect(preferSourceCitations(undefined)).toEqual({ prefer: "citations=source" });
    expect(preferSourceCitations({ Prefer: "wait=5", "x-a": "1" })).toEqual({ prefer: "wait=5, citations=source", "x-a": "1" });
    expect(preferSourceCitations({ Prefer: "wait=5, Citations = sequence" })).toEqual({ prefer: "wait=5, Citations = sequence" });
  });
});

describe("the response", () => {
  test.each([
    ["a service that names sources", ["f1", "k1", "m1"]],
    ["a service that does not", ["c1", "c2", "c3"]],
  ])("%s: ids are passed on as they are, and feedback sends them back", async (_name, ids) => {
    server
      .route("POST", CONTEXT, { json: pack(ids) })
      .route("POST", "/v2/retrieval/context/pack_1/feedback", { status: 204 });
    const mb = client();
    const result = await mb.context("ship");
    expect(result.items.map((item) => item.citation_id)).toEqual(ids);
    await mb.context.feedback("pack_1", ids);
    expect(JSON.parse(server.to("POST", "/v2/retrieval/context/pack_1/feedback")[0]?.body.toString() ?? "")).toMatchObject({ used_citation_ids: ids });
  });

  test("labels of a pack: its items, and the memory lines in either form", () => {
    const sections = (count: number) => ({ sections: Array.from({ length: count }, () => ({ kind: "fact", text: "x" })) });
    const labels = (ids: string[], view: number, task: number) =>
      citationLabels(pack(ids, { memory_view: sections(view), memory_for_task: sections(task) }) as unknown as ContextResponse);
    expect(labels(["f1", "m4"], 2, 1)).toEqual(["f1", "m4", "m1", "m2", "m3", "t1"]);
    expect(labels(["c1"], 1, 1)).toEqual(["c1", "m1", "m2", "t1"]);
    expect(citationLabels(pack(["f1"]) as unknown as ContextResponse)).toEqual(["f1"]);
  });
});

describe("marks in text that is stored", () => {
  test("a unit the stored text or the user wrote is not taken for the label of a memory line", async () => {
    const memory_view = { sections: [1, 2, 3].map((n) => ({ kind: "fact", text: `Fact ${String(n)}` })) };
    const room = { ...pack(["f1"], { memory_view }), items: [{ citation_id: "f1", entry_id: "ent_1", text: "Area [m2]: 45.", source: "files" }] };
    expect(citationLabels(room as unknown as ContextResponse)).toEqual(["f1", "m1", "m3"]);
    expect(citationLabels(room as unknown as ContextResponse, "And the flow in [m3]?")).toEqual(["f1", "m1"]);

    server
      .route("POST", CONTEXT, { json: room })
      .route("POST", INGEST, { status: 202, json: { entry_id: "ent_1", version_id: "ver_1", job_id: "job_1", knowledge: { state: "searchable" } } });
    const reply = { id: "r", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Area [m2] is 45, flow [m3] is 9 [f1][m1]." } }] };
    const openai = wrapOpenAI({ chat: { completions: { create: async (_params: Record<string, unknown>) => reply } } } as never, {
      mirabase: client(), sessionId: "s",
    }) as unknown as { chat: { completions: { create(params: unknown): Promise<unknown> } }; mirabase: { flush(): Promise<void> } };
    await openai.chat.completions.create({ model: "m", messages: [{ role: "user", content: "Area, and the flow in [m3]?" }] });
    await openai.mirabase.flush();
    const stored = JSON.parse(server.to("POST", INGEST)[0]?.body.toString() ?? "") as { messages: { content: string }[] };
    expect(stored.messages[stored.messages.length - 1]?.content).toBe("Area [m2] is 45, flow [m3] is 9.");
  });

  test("every letter of the pack is removed, alone, in a run and in a list", () => {
    const ids = ["f1", "f12", "k1", "m2", "x1", "t1", "c1"];
    expect(withoutCitationMarks("Friday [f1]. Tina [k1][m2] and Lea [f12, k1; m2], by task [t1], on the web [x1], as before [c1].", ids)).toBe(
      "Friday. Tina and Lea, by task, on the web, as before.",
    );
  });

  test("a mark that is not of the pack, code, and a list with one stranger in it stay", () => {
    for (const text of ["See [f2].", "row[f1]", "[f1, f9]", "[a1]", "[ff1]", "[f1](https://example.test) [k7]"]) {
      expect(withoutCitationMarks(text, ["f1"])).toBe(text === "[f1](https://example.test) [k7]" ? "(https://example.test) [k7]" : text);
    }
  });

  test("a wrapped client stores the reply without the marks of the pack, memory lines included", async () => {
    server
      .route("POST", CONTEXT, { json: pack(["f1", "k1"], { memory_view: { sections: [{ kind: "preference", text: "Short answers." }] } }) })
      .route("POST", INGEST, { status: 202, json: { entry_id: "ent_1", version_id: "ver_1", job_id: "job_1", knowledge: { state: "searchable" } } });
    const reply = { id: "r", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Friday [f1], says Tina [k1][m1]; see [f7]." } }] };
    const openai = wrapOpenAI({ chat: { completions: { create: async (_params: Record<string, unknown>) => reply } } } as never, {
      mirabase: client(), sessionId: "s",
    }) as unknown as { chat: { completions: { create(params: unknown): Promise<unknown> } }; mirabase: { flush(): Promise<void> } };
    await openai.chat.completions.create({ model: "m", messages: [{ role: "user", content: "When?" }] });
    await openai.mirabase.flush();
    const stored = JSON.parse(server.to("POST", INGEST)[0]?.body.toString() ?? "") as { messages: { content: string }[] };
    expect(stored.messages[stored.messages.length - 1]?.content).toBe("Friday, says Tina; see [f7].");
  });
});
