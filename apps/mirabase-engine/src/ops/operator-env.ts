/** The settings of a command that an operator runs beside a serving engine (`docker exec`, `kubectl exec`). */
import { applySecrets, readSecrets, starterStateDir } from "../starter/starter-state.js"

type Env = Readonly<Record<string, string | undefined>>

/**
 * The all-in-one image makes its settings, the database passwords among them, in `start.sh`; `docker exec` starts a
 * command without them. Says how to run it instead of naming the first variable that is missing.
 */
export function assertDeploymentSettings(env: Env): void {
  if (env["MIRABASE_STARTER_FORM"]?.trim() !== "all-in-one") return
  if (["MIRABASE_DATABASE_URL", "MIRABASE_MIGRATION_DATABASE_URL"].some((name) => (env[name]?.trim() ?? "") !== "")) return
  throw new Error("in the all-in-one container, put /opt/mirabase/all-in-one/start.sh run in front of the command")
}

/**
 * The environment with the secrets that the starter keeps in its data volume, as the serving engine has them. A
 * variable the deployment sets wins. Nothing is generated: without the file the environment stays as it is, and a
 * command that needs a secret has to refuse.
 */
export async function withStarterSecrets(env: Env): Promise<NodeJS.ProcessEnv> {
  const filled: NodeJS.ProcessEnv = { ...env }
  const root = env["MIRABASE_STORAGE_ROOT"]?.trim()
  const secrets = root === undefined || root === "" ? undefined : await readSecrets(starterStateDir(root))
  if (secrets !== undefined) applySecrets(filled, secrets)
  return filled
}
