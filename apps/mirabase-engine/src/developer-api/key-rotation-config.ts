type Env = Readonly<Record<string, string | undefined>>

/**
 * `MIRABASE_ROTATION_REBINDS_WORK` (`on`/`off`, default `off`): whether an open-core rotation
 * (`POST /v2/api-keys/{id}/rotate`) moves the old key's webhooks and queued or running tree jobs to the new key, as
 * the hosted team settlement always does. Off, they keep the old key: a webhook is disabled at its next delivery
 * (`credential_revoked`) and a tree job fails at its next chunk. Validated at startup (`config.ts`), read per rotation.
 */
export const KEY_ROTATION_REBINDS_WORK_ENV = "MIRABASE_ROTATION_REBINDS_WORK"

/** Undefined when the value is valid. */
export function invalidKeyRotationRebindsWork(env: Env): string | undefined {
  const value = env[KEY_ROTATION_REBINDS_WORK_ENV]?.trim()
  return value === undefined || value === "" || value === "on" || value === "off" ? undefined : KEY_ROTATION_REBINDS_WORK_ENV
}

export function keyRotationRebindsWork(env: Env): boolean {
  return env[KEY_ROTATION_REBINDS_WORK_ENV]?.trim() === "on"
}
