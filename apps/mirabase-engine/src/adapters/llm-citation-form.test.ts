import { afterEach, expect, test, vi } from "vitest"

import { withCitationExample } from "../contracts/citation-ids.js"
import { labelExternalSources } from "../recall/answer-external-sources.js"
import { createAnswerProviderFromEnv, type AnswerProviderOptions } from "./llm.js"

// What the answer model is told about labels. Without `citationForm` the request is the one sent before labels by
// source existed; with it, the same request with other labels, so the model never sees two spellings.

const ENV = { LLM_BASE_URL: "https://llm.example.test/v1", LLM_MODEL: "m", LLM_API_KEY: "k" }

afterEach(() => { vi.unstubAllGlobals() })

async function requestBody(labels: readonly string[], history: string, options: AnswerProviderOptions): Promise<string> {
  const bodies: string[] = []
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    bodies.push(String(init.body))
    return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  }))
  await createAnswerProviderFromEnv(ENV).generateAnswer(
    "When?", labels.map((label, index) => ({ index: index + 1, label, title: `t${String(index)}`, text: "It ships on Friday." })),
    undefined, [{ role: "user", content: "And who?" }, { role: "assistant", content: history }], undefined, undefined,
    { citationMode: "labeled", ...options },
  )
  expect(bodies).toHaveLength(1)
  // Fences carry a random id per request.
  return bodies[0]!.replaceAll(/[0-9a-f]{8,}/gu, "ID")
}

for (const profile of [{ promptProfile: "developer" }, {}, { promptProfile: "developer", outputLanguage: "en" }, { promptProfile: "developer", repairDraft: "It ships on Friday." }] as const) {
  test(`${JSON.stringify(profile)}: the same request in both forms, but for the labels`, async () => {
    const before = await requestBody(["c1", "c2"], "Tina [c1].", profile)
    expect(before).toContain("[c1]")
    expect(before).not.toMatch(/\[[fkm]\d/u)
    const named = await requestBody(["f1", "k1"], "Tina [f1].", { ...profile, citationForm: "source" })
    expect(named).not.toMatch(/\[c\d/u)
    expect(named.replaceAll("[f1]", "[c1]").replaceAll("[k1]", "[c2]")).toBe(before)
  })
}

for (const form of [{ citationForm: "source" }, {}] as const) {
  test(`${JSON.stringify(form)}: marks of either form in an earlier reply are taken out, and the unit [m2] of a reply cited with c1 stays`, async () => {
    const sent = (reply: string) => requestBody(["f1"], reply, { promptProfile: "developer", ...form })
    expect(await sent("Tina [f3], in March [m2][k4].")).toContain("Tina, in March.")
    expect(await sent("Area [m2] is 45 [c3][c1].")).toContain("Area [m2] is 45.")
    expect(await sent("Runs on [x64] [f1].")).toContain("Runs on [x64].")
  })
}

test("external material is fenced under x1, never under a letter of stored evidence", async () => {
  const bodies: string[] = []
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    bodies.push(String(init.body))
    return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  }))
  await createAnswerProviderFromEnv(ENV).generateAnswer(
    "When?", [{ index: 1, label: "f1", title: "t", text: "It ships on Friday." }], undefined, undefined, undefined, undefined,
    { citationMode: "labeled", citationForm: "source", externalSources: labelExternalSources({ title: "Page", text: "Page text says [f1]." }, 2, "source") },
  )
  expect(bodies[0]).toContain("[x1]")
  expect(bodies[0]).toContain("形如 [xN]")
  expect(bodies[0]).not.toContain("[cN]")
})

test("the example in a text is the one of the form", () => {
  expect(withCitationExample("such as [c1]", "sequence")).toBe("such as [c1]")
  expect(withCitationExample("such as [c1]", "source")).toBe("such as [f1]")
})
