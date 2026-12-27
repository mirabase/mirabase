/**
 * The database for a command that an operator runs beside a serving engine (`docker exec`, `kubectl exec`). Such a
 * command opens only what it uses: `createEngine` also needs models, files and every secret, and refuses without them.
 */
import type { Db } from "@mirabase/database"

import { createChangeFeed } from "../change-feed/feed.js"
import { openDb } from "../db/db.js"
import { developerApiEnabled } from "../developer-api/config.js"
import { bindDbToTenant, PROCESS_FALLBACK_TENANT } from "../engine.js"
import { assertDeploymentSettings, withStarterSecrets } from "./operator-env.js"

type Env = Readonly<Record<string, string | undefined>>

/** The tenant that statements without a scope of their own are bound to, as in the engine. */
export function operatorTenant(env: Env): string {
  return env["MIRABASE_TENANT"]?.trim() ?? PROCESS_FALLBACK_TENANT
}

/** The database and nothing else. Changes made through it are not reported in the change feed. */
export async function openOperatorDb(env: Env): Promise<Db> {
  assertDeploymentSettings(env)
  return bindDbToTenant(await openDb(), operatorTenant(env))
}

/**
 * The database for a command that changes content: with the developer API on, the changes reach the change feed and the
 * webhooks. Stored events are keyed with `MIRABASE_API_KEY` (`memory_ref`); without it the feed would make up a key, so
 * this refuses.
 */
export async function openOperatorDbForChanges(env: Env): Promise<Db> {
  assertDeploymentSettings(env)
  const filled = await withStarterSecrets(env)
  if (developerApiEnabled(filled) && (filled["MIRABASE_API_KEY"]?.trim() ?? "") === "") {
    throw new Error("MIRABASE_API_KEY is not set; change events are keyed with it, so nothing was changed")
  }
  return bindDbToTenant(createChangeFeed(filled).instrument(await openDb()), operatorTenant(filled))
}
