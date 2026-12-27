import { expect, test } from "vitest"

import { type DemoOptions, runStarterDemo } from "./starter-demo.js"

// Exercise the demo's final messages with controlled responses. starter-demo.test.ts covers the real routes.

type Route = readonly [method: string, pathPrefix: string, body: unknown]

const ROUTES: readonly Route[] = [
  ["GET", "/v2/spaces?external_id=starter-demo", { data: [{ id: "spc_demo" }] }],
  ["PUT", "/v2/spaces/spc_demo/files?", { version_id: "ver_1", entry_id: "ent_1" }],
  ["PATCH", "/v2/spaces/spc_demo/files?", { version_id: "ver_2" }],
  ["GET", "/v2/spaces/spc_demo/files/versions?", { data: [{ id: "ver_2" }, { id: "ver_1" }] }],
  ["GET", "/v2/spaces/spc_demo/files/diff?", { unified_diff: "-on Friday\n+on Monday" }],
  ["POST", "/v2/retrieval/search", { data: [{ path: "/demo/launch.md", version_id: "ver_2", text: "We ship the Quokka release on Monday." }] }],
  ["GET", "/v2/memories?", { data: [{ id: "mem_1", text: "The user said: We ship the Quokka release on Monday." }] }],
  ["GET", "/v2/memories/mem_1/provenance", { sources: [{ entry_id: "ent_1", version_id: "ver_2", path: "/demo/launch.md" }] }],
  ["POST", "/v2/retrieval/context", { items: [], tokens_used: 0, budget_tokens: 2000 }],
  ["POST", "/v2/retrieval/answer", { answer: "We ship the Quokka release on Monday. [c1]", citations: [{ citation_id: "c1", path: "/demo/launch.md", version_id: "ver_2" }] }],
]

const canned = (async (url: string | URL | Request, init?: RequestInit) => {
  const target = new URL(String(url))
  const path = `${target.pathname}${target.search}`
  const route = ROUTES.find(([method, prefix]) => method === (init?.method ?? "GET") && path.startsWith(prefix))
  return route === undefined
    ? new Response(JSON.stringify({ error: { code: "not_found", message: path } }), { status: 404 })
    : new Response(JSON.stringify(route[2]), { status: 200 })
}) as typeof fetch

const BOTH = { answers: true, memories: true }

async function demoLines(model: "stand-in" | "real" | "off", http = canned, more: Partial<DemoOptions> = {}): Promise<string> {
  const lines: string[] = []
  await runStarterDemo({
    credentials: { api_url: "http://engine.test", api_key: "key", tenant_id: "tenant", space_id: "spc", key_id: "key_id" },
    localUrl: "http://engine.test",
    modelConfigured: model !== "off",
    ...(model === "stand-in" ? { standIn: BOTH } : {}),
    // The last test always serves the previous version, which the demo would wait 30 s for.
    searchTimeoutMs: 1,
    write: (line) => lines.push(line),
    fetch: http,
    ...more,
  })
  return lines.join("\n")
}

test("an answer from the stand-in model says so and names the command that connects a real one", async () => {
  const text = await demoLines("stand-in")

  expect(text).toContain("We ship the Quokka release on Monday. [c1]")
  expect(text).toContain("came from the stand-in model")
  expect(text).toContain("./scripts/setup-models.sh")
  // Without Bash (PowerShell on Windows), the note points at the container command instead.
  expect(text).toContain("docs/configuration.md#windows-without-wsl")
  expect(text).not.toContain("export a provider key")
})

test("an answer from a real model has no stand-in note", async () => {
  expect(await demoLines("real")).not.toContain("stand-in")
})

test("only what the stand-in made is marked: the memories, or the answer", async () => {
  const copied = await demoLines("real", canned, { standIn: { answers: false, memories: true } })
  expect(copied).toContain("Note: This engine uses the stand-in model (examples/stub-model) for memories.")
  expect(copied).toContain("5. Memories extracted from the file (by the stand-in")
  expect(copied).toContain("6. Answer: When")
  expect(copied).toContain("The memories in step 5 came from the stand-in model")
  expect(copied).not.toContain("This answer")

  const quoted = await demoLines("real", canned, { standIn: { answers: true, memories: false } })
  expect(quoted).toContain("Note: This engine uses the stand-in model (examples/stub-model) for answers.")
  expect(quoted).toContain("5. Memories extracted from the file (processing")
  expect(quoted).toContain("6. Answer (by the stand-in")
  expect(quoted).toContain("This answer came from the stand-in model")
  expect(quoted).not.toContain("memories in step 5")
})

test("without an answering model the demo offers memories only when none are extracted", async () => {
  expect(await demoLines("off")).toContain("To extract memories and generate cited answers, connect a model")
  const text = await demoLines("off", canned, { memoriesConfigured: true })
  expect(text).toContain("To generate cited answers, connect a model")
  expect(text).not.toContain("extract memories")
})

test("with a model for answers only, the demo does not wait for memories", async () => {
  const paths: string[] = []
  const http = ((url: string | URL | Request, init?: RequestInit) => {
    paths.push(new URL(String(url)).pathname)
    return canned(url, init)
  }) as typeof fetch
  const text = await demoLines("real", http, { memoriesConfigured: false })
  expect(paths).not.toContain("/v2/memories")
  expect(text).toContain("5. Memories: skipped (no model is set up to extract memories)")
  expect(text).toContain("   To extract memories, connect a model and run the demo again:\n   ./scripts/setup-models.sh")
  expect(text).toContain("We ship the Quokka release on Monday. [c1]")
  expect(text).toContain("Done. The file and its versions stay in the Space")
  // The all-in-one image has no script to run.
  expect(await demoLines("real", canned, { memoriesConfigured: false, form: "all-in-one" })).toContain("LLM_MODEL and LLM_API_KEY set on docker run")
})

test("with memories turned off by a setting, the demo names it and does not wait", async () => {
  const paths: string[] = []
  const http = ((url: string | URL | Request, init?: RequestInit) => {
    paths.push(new URL(String(url)).pathname)
    return canned(url, init)
  }) as typeof fetch
  const off = { memoriesConfigured: true, memoriesOff: ["MIRABASE_AUTO_DISTILL"] }
  const text = await demoLines("stand-in", http, off)
  expect(paths).not.toContain("/v2/memories")
  expect(text).toContain("5. Memories: skipped (disabled by MIRABASE_AUTO_DISTILL)")
  expect(text).toContain("remove MIRABASE_AUTO_DISTILL from .env")
  expect(text).toContain("Done. The file and its versions stay in the Space")
  // No memory was made, so none came from the stand-in.
  expect(text).not.toContain("for memories")
  expect(text).not.toContain("memories in step 5")
  expect(await demoLines("real", canned, off)).not.toContain("setup-models.sh")
  expect(await demoLines("real", canned, { ...off, form: "all-in-one" })).toContain("without MIRABASE_AUTO_DISTILL")
  // Removing the setting is not enough when no model is left to extract them.
  const both = await demoLines("real", canned, { memoriesConfigured: false, memoriesOff: ["MIRABASE_LLM_DISTILL"] })
  expect(both).toContain("disabled by MIRABASE_LLM_DISTILL")
  expect(both).toContain("./scripts/setup-models.sh")
  // Without an answering model, connecting one does not bring memories either.
  const neither = await demoLines("off", canned, off)
  expect(neither).toContain("To generate cited answers, connect a model")
  expect(neither).not.toContain("extract memories and")
})

test("the model-free demo scopes context to its own Space and never presents a previous version as the edit", async () => {
  const text = await demoLines("off", (async (url: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(url)).pathname !== "/v2/retrieval/context") return canned(url, init)
    expect(init?.method).toBe("POST")
    expect(JSON.parse(String(init?.body))).toMatchObject({
      space_ids: ["spc_demo"], tier: "fast", render: "compact", budget_tokens: 2000,
    })
    return Response.json({
      items: [{ citation_id: "c1", path: "/demo/launch.md", version_id: "ver_1" }],
      tokens_used: 72, budget_tokens: 2000,
    })
  }) as typeof fetch)

  expect(text).toContain("The edited version is not in the pack yet. Run the demo again in a few seconds.")
  expect(text).not.toContain("[c1]")
  expect(text).not.toContain("Pass rendered.text")
})
