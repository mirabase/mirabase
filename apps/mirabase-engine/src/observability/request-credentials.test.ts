import { describe, expect, it } from "vitest"
import { requestCredentials } from "./http.js"

// The ops alarm on 401s (infra `OpsAuthFailuresMetricFilter`) leaves out `POST /mcp` with `credentials: "none"`.
describe("requestCredentials", () => {
  it("reports a bearer header without its value", () => {
    expect(requestCredentials("Bearer mbk_secret")).toBe("bearer")
  })
  it("reports none for a missing or blank header", () => {
    expect(requestCredentials(undefined)).toBe("none")
    expect(requestCredentials("   ")).toBe("none")
  })
})
