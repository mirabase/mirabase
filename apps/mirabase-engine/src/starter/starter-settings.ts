import { createContextPlannerFromEnv } from "../adapters/context-planner.js"
import { createEmbedderFromEnv } from "../adapters/embedding.js"
import { answerStageLlmEnv, sideStageLlmEnv } from "../adapters/llm-protocol.js"
import {
  createAnswerProviderFromEnv,
  createEventClassifierFromEnv,
  createFactExtractorFromEnv,
  createInsightProviderFromEnv,
  roleImplementation,
} from "../adapters/llm.js"
import { createParserAdaptersFromEnv } from "../adapters/parsers.js"
import { checkProviderPluginPaths, PROVIDER_PLUGINS_ENV } from "../adapters/registry/plugins.js"
import { BUILT_IN_PROVIDER_IDS, type ProviderPort } from "../adapters/registry/registry.js"
import { createRerankerFromEnv } from "../adapters/rerank.js"
import { resolveHttpDrainMs } from "../bootstrap/http-drain.js"
import { resolveListenPort } from "../bootstrap/listen-port.js"
import { checkSecretStrength } from "../bootstrap/secret-strength.js"
import { startupFailureText } from "../bootstrap/startup-failure.js"
import { cloudStartupConfigProblems } from "../cloud-api/startup-config.js"
import { resolveRuntimePoolSize } from "../db/db-config.js"
import { developerApiEnabled } from "../developer-api/config.js"
import { knowledgeOntologyMode } from "../developer-api/knowledge-ontology-config.js"
import { autoDistillEnabled } from "../ingest/auto-distill-switch.js"
import { resolveWorkerLanes } from "../jobs/worker-connections.js"
import { resolveWorkerCount } from "../jobs/worker-pool.js"
import { historyRetentionDays } from "../lifecycle/history-retention.js"
import { processingRetentionDays } from "../lifecycle/processing-record-retention.js"
import { checkSettings } from "../settings/check.js"
import { applySecrets, newSecrets } from "./starter-state.js"

/** A setting that the server refuses. The message is the engine's own text about its settings, made to be shown whole. */
export class StarterSettingsError extends Error {
  override readonly name = "StarterSettingsError"
}

/**
 * Checks what the server (`server-runtime.ts`, `engine.ts`) refuses in the settings that people write in `.env`: the
 * typed settings, workers and pool, the port, the drain time, the secrets, the developer API with its switches and
 * limits, the object store, retention, the models and the plugin paths. The starter calls it before the migration, so
 * that such a mistake does not leave the database on the new version without a server. It opens no connection. The
 * server still checks everything, including the settings not named here.
 */
export async function refuseServerSettings(env: NodeJS.ProcessEnv): Promise<void> {
  // A set: several checks read the same setting and refuse it in the same words.
  const problems = new Set<string>(checkSettings(env).refused.map(startupFailureText))
  const attempt = async (check: () => unknown): Promise<void> => {
    try {
      await check()
    } catch (error) {
      problems.add(startupFailureText(error))
    }
  }
  await attempt(() => resolveWorkerLanes(env, resolveRuntimePoolSize(env), resolveWorkerCount(env)))
  await attempt(() => resolveListenPort(env))
  await attempt(() => resolveHttpDrainMs(env))
  await attempt(() => checkSecretStrength(env, "refuse", () => undefined))
  // The starter fills in the secrets that are not set later; any valid ones do for the check.
  const complete = { ...env }
  applySecrets(complete, newSecrets())
  for (const problem of cloudStartupConfigProblems(complete, { processesJobs: true })) problems.add(startupFailureText(problem))
  await attempt(() => autoDistillEnabled(env))
  await attempt(() => knowledgeOntologyMode(env))
  await attempt(() => historyRetentionDays(env))
  await attempt(() => processingRetentionDays(env))
  await attempt(() => checkProviderPluginPaths(env))
  for (const build of modelAdapters(env)) await attempt(build)
  if (problems.size === 0) return
  const all = [...problems]
  throw new StarterSettingsError(all.length === 1 ? all[0] : `${String(all.length)} settings are invalid:\n${all.map((problem) => `  ${problem}`).join("\n")}`)
}

/**
 * The model adapters as `createEngine` builds them. Building one reads settings and calls nothing. Two things are left
 * to the server: a name that a plugin may register, because only running the plugin's file tells, and the keys of the
 * embedder and the reranker when they arrive on standard input.
 */
function modelAdapters(env: NodeJS.ProcessEnv): readonly (() => unknown)[] {
  const developer = developerApiEnabled(env)
  const plugins = (env[PROVIDER_PLUGINS_ENV]?.trim() ?? "") !== ""
  const left = (port: ProviderPort, name = ""): boolean => plugins && name !== "" && !BUILT_IN_PROVIDER_IDS[port].includes(name)
  const role = (port: "answer" | "distill" | "classify"): boolean => !left(port, roleImplementation(port, env))
  const chosen = (variable: string): string | undefined => env[variable]?.trim().toLowerCase()
  const keysOnStdin = env["MIRABASE_SECRETS_STDIN"] === "1"
  // Without these choices when a plugin may have the name: what stands next to them is still checked.
  const known = { ...env }
  for (const [variable, port] of [["MIRABASE_RERANK_FALLBACK", "rerank"], ["MIRABASE_OCR", "ocr"], ["MIRABASE_ASR", "asr"]] as const) {
    if (left(port, chosen(variable))) delete known[variable]
  }
  return [
    ...(role("answer") ? [() => createAnswerProviderFromEnv(answerStageLlmEnv(env, { developer }))] : []),
    ...(role("distill") ? [() => createFactExtractorFromEnv(sideStageLlmEnv(env))] : []),
    ...(role("classify") ? [() => createEventClassifierFromEnv(sideStageLlmEnv(env))] : []),
    () => createInsightProviderFromEnv(sideStageLlmEnv(env)),
    ...(developer ? [() => createContextPlannerFromEnv(env, {})] : []),
    ...(keysOnStdin || left("embedding", chosen("MIRABASE_EMBEDDING")) ? [] : [() => createEmbedderFromEnv(env)]),
    ...(keysOnStdin || left("rerank", chosen("MIRABASE_RERANK")) ? [] : [() => createRerankerFromEnv(known)]),
    () => createParserAdaptersFromEnv(known),
  ]
}
