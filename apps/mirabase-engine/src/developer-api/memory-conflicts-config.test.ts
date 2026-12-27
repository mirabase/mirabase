import { describe, expect, test } from "vitest"

import { storedConflictMode, storedExtractionSettings } from "../memory-model/extraction-settings.js"
import { spaceExtractionView } from "../cloud-api/space-extraction.js"
import { DeveloperApiConfigurationError, resolveDeveloperApiConfig } from "./config.js"
import { memoryConflictsEnabled } from "./memory-conflicts-config.js"

const ON = { MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: "test-operator-key" }

describe("MIRABASE_MEMORY_CONFLICTS", () => {
  test("is off unless both switches are the literal on", () => {
    expect(memoryConflictsEnabled({})).toBe(false)
    expect(memoryConflictsEnabled(ON)).toBe(false)
    expect(memoryConflictsEnabled({ MIRABASE_MEMORY_CONFLICTS: "on" })).toBe(false)
    expect(memoryConflictsEnabled({ ...ON, MIRABASE_MEMORY_CONFLICTS: "true" })).toBe(false)
    expect(memoryConflictsEnabled({ ...ON, MIRABASE_MEMORY_CONFLICTS: " on " })).toBe(true)
  })

  test("any other value stops the start", () => {
    expect(() => resolveDeveloperApiConfig({ ...ON, MIRABASE_MEMORY_CONFLICTS: "true" })).toThrow(DeveloperApiConfigurationError)
    expect(() => resolveDeveloperApiConfig({ ...ON, MIRABASE_MEMORY_CONFLICTS: "off" })).not.toThrow()
  })
})

describe("the mode of a Space", () => {
  test("anything but a known mode is off", () => {
    expect(storedConflictMode({ conflicts: "propose" })).toBe("propose")
    expect(storedConflictMode({ conflicts: "replace" })).toBe("replace")
    for (const stored of [null, undefined, {}, { conflicts: "off" }, { conflicts: "REPLACE" }, { conflicts: true }, "replace"]) {
      expect(storedConflictMode(stored)).toBeUndefined()
    }
  })

  test("it is no extraction setting: distillation still sees a Space without any", () => {
    expect(storedExtractionSettings({ conflicts: "replace" })).toBeUndefined()
  })

  test("everyone in the Space reads it; the owner's instructions stay the owner's", () => {
    const stored = { instructions: "Remember doses.", conflicts: "replace" }
    expect(spaceExtractionView(stored, "owner")).toEqual(stored)
    expect(spaceExtractionView(stored, "reader")).toEqual({ conflicts: "replace" })
    expect(spaceExtractionView({ instructions: "Remember doses." }, "reader")).toBeUndefined()
  })
})
