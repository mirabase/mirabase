import { describe, expect, test } from "vitest"

import { DeveloperApiConfigurationError, memoryEventsEnabled, processingEventsEnabled, resolveDeveloperApiConfig } from "./config.js"

const DEVELOPER_ENV = { MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: "k".repeat(32) } as const

describe.each([
  ["MIRABASE_DEVELOPER_MEMORY_EVENTS", memoryEventsEnabled],
  ["MIRABASE_DEVELOPER_PROCESSING_EVENTS", processingEventsEnabled],
] as const)("%s", (name, enabled) => {
  test("is on by default with the developer API", () => {
    expect(enabled(DEVELOPER_ENV)).toBe(true)
    expect(enabled({ ...DEVELOPER_ENV, [name]: " on " })).toBe(true)
    expect(enabled({})).toBe(false)
    expect(enabled({ [name]: "on" })).toBe(false)
  })
  test("is off when the deployment says so, or left the value empty", () => {
    for (const value of ["off", " off ", "", " "]) {
      const env = { ...DEVELOPER_ENV, [name]: value }
      expect(enabled(env)).toBe(false)
      expect(resolveDeveloperApiConfig(env)).toBeDefined()
    }
  })
  test("anything else fails at startup, and is not read with the developer API off", () => {
    const resolve = () => resolveDeveloperApiConfig({ ...DEVELOPER_ENV, [name]: "yes" })
    expect(resolve).toThrow(DeveloperApiConfigurationError)
    expect(resolve).toThrow(`${name} must be on or off`)
    expect(resolveDeveloperApiConfig({ [name]: "yes" })).toBeUndefined()
  })
})

test("the resolved configuration says the same as the runtime check", () => {
  for (const value of [undefined, "on", "off", ""]) {
    const env = { ...DEVELOPER_ENV, MIRABASE_DEVELOPER_PROCESSING_EVENTS: value }
    expect(resolveDeveloperApiConfig(env)?.processingEvents).toBe(processingEventsEnabled(env))
  }
})
