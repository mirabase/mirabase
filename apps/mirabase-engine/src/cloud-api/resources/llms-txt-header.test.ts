import { expect, test } from "vitest"

import { llmsTxtHeader } from "./developer-discovery-routes.js"

// The first lines of `/llms.txt`, which an agent reads before anything else. The hosted service and a self-hosted engine
// have different ones; both are pinned whole, so a change to either is seen in review.

const TITLE = `# Mirabase Developer API

> One data model for files, knowledge and memory, reached by path, by id or by meaning.

`

test("the hosted header names the three SDKs, the licence, the repository and the self-hosting guide", () => {
  expect(llmsTxtHeader({ baseUrl: "https://api.mirabase.io", consoleUrl: "https://console.mirabase.io" })).toBe(`${TITLE}Base URL: https://api.mirabase.io
OpenAPI: https://api.mirabase.io/v2/openapi.yaml (the operations an API key can call, with examples)
Docs and SDKs (TypeScript, Python, Go): https://mirabase.io/developers
Console (sign up, create keys): https://console.mirabase.io
Repository: https://github.com/mirabase/mirabase (open source, Apache-2.0). You can self-host it with the guide at https://github.com/mirabase/mirabase/blob/main/docs/self-hosting.md
`)
})

test("a self-hosted header names the repository, and neither the hosted service nor its console", () => {
  const header = llmsTxtHeader({ baseUrl: undefined })
  expect(header).toBe(`${TITLE}Base URL: the address you fetched this guide from; every path below is relative to it
OpenAPI: /v2/openapi.yaml (the operations an API key can call, with examples)
Docs and SDKs (TypeScript, Python, Go): docs/ and the SDK directories of the repository this server was built from (https://github.com/mirabase/mirabase)
`)
  expect(header).not.toContain("mirabase.io")
})
