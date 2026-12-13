import { afterAll, expect, test } from "vitest"

import { configureExtraction } from "../adapters/extraction.js"
import { DEFAULT_SNAPSHOT_LIMITS, type SnapshotTransport } from "../adapters/snapshot.js"
import { extractUrlSnapshot, resolveDomAnchor } from "./url-snapshot.js"

afterAll(async () => { await configureExtraction(undefined) })

test("snapshot rendering keeps the selected article and its version-bound anchor after isolated extraction", async () => {
  const page = "<title>Release &amp; dates</title><body>Outside<article><p>更新</p><style>hidden</style></article></body>"
  const transport: SnapshotTransport = {
    limits: DEFAULT_SNAPSHOT_LIMITS,
    validateUrl: (url) => Promise.resolve(new URL(url)),
    request: ({ url }) => Promise.resolve({
      url, status: 200, headers: { "content-type": "text/html" }, body: new TextEncoder().encode(page),
    }),
  }
  const snapshot = await extractUrlSnapshot("https://example.org/", { transport })
  expect(snapshot.title).toBe("Release & dates")
  expect(snapshot.text).toBe("更新")
  expect(snapshot.html).toContain("<title>Release &amp; dates</title>")
  expect(resolveDomAnchor(snapshot, snapshot.anchor)).toContain("<p>更新</p>")
  expect(resolveDomAnchor(snapshot, { ...snapshot.anchor, snapshot_hash: "different" })).toBeUndefined()
})
