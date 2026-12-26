import { describe, expect, test } from "vitest"

import { EngineError } from "../engine-error.js"
import { retireAccountMemoryForEntry } from "./deletion.js"

describe("account memory busy conflict", () => {
  test("marks PostgreSQL 55P03 lock_not_available as retryable: true", async () => {
    let callCount = 0
    const fakeTx = {
      query: async () => {
        callCount += 1
        if (callCount === 1) {
          return { rows: [{ id: "m1", entry_id: "e1", collection_id: "c1" }] }
        }
        throw Object.assign(new Error("could not obtain lock on row"), { code: "55P03" })
      },
    }
    const fakeEngine = { tenant: "t1" }

    let caught: unknown
    try {
      await retireAccountMemoryForEntry(fakeEngine as never, fakeTx as never, "e1")
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(EngineError)
    const err = caught as EngineError
    expect(err.code).toBe("conflict")
    expect(err.status).toBe(409)
    expect(err.field).toBe("memory_id")
    expect(err.retryable).toBe(true)
  })
})
