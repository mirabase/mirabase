import { randomBytes } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

/**
 * Files the starter deployment keeps in its data volume, under `<MIRABASE_STORAGE_ROOT>/starter/` (mode 0700):
 *
 * - `secrets.json`: the secrets a deployment must keep for the life of its data, generated on the first start. The
 *   object-store key secret derives object names, so a new one would orphan every stored original. The ring that seals
 *   API keys so they can be shown again (`MIRABASE_API_KEY_SEAL_KEYS`) is added to a file written before it existed;
 *   losing it only means keys issued until then cannot be shown again. So is the key that encrypts the signing secrets
 *   of webhooks (`MIRABASE_DEVELOPER_WEBHOOK_SECRET_KEY`), without which webhooks are off; losing it means the webhooks
 *   made until then deliver nothing more.
 * - `credentials.json`: the API address and the root key of the local tenant, written once when the tenant is opened.
 *   The database holds only the key's hash; this file is the only copy of the plaintext.
 *
 * Both files are 0600 and written atomically (temporary file, then rename).
 */

export type StarterSecrets = {
  readonly operatorKey: string
  readonly objectKeySecret: string
  readonly memoryKeySecret: string
  /** `MIRABASE_API_KEY_SEAL_KEYS`. Absent only in a file read by a side command before the serving engine added it. */
  readonly apiKeySealKeys?: string
  /** `MIRABASE_DEVELOPER_WEBHOOK_SECRET_KEY`. Absent in the same case. */
  readonly webhookSecretKey?: string
}

export type StarterCredentials = {
  readonly api_url: string
  readonly api_key: string
  readonly tenant_id: string
  readonly space_id: string
  readonly key_id: string
}

/** Environment variables that the starter fills from `secrets.json` when the deployment does not set them. */
const SECRET_ENV: Readonly<Record<keyof StarterSecrets, string>> = {
  operatorKey: "MIRABASE_API_KEY",
  objectKeySecret: "MIRABASE_OBJECT_STORE_KEY_SECRET",
  memoryKeySecret: "MIRABASE_ACCOUNT_MEMORY_KEY_SECRET",
  apiKeySealKeys: "MIRABASE_API_KEY_SEAL_KEYS",
  webhookSecretKey: "MIRABASE_DEVELOPER_WEBHOOK_SECRET_KEY",
}

/** The secrets every `secrets.json` has had from the start. */
const REQUIRED_SECRETS = ["operatorKey", "objectKeySecret", "memoryKeySecret"] as const

/** Secrets that came later. They are added to an older file, and an operator may turn off what each one is for. */
const ADDED_SECRETS = {
  /** A one-key seal ring in the form `MIRABASE_API_KEY_SEAL_KEYS` takes. */
  apiKeySealKeys: () => `k1:${randomBytes(32).toString("base64")}`,
  webhookSecretKey: () => randomBytes(32).toString("base64"),
} satisfies Partial<Record<keyof StarterSecrets, () => string>>

/** The secrets of `ADDED_SECRETS` that a file does not have, newly generated. */
function missingSecrets(existing: Partial<StarterSecrets>): Partial<StarterSecrets> {
  return Object.fromEntries(Object.entries(ADDED_SECRETS)
    .filter(([field]) => !existing[field as keyof typeof ADDED_SECRETS]).map(([field, generate]) => [field, generate()]))
}

/** A new set of secrets, written nowhere. */
export function newSecrets(): StarterSecrets {
  return {
    operatorKey: randomBytes(24).toString("hex"),
    objectKeySecret: randomBytes(32).toString("hex"),
    memoryKeySecret: randomBytes(32).toString("hex"),
    ...missingSecrets({}),
  }
}

export function starterStateDir(storageRoot: string): string {
  return join(storageRoot, "starter")
}

/** Single-quoted for a POSIX shell. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

async function writePrivateJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  await rename(temporary, path)
}

async function readJson(path: string): Promise<unknown> {
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    // Node's own error quotes the start of the text, which here is a secret: it is neither repeated nor kept as cause.
    throw new Error(`${path} is not valid JSON`)
  }
}

function isRecordOfStrings(value: unknown, keys: readonly string[]): value is Record<string, string> {
  if (typeof value !== "object" || value === null) return false
  return keys.every((key) => typeof (value as Record<string, unknown>)[key] === "string" && (value as Record<string, string>)[key] !== "")
}

/**
 * Reads `secrets.json` without creating it: for the commands that run beside a serving engine (`redistill`) and need
 * the same secrets to open the same data. Undefined before the first start.
 */
export async function readSecrets(dir: string): Promise<StarterSecrets | undefined> {
  const path = join(dir, "secrets.json")
  const existing = await readJson(path)
  if (existing === undefined) return undefined
  if (!isRecordOfStrings(existing, REQUIRED_SECRETS)) {
    throw new Error(`${path} exists but is not a starter secrets file; restore it from a backup or remove the data volume`)
  }
  return existing as StarterSecrets
}

/** Reads `secrets.json`, or creates it on the first start. A file that exists but does not parse stops the start. */
export async function loadOrCreateSecrets(dir: string): Promise<{ readonly secrets: StarterSecrets; readonly created: boolean }> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, "secrets.json")
  const existing = await readSecrets(dir)
  if (existing !== undefined) {
    const missing = missingSecrets(existing)
    if (Object.keys(missing).length === 0) return { secrets: existing, created: false }
    // Written by an earlier starter: add what it lacks, keeping every other secret as it is.
    const upgraded: StarterSecrets = { ...existing, ...missing }
    await writePrivateJson(path, upgraded)
    return { secrets: upgraded, created: false }
  }
  const secrets = newSecrets()
  await writePrivateJson(path, secrets)
  return { secrets, created: true }
}

/**
 * Sets each secret variable the environment leaves unset. A variable the deployment sets wins, so an operator can
 * move to managed secrets without changing the starter. Two secrets an operator may turn off with an empty value, so
 * they are filled only when the variable is absent: `MIRABASE_API_KEY_SEAL_KEYS` (keys are then shown only once) and
 * `MIRABASE_DEVELOPER_WEBHOOK_SECRET_KEY` (webhooks are then off).
 */
export function applySecrets(env: NodeJS.ProcessEnv, secrets: StarterSecrets): void {
  for (const [field, name] of Object.entries(SECRET_ENV) as [keyof StarterSecrets, string][]) {
    const value = secrets[field]
    if (value === undefined) continue
    const current = env[name]
    if (field in ADDED_SECRETS ? current === undefined : current === undefined || current.trim() === "") env[name] = value
  }
}

export async function readCredentials(dir: string): Promise<StarterCredentials | undefined> {
  const value = await readJson(join(dir, "credentials.json"))
  if (value === undefined) return undefined
  if (!isRecordOfStrings(value, ["api_url", "api_key", "tenant_id", "space_id", "key_id"])) {
    throw new Error(`${join(dir, "credentials.json")} is not a starter credentials file`)
  }
  return value as StarterCredentials
}

export async function writeCredentials(dir: string, credentials: StarterCredentials): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writePrivateJson(join(dir, "credentials.json"), credentials)
}
