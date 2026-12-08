import assert from "node:assert/strict"
import { test } from "node:test"

import { AGREEMENT_TTL_MS, forgetAgreement, hasAgreement, privacyUrlFor, rememberAgreement, takeAgreement } from "./signup-agreement.ts"

function memoryStore(): Pick<Storage, "getItem" | "setItem" | "removeItem"> & { readonly data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value) },
    removeItem: (key) => { data.delete(key) },
  }
}

test("a tick on the sign-in page is used once, within 30 minutes", () => {
  const store = memoryStore()
  assert.equal(hasAgreement(store, 1_000), false)
  rememberAgreement(store, 1_000)
  assert.equal(hasAgreement(store, 1_000 + AGREEMENT_TTL_MS), true)
  assert.equal(takeAgreement(store, 2_000), true)
  assert.equal(takeAgreement(store, 2_000), false, "taken once, then gone")
})

test("an expired, future or malformed tick does not count and is cleared", () => {
  const store = memoryStore()
  rememberAgreement(store, 1_000)
  assert.equal(takeAgreement(store, 1_000 + AGREEMENT_TTL_MS + 1), false)
  assert.equal(store.data.size, 0)
  rememberAgreement(store, 5_000)
  assert.equal(hasAgreement(store, 4_000), false, "a time in the future is not trusted")
  store.data.set("mirabase-console-signup-agreement", "yes")
  assert.equal(takeAgreement(store, 4_000), false)
})

test("storage that throws never blocks sign-in", () => {
  const broken = {
    getItem: () => { throw new Error("denied") },
    setItem: () => { throw new Error("denied") },
    removeItem: () => { throw new Error("denied") },
  }
  rememberAgreement(broken)
  assert.equal(hasAgreement(broken), false)
  assert.equal(takeAgreement(broken), false)
})

test("the privacy policy sits next to the terms unless configured", () => {
  assert.equal(privacyUrlFor("https://mirabase.io/developers/terms", undefined), "https://mirabase.io/developers/privacy")
  assert.equal(privacyUrlFor("https://example.com/legal/terms/", undefined), "https://example.com/legal/privacy/")
  assert.equal(privacyUrlFor("https://example.com/tos.html", undefined), undefined)
  assert.equal(privacyUrlFor(undefined, undefined), undefined)
  assert.equal(privacyUrlFor("https://mirabase.io/developers/terms", "https://example.com/p"), "https://example.com/p")
  assert.equal(privacyUrlFor("https://mirabase.io/developers/terms", "javascript:alert(1)"), "https://mirabase.io/developers/privacy")
})

test("unticking, or a session that already accepted, clears the stored tick", () => {
  const store = memoryStore()
  rememberAgreement(store, 1_000)
  forgetAgreement(store)
  assert.equal(hasAgreement(store, 1_000), false)
  forgetAgreement(undefined)
  rememberAgreement(undefined)
})
