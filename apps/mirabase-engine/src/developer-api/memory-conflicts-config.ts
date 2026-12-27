type Env = Readonly<Record<string, string | undefined>>

/**
 * `MIRABASE_MEMORY_CONFLICTS`: whether this deployment compares a memory that was just saved with the nearest ones
 * already there (`ingest/memory-conflicts.ts`), one short call of the distillation model per saved memory. Off by
 * default; read only when the developer API is on; accepts only the literals `on` and `off`.
 *
 * The switch alone changes nothing in a Space: its owner says what happens there (`extraction.conflicts`,
 * `memory-model/extraction-settings.ts`). Account memories have no Space and are only ever told apart, never replaced.
 */
export const MEMORY_CONFLICTS_ENV = "MIRABASE_MEMORY_CONFLICTS"

/** True for a value that is neither `on` nor `off`, for the caller's startup error. */
export function invalidMemoryConflictsSwitch(env: Env): boolean {
  return !["", "on", "off"].includes(env[MEMORY_CONFLICTS_ENV]?.trim() ?? "")
}

/** Runtime check: both switches must be the literal `on`. */
export function memoryConflictsEnabled(env: Env): boolean {
  return env["MIRABASE_DEVELOPER_API"]?.trim() === "on" && env[MEMORY_CONFLICTS_ENV]?.trim() === "on"
}
