import { expect, expectTypeOf, test } from "vitest"

import { EMBED_DIM } from "../migrations/schema-names.js"
import { SETTINGS, type SettingDefinition, type SettingName } from "./definitions.js"
import { readSetting, settingProblem } from "./read.js"

const all = Object.entries(SETTINGS) as [SettingName, SettingDefinition][]

test("an unset or empty setting is its default, in its type", () => {
  expect(readSetting({}, "MIRABASE_WORKERS")).toBe(4)
  expect(readSetting({ MIRABASE_WORKERS: "  " }, "MIRABASE_WORKERS")).toBe(4)
  expect(readSetting({}, "MIRABASE_DB_JIT")).toBe(false)
  expect(readSetting({}, "MIRABASE_TENANT_MAX_RUNNING")).toBeUndefined()
  expectTypeOf(readSetting({}, "MIRABASE_WORKERS")).toEqualTypeOf<number>()
  expectTypeOf(readSetting({}, "MIRABASE_DB_JIT")).toEqualTypeOf<boolean>()
  expectTypeOf(readSetting({}, "MIRABASE_TENANT_MAX_RUNNING")).toEqualTypeOf<number | undefined>()
})

test("a value outside the range names the setting, the value, the range and the default", () => {
  expect(() => readSetting({ MIRABASE_WORKERS: "17" }, "MIRABASE_WORKERS"))
    .toThrow("MIRABASE_WORKERS=17 is invalid; expected an integer from 1 to 16 (default 4)")
  expect(() => readSetting({ MIRABASE_DB_CLIENT_TIMEOUT_GRACE_MS: "-1" }, "MIRABASE_DB_CLIENT_TIMEOUT_GRACE_MS"))
    .toThrow("MIRABASE_DB_CLIENT_TIMEOUT_GRACE_MS=-1 is invalid; expected an integer from 0 (off) to 600000 (default 30000)")
  expect(() => readSetting({ MIRABASE_DB_PIPELINE: "ON" }, "MIRABASE_DB_PIPELINE"))
    .toThrow("MIRABASE_DB_PIPELINE=ON is invalid; expected on or off (default off)")
})

test("a message about a URL or a secret leaves the value out", () => {
  const problem = settingProblem({ MIRABASE_DATABASE_URL: "user:hunter2@db" }, "MIRABASE_DATABASE_URL")
  expect(problem).toBe("MIRABASE_DATABASE_URL is invalid; expected a URL")
})

test("every default lies in its own range and every definition says what it is for", () => {
  for (const [name, setting] of all) {
    expect(setting.description.trim(), name).not.toBe("")
    if (!("default" in setting) || setting.default === undefined) continue
    const written = typeof setting.default === "boolean" ? (setting.default ? "on" : "off") : String(setting.default)
    expect(settingProblem({ [name]: written }, name), name).toBeUndefined()
    expect(readSetting({ [name]: written }, name), name).toBe(setting.default)
    expect(setting.defaultText, `${name}: a literal default or one in words, not both`).toBeUndefined()
  }
  expect(SETTINGS.MIRABASE_EMBED_DIM.default, "the dimension of the schema").toBe(EMBED_DIM)
})
