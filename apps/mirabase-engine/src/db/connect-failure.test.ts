import { createServer } from "node:net"

import { expect, test } from "vitest"

import { databaseAddress, describeConnectFailure } from "./connect-failure.js"
import { connectPgClient } from "./db-pg.js"

test("the address is host and port of the connection string, never its credentials", () => {
  expect(databaseAddress("postgres://mirabase:s3cret@postgres:5432/mirabase?sslmode=disable")).toBe("postgres:5432")
  expect(databaseAddress("postgresql://u:p@db.internal/app")).toBe("db.internal:5432")
  expect(databaseAddress("postgres://u:p@[::1]:6543/app")).toBe("[::1]:6543")
  expect(databaseAddress("postgres:///app?host=/run/postgresql")).toBe("/run/postgresql:5432")
  expect(databaseAddress("not a url")).toBe("the configured database")
})

test("a handshake that timed out names the address, the limit and doctor, and keeps the cause", () => {
  const original = new Error("timeout expired")
  const described = describeConnectFailure(original, "postgres://mirabase:s3cret@postgres:5432/mirabase", 10_000)
  expect(described).toBeInstanceOf(Error)
  const message = (described as Error).message
  expect(message).toContain("could not connect to the database at postgres:5432: no answer within 10000 ms (timeout expired)")
  expect(message).toContain("./scripts/self-host.sh doctor")
  expect(message).not.toContain("s3cret")
  expect((described as Error).cause).toBe(original)
})

test("refused and unresolved connections are named, and the code stays for callers that read it", () => {
  const refused = Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5432"), { code: "ECONNREFUSED" })
  const described = describeConnectFailure(refused, "postgres://u:p@10.0.0.5:5432/db") as Error & { code?: string }
  expect(described.message).toContain("at 10.0.0.5:5432: connection refused (ECONNREFUSED)")
  expect(described.code).toBe("ECONNREFUSED")
  const unknown = Object.assign(new Error("getaddrinfo ENOTFOUND postgres"), { code: "ENOTFOUND" })
  expect((describeConnectFailure(unknown, "postgres://u:p@postgres/db") as Error).message)
    .toContain("at postgres:5432: the host name does not resolve (ENOTFOUND)")
})

test("errors of a database that answered are returned as they are", () => {
  const auth = Object.assign(new Error('password authentication failed for user "mirabase"'), { code: "28P01" })
  expect(describeConnectFailure(auth, "postgres://u:p@postgres/db")).toBe(auth)
  const behind = new Error("database schema is at version 3, this engine needs 4: run the migrations")
  expect(describeConnectFailure(behind, "postgres://u:p@postgres/db")).toBe(behind)
  expect(describeConnectFailure("a string", "postgres://u:p@postgres/db")).toBe("a string")
})

test("a direct connection to a closed port says where it tried", async () => {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("no port")
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await expect(connectPgClient({
    url: `postgres://u:p@127.0.0.1:${address.port}/db?sslmode=disable`,
    options: "",
    applicationName: "connect-failure-test",
    connectTimeoutMs: 2_000,
  })).rejects.toThrow(`could not connect to the database at 127.0.0.1:${address.port}: connection refused (ECONNREFUSED)`)
})
