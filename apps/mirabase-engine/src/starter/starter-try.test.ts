import { expect, test } from "vitest"

import { parseTryArgs, passageLines, runStarterTry, TRY_MAX_BYTES, type TryOptions } from "./starter-try.js"

// The command's messages against controlled responses; the routes themselves have their own tests.

type Json = Record<string, unknown>
const PASSAGE = "# Trip notes\n\nHotel: Sakura Inn, booking code QX77.\nThe train to Kyoto leaves at 07:42 from platform 3.\n\n## Food\n\nBook the ramen place."

function engine(answers: Record<string, Json | readonly Json[] | (() => Response)> = {}) {
  const requests: { readonly method: string; readonly path: string; readonly body: unknown }[] = []
  const routes: Record<string, Json | readonly Json[] | (() => Response)> = {
    "PUT files": { version_id: "ver_2", entry: { id: "ent_1" } },
    "GET versions": { data: [{ id: "ver_2", status: "published" }, { id: "ver_1", status: "published" }] },
    "POST search": { data: [{ path: "/trip.md", version_id: "ver_2", text: PASSAGE }] },
    ...answers,
  }
  const http = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = new URL(String(url))
    requests.push({ method: init?.method ?? "GET", path: `${target.pathname}${target.search}`, body: init?.body })
    const key = `${init?.method} ${target.pathname.split("/").at(-1)}`
    const found = routes[key]
    if (typeof found === "function") return found()
    // A list is served one item per request; the last one stays.
    const body = Array.isArray(found) ? (found.length > 1 ? (found as Json[]).shift() : found[0]) : found
    return body === undefined ? failed(404, "not_found", key) : new Response(JSON.stringify(body), { status: 200 })
  }) as typeof fetch
  return { http, requests }
}

const failed = (status: number, code: string, message: string) => new Response(JSON.stringify({ error: { code, message } }), { status })

async function run(http: typeof fetch, more: Partial<TryOptions> = {}): Promise<{ readonly code: number; readonly text: string }> {
  const lines: string[] = []
  const code = await runStarterTry({
    name: "trip.md",
    question: "When does the train leave?",
    bytes: new TextEncoder().encode(PASSAGE),
    credentials: { api_url: "http://engine.test", api_key: "key", tenant_id: "tenant", space_id: "col_1", key_id: "key_id" },
    localUrl: "http://engine.test",
    modelConfigured: false,
    pollMs: 1,
    write: (line) => lines.push(line),
    fetch: http,
    ...more,
  })
  return { code, text: lines.join("\n") }
}

test("without a model it prints the lines of the file that match, with their version, and names what gives an answer", async () => {
  const { http, requests } = engine()
  const { code, text } = await run(http)
  expect(code).toBe(0)
  expect(text).toContain("Closest passages in /trip.md:\n\n  The train to Kyoto leaves at 07:42 from platform 3.\n\nSource: /trip.md @ ver_2")
  expect(text).toContain("./scripts/setup-models.sh")
  expect(text).toContain("./scripts/self-host.sh agent --starter")
  // Only this file is searched, and no answer is asked for.
  const search = requests.find((request) => request.path === "/v2/retrieval/search")
  expect(JSON.parse(String(search?.body))).toMatchObject({ space_ids: ["col_1"], path: "/trip.md" })
  expect(requests.some((request) => request.path === "/v2/retrieval/answer")).toBe(false)
  expect((await run(engine().http, { form: "all-in-one" })).text).not.toContain("./scripts/")
})

test("with a model it prints the answer and its sources, and says when the stand-in wrote it", async () => {
  const answer = { status: "answered", answer: "At 07:42 [c1].", citations: [{ citation_id: "c1", path: "/trip.md", version_id: "ver_2" }] }
  const real = await run(engine({ "POST answer": answer }).http, { modelConfigured: true })
  expect(real).toMatchObject({ code: 0 })
  expect(real.text).toContain("Answer:\n  At 07:42 [c1].\n\n[c1] /trip.md @ ver_2")
  expect(real.text).not.toContain("setup-models")
  const standIn = await run(engine({ "POST answer": answer }).http, { modelConfigured: true, standIn: true })
  expect(standIn.text).toContain("no language model")
})

test("it says when the file was already there, and when the answer comes from other files", async () => {
  const saved = async (receipt: Json) => (await run(engine({ "PUT files": { version_id: "ver_2", entry: { id: "ent_1" }, ...receipt } }).http)).text.split("\n")[0]
  expect(await saved({ version_created: true })).toBe("Saved /trip.md in the default Space (ver_2)")
  expect(await saved({ version_created: true, previous_version_id: "ver_1" }))
    .toBe("Saved /trip.md in the default Space as a new version (ver_2). The previous version stays in history.")
  expect(await saved({ version_created: false, previous_version_id: "ver_1" })).toBe("Saved /trip.md in the default Space (ver_2)")

  const cite = (path: string) => engine({ "POST answer": { status: "answered", answer: "At 07:42 [c1].", citations: [{ citation_id: "c1", path, version_id: "ver_2" }] } })
  expect((await run(cite("/other.md").http, { modelConfigured: true })).text)
    .toContain("[c1] /other.md @ ver_2\nThis answer does not cite /trip.md. The model answers from all files in the default Space.")
  expect((await run(cite("/trip.md").http, { modelConfigured: true })).text).not.toContain("does not cite")
})

test("a model that fails or finds nothing leaves the person with the passages", async () => {
  const down = await run(engine({ "POST answer": () => failed(502, "answer_upstream_error", "The model refused the key.") }).http, { modelConfigured: true })
  expect(down.code).toBe(0)
  expect(down.text).toContain("The model did not answer: The model refused the key.")
  expect(down.text).toContain("leaves at 07:42")
  const downInOne = await run(engine({ "POST answer": () => failed(502, "answer_upstream_error", "The model refused the key.") }).http, { modelConfigured: true, form: "all-in-one" })
  expect(downInOne.text).toContain("docker logs mirabase")
  expect(downInOne.text).not.toContain("./scripts/")
  const abstained = await run(engine({ "POST answer": { status: "abstained", answer: "", citations: [] } }).http, { modelConfigured: true })
  expect(abstained.text).toContain("found no answer in your files")
  expect(abstained.text).toContain("leaves at 07:42")
  const slow = await run(engine({ "POST answer": { status: "abstained", reason: "deadline_exceeded", answer: "", citations: [], partial: true } }).http, { modelConfigured: true })
  expect(slow.text).toContain("did not finish its answer in time")
  expect(slow.text).not.toContain("found no answer")
  expect(slow.text).toContain("leaves at 07:42")
})

test("it waits for the version it wrote, and gives up with a way on", async () => {
  const processing = { data: [{ id: "ver_2", status: "processing" }, { id: "ver_1", status: "published" }] }
  const done = { data: [{ id: "ver_2", status: "published" }] }
  expect((await run(engine({ "GET versions": [processing, processing, done] }).http)).code).toBe(0)
  const slow = await run(engine({ "GET versions": processing }).http, { indexTimeoutMs: 0 })
  expect(slow).toMatchObject({ code: 1 })
  expect(slow.text).toContain("Run the same command again")
})

test("a file it cannot use gets a reason", async () => {
  const unread = engine({
    "GET versions": { data: [{ id: "ver_2", status: "failed" }] },
    "GET ent_1": { knowledge: { state: "failed", error: { code: "not_configured", message: "Text recognition for images is not set up." } } },
  })
  const failedRun = await run(unread.http)
  expect(failedRun.code).toBe(1)
  expect(failedRun.text).toContain("Text recognition for images is not set up. (not_configured)")
  expect((await run(engine({ "GET versions": { data: [{ id: "ver_2", status: "no_recallable_content" }] } }).http)).text).toContain("No text found")
  expect((await run(engine({ "POST search": { data: [] } }).http)).text).toContain("No matching passages in /trip.md")
  // Refused before anything is written.
  const { http, requests } = engine()
  expect((await run(http, { bytes: new Uint8Array() })).text).toContain("is empty")
  expect((await run(http, { bytes: new Uint8Array(TRY_MAX_BYTES + 1) })).text).toContain("16 MiB")
  expect(requests).toEqual([])
})

test("the arguments are a name and a question, and the name is only a file name", () => {
  expect(parseTryArgs(["--name", "/home/me/my trip.md", "When", "is it?"])).toEqual({ name: "my trip.md", question: "When is it?" })
  expect(parseTryArgs(["When?"])).toEqual({ name: "try.txt", question: "When?" })
  expect(parseTryArgs(["--name", "a.md"])).toBe("the question is missing")
  expect(parseTryArgs(["When?", "--name"])).toBe("--name needs a file name")
})

test("a passage starts at the line that matches the question, in English and in Chinese, without control characters", () => {
  expect(passageLines("# 出差\n\n酒店在樱花旅馆。\n去京都的火车早上七点开。", "火车几点开?")).toEqual(["去京都的火车早上七点开。"])
  expect(passageLines("\u001b[31mThe code is QX77.\u0007", "What is the code?")).toEqual(["[31mThe code is QX77."])
  const [long] = passageLines(`${"Nothing here. ".repeat(100)}The code is QX77.${" Nothing here.".repeat(100)}`, "What is the code?")
  expect(long).toContain("The code is QX77.")
  expect(long!.length).toBeLessThan(330)
  // No word in common (a match by meaning): the passage from its start.
  expect(passageLines("Departure is at noon.\nBring a coat.", "when train")).toEqual(["Departure is at noon.", "Bring a coat."])
})
