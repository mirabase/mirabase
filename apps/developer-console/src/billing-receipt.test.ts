import assert from "node:assert/strict"
import { test } from "node:test"

import { ApiError, createApi, receiptFileName, receiptPathOf } from "./api.ts"

test("receipt links: only the API's own invoice and credit-note paths, whatever host the listing names", () => {
  assert.equal(receiptPathOf("https://api.mirabase.io/v2/billing/payments/pay_0Ns123/invoice"), "/v2/billing/payments/pay_0Ns123/invoice")
  assert.equal(receiptPathOf("https://api.mirabase.dev/v2/billing/refunds/ref_9/credit-note"), "/v2/billing/refunds/ref_9/credit-note")
  // The provider's own address (what the API returned before) is not fetched with the console's credentials.
  assert.equal(receiptPathOf("https://live.dodopayments.com/invoices/payments/pay_1"), undefined)
  assert.equal(receiptPathOf("https://api.mirabase.io/v2/billing/balance"), undefined)
  assert.equal(receiptPathOf("https://api.mirabase.io/v2/billing/payments/pay_1/invoice?x=1"), undefined)
  assert.equal(receiptPathOf("https://api.mirabase.io/v2/billing/payments/..%2Fbalance/invoice"), undefined)
  assert.equal(receiptFileName("/v2/billing/payments/pay_1/invoice"), "mirabase-invoice-pay_1.pdf")
  assert.equal(receiptFileName("/v2/billing/refunds/ref_1/credit-note"), "mirabase-credit-note-ref_1.pdf")
})

test("an invoice is fetched from the console's own API base with the session cookie, as a blob", async () => {
  const calls: { url: string; credentials: RequestCredentials | undefined }[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), credentials: init?.credentials })
    return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), { headers: { "content-type": "application/pdf" } })
  }
  const api = createApi("https://api.example.test", fetchImpl)
  const receipt = await api.billingReceipt("https://api.mirabase.io/v2/billing/payments/pay_1/invoice")
  assert.deepEqual(calls, [{ url: "https://api.example.test/v2/billing/payments/pay_1/invoice", credentials: "include" }])
  assert.equal(receipt.fileName, "mirabase-invoice-pay_1.pdf")
  assert.equal(receipt.blob.size, 5)
  await assert.rejects(api.billingReceipt("https://test.dodopayments.com/invoices/payments/pay_1"), (error: unknown) =>
    error instanceof ApiError && error.code === "invalid_receipt_url")
  assert.equal(calls.length, 1)
})

test("the API's error comes back as an ApiError with its code", async () => {
  const fetchImpl: typeof fetch = async () => Response.json(
    { error: { code: "receipt_not_available", status: 404, message: "not yet", request_id: "req_1" } },
    { status: 404 },
  )
  const api = createApi("https://api.example.test", fetchImpl)
  await assert.rejects(api.billingReceipt("/v2/billing/refunds/ref_1/credit-note"), (error: unknown) =>
    error instanceof ApiError && error.status === 404 && error.code === "receipt_not_available")
})
