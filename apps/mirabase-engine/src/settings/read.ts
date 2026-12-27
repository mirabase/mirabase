import { allowedValues, defaultValue, SETTINGS, type SettingDefinition, type SettingName } from "./definitions.js"

/** An environment: `process.env`, or the map a caller was given. Every reader takes it, so tests pass their own. */
export type SettingsEnv = Readonly<Record<string, string | undefined>>

type Written<S> =
  S extends { readonly kind: "integer" } ? number | (S extends { readonly words: readonly (infer W)[] } ? W : never)
  : S extends { readonly kind: "number" } ? number
  : S extends { readonly kind: "switch" } ? boolean
  : S extends { readonly kind: "choice"; readonly values: readonly (infer V)[] } ? V
  : string

/** What `readSetting` returns: `undefined` is possible only for a setting without a default. */
export type SettingValue<N extends SettingName> =
  (typeof SETTINGS)[N] extends infer S ? S extends { readonly default: string | number | boolean } ? Written<S> : Written<S> | undefined : never

type Parsed = { readonly ok: true; readonly value: string | number | boolean } | { readonly ok: false }

const INVALID: Parsed = { ok: false }

function parsed(value: string | number | boolean): Parsed {
  return { ok: true, value }
}

/** Reads a value that is set (trimmed, not empty). */
function parse(setting: SettingDefinition, text: string): Parsed {
  const lower = text.toLowerCase()
  switch (setting.kind) {
    case "integer": {
      if (setting.words?.includes(lower) === true) return parsed(lower)
      const value = Number(text)
      if (!Number.isInteger(value) || value < setting.min || value > setting.max) return INVALID
      return setting.digitsOnly === true && String(value) !== text ? INVALID : parsed(value)
    }
    case "number": {
      const value = Number(text)
      return Number.isFinite(value) ? parsed(value) : INVALID
    }
    case "switch": {
      if (text === "on") return parsed(true)
      if (text === "off") return parsed(false)
      if (setting.alsoOn === undefined && setting.alsoOff === undefined) return INVALID
      if (lower === "on" || setting.alsoOn?.includes(lower) === true) return parsed(true)
      return lower === "off" || setting.alsoOff?.includes(lower) === true ? parsed(false) : INVALID
    }
    case "choice": return setting.values.includes(lower) ? parsed(lower) : INVALID
    // `user:password@host` parses as a URL with the scheme `user:`, so the slashes are asked for.
    case "url": return /^[a-z][a-z0-9+.-]*:\/\//iu.test(text) && URL.canParse(text) ? parsed(text) : INVALID
    case "json": {
      if (text.length > setting.maxChars) return INVALID
      try {
        const value: unknown = JSON.parse(text)
        return typeof value === "object" && value !== null && !Array.isArray(value) ? parsed(text) : INVALID
      } catch {
        return INVALID
      }
    }
    case "text": return parsed(text)
  }
}

/** Whether a message may contain the value. A URL can hold a password, and a JSON body a key someone pasted into it. */
function mayShow(setting: SettingDefinition): boolean {
  return setting.kind !== "url" && setting.kind !== "json" && !(setting.kind === "text" && setting.secret === true)
}

function article(words: string): string {
  return /^(?:integer|number|URL|JSON|text)\b/u.test(words) ? `${words.startsWith("integer") ? "an" : "a"} ${words}` : words
}

/** The one wording of an invalid value: the name, the value where it may be shown, what is allowed and the default. */
export function invalidSettingMessage(name: string, setting: SettingDefinition, text: string): string {
  const fallback = defaultValue(setting)
  // A value that is read without its case is shown the way it was read.
  const anyCase = setting.kind === "choice" || (setting.kind === "switch" && (setting.alsoOn ?? setting.alsoOff) !== undefined)
  const shown = anyCase ? text.toLowerCase() : text
  return `${mayShow(setting) ? `${name}=${shown}` : name} is invalid; expected ${article(allowedValues(setting))}`
    + (fallback === undefined ? "" : ` (default ${fallback})`)
}

/** The text of a setting, trimmed; `undefined` when it is unset or empty. */
export function settingText(env: SettingsEnv, name: SettingName): string | undefined {
  const text = env[name]?.trim() ?? ""
  return text === "" ? undefined : text
}

/** What is wrong with the setting's value in `env`, or `undefined` when it is unset or valid. */
export function settingProblem(env: SettingsEnv, name: SettingName): string | undefined {
  const text = settingText(env, name)
  if (text === undefined || parse(SETTINGS[name], text).ok) return undefined
  return invalidSettingMessage(name, SETTINGS[name], text)
}

/**
 * Reads one setting from `env`: the value in its type, or its default when it is unset or empty. An invalid value
 * throws with the name and what is allowed, except where the definition says it is ignored.
 */
export function readSetting<N extends SettingName>(env: SettingsEnv, name: N): SettingValue<N> {
  const setting: SettingDefinition = SETTINGS[name]
  const text = settingText(env, name)
  const fallback = "default" in setting ? setting.default : undefined
  if (text === undefined) return fallback as SettingValue<N>
  const result = parse(setting, text)
  if (result.ok) return result.value as SettingValue<N>
  if (setting.onInvalid === "ignore") return fallback as SettingValue<N>
  throw new Error(invalidSettingMessage(name, setting, text))
}
