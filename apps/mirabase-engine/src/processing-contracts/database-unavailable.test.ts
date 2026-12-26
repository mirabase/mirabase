import { expect, test } from "vitest"

import { isTransientDatabaseFailure } from "./database-unavailable.js"

const server = (code: string): Error => Object.assign(new Error("answered by the server"), { code, severity: "ERROR" })

test("a statement the database did not carry out this time is transient, also inside a wrapper", () => {
  // Timeout or cancel, shutdown, too many connections, disk full, deadlock, serialization, lock timeout, I/O error.
  for (const code of ["57014", "57P01", "53300", "53100", "40P01", "40001", "55P03", "58030", "08006"]) {
    expect(isTransientDatabaseFailure(server(code)), code).toBe(true)
  }
  for (const code of ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE"]) {
    expect(isTransientDatabaseFailure(Object.assign(new Error("socket"), { code })), code).toBe(true)
  }
  expect(isTransientDatabaseFailure(new Error("Connection terminated unexpectedly"))).toBe(true)
  expect(isTransientDatabaseFailure(new Error("index failed", { cause: server("57014") }))).toBe(true)
})

test("an answer that would be the same on every try is not", () => {
  // Unique violation, check violation, invalid byte sequence, undefined column, value too long.
  for (const code of ["23505", "23514", "22021", "42703", "22001"]) expect(isTransientDatabaseFailure(server(code)), code).toBe(false)
  // Another library's five-character code is not read as an SQLSTATE class.
  expect(isTransientDatabaseFailure(Object.assign(new Error("x"), { code: "53000" }))).toBe(false)
  expect(isTransientDatabaseFailure(new Error("boom"))).toBe(false)
  expect(isTransientDatabaseFailure("57014")).toBe(false)
  expect(isTransientDatabaseFailure(undefined)).toBe(false)
})
