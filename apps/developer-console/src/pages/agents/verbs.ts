/**
 * What the verbs of an agent and of an API key do (`VERBS.agent`, `VERBS.key` in `x/registry.ts`). Read on first use
 * by `x/verb-loaders.ts`. Both run on a row of the list (`AgentSource`).
 *
 * Revoking cannot be taken back: `revoke` asks first (`confirm`) and is never held.
 */
import type { Verb } from "../../x/registry.ts"
import type { AgentSource } from "./contract.ts"

export const AGENT_VERBS: readonly Verb<AgentSource>[] = []
export const KEY_VERBS: readonly Verb<AgentSource>[] = []
