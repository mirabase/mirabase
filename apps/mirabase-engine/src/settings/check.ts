import { SETTINGS, type SettingDefinition, type SettingName } from "./definitions.js"
import { DEPLOYMENT_NAMES, ENGINE_NAMES } from "./generated/known-names.js"
import { settingProblem, type SettingsEnv } from "./read.js"

export type SettingsReport = {
  /** Invalid values that no start accepts (`onInvalid: "stop"`). */
  readonly refused: readonly string[]
  /** Invalid values that are ignored, or that stop only the feature that reads them. */
  readonly invalid: readonly string[]
  /** `MIRABASE_*` names that no part of a deployment reads, with the name the engine reads that they most likely mean. */
  readonly unknown: readonly { readonly name: string; readonly closest?: string }[]
}

/** Names whose last part the operator chooses. */
const OPEN_ENDED = /^MIRABASE_KNOWLEDGE_REPO_KEY_/u
/** What Kubernetes sets in every container for a Service whose name starts with `mirabase`. */
const SERVICE_LINK = /_SERVICE_HOST$|_SERVICE_PORT(?:_|$)|_PORT_\d+_(?:TCP|UDP|SCTP)(?:_|$)/u
const SERVICE_LINK_VALUE = /^(?:tcp|udp|sctp):\/\//u

/** Checks every typed setting that `env` sets, and every `MIRABASE_*` name in it. */
export function checkSettings(env: SettingsEnv): SettingsReport {
  const refused: string[] = []
  const invalid: string[] = []
  for (const [name, setting] of Object.entries(SETTINGS) as [SettingName, SettingDefinition][]) {
    const problem = settingProblem(env, name)
    if (problem !== undefined) (setting.onInvalid === "stop" ? refused : invalid).push(problem)
  }
  const known = new Set([...ENGINE_NAMES, ...DEPLOYMENT_NAMES])
  const unknown = Object.entries(env)
    .filter(([name, value]) => name.startsWith("MIRABASE_") && (value?.trim() ?? "") !== "" && !known.has(name)
      && !OPEN_ENDED.test(name) && !SERVICE_LINK.test(name) && !SERVICE_LINK_VALUE.test(value ?? ""))
    .map(([name]) => {
      const closest = closestName(name)
      return { name, ...(closest === undefined ? {} : { closest }) }
    })
  return { refused, invalid, unknown }
}

export type SettingsWarning = (event: "startup.invalid_setting" | "startup.unknown_setting", fields: Readonly<Record<string, string>>) => void

/**
 * Reports the settings once, at the start of the server: one error with every refused value, one warning for each other
 * invalid value and each unknown name. A name is never an error: a setting that a release removes must not stop the
 * upgrade.
 */
export function reportSettings(env: SettingsEnv, warn: SettingsWarning): void {
  const { refused, invalid, unknown } = checkSettings(env)
  for (const problem of invalid) warn("startup.invalid_setting", { problem })
  for (const { name, closest } of unknown) {
    warn("startup.unknown_setting", {
      variable: name,
      hint: `the engine does not read ${name}.${closest === undefined ? "" : ` Did you mean ${closest}?`} All variables: docs/environment-variables.md`,
    })
  }
  if (refused.length === 1) throw new Error(refused[0])
  if (refused.length > 1) throw new Error(`${String(refused.length)} settings are invalid:\n${refused.map((problem) => `  ${problem}`).join("\n")}`)
}

/** The name the engine reads at most two edits away, the nearest first. */
function closestName(name: string): string | undefined {
  let best: { readonly name: string; readonly distance: number } | undefined
  for (const candidate of ENGINE_NAMES) {
    if (Math.abs(candidate.length - name.length) > 2) continue
    const distance = editDistance(name, candidate)
    if (distance <= 2 && (best === undefined || distance < best.distance)) best = { name: candidate, distance }
  }
  return best?.name
}

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index)
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row]
    for (let column = 1; column <= right.length; column += 1) {
      const replaced = (previous[column - 1] as number) + (left[row - 1] === right[column - 1] ? 0 : 1)
      current.push(Math.min(replaced, (previous[column] as number) + 1, (current[column - 1] as number) + 1))
    }
    previous = current
  }
  return previous[right.length] as number
}
