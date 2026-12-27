import type { AuthContext } from "../access/auth/index.js"
import type { Engine } from "../engine.js"

/**
 * A few seconds' memory of the reads that scan a whole Space and that pages poll: the processing summary
 * (`processing-progress.ts`) and the knowledge map (`knowledge-view.ts`).
 *
 * What a caller may see decides the answer, so an answer is kept per identity as a whole (`AuthContext`: person, key,
 * Space list, metadata scope, roles, capabilities, connection) and never handed to another one. What can change while
 * the identity stays the same is read again on every request with a few primary-key probes (`readStamp`), and an
 * answer with another stamp is not used:
 * - the Space's change number: a write, a move, a deletion or a change of labels is in the next read, on every
 *   instance; so is a processing step that writes an event;
 * - the row version (`xmin`) of that number: what the change feed does not tell its readers writes the row again (an
 *   Agent's private memory, a retry, a cancelled job, a memory changed while memory events are off), because whoever
 *   did it reads the status next. A Space that never had an event has no such row, and its answers are not kept;
 * - the Space's owner, the caller's membership with its read root, and the metadata scope of the key.
 *
 * Left to the time limit is only what none of these records, such as a job that starts or a rate. The caller checks
 * that the Space is visible before it asks here, as before.
 */
export const SPACE_READ_TTL_MS = 3_000

/** Answers kept per engine. The oldest go first. */
const MAX_ANSWERS = 500

type Answer = { readonly stamp: string; readonly at: number; readonly value: unknown }

const answersOf = new WeakMap<Engine, Map<string, Answer>>()

/** Undefined when the Space has no change number, so a change could not be told. */
async function readStamp(engine: Engine, auth: AuthContext, spaceId: string): Promise<string | undefined> {
  const row = (await engine.db.query<{ readonly stamp: string; readonly numbered: boolean }>(
    `/* space-read-stamp */ SELECT probe.stamp::text AS stamp, probe.stamp->0 <> 'null'::jsonb AS numbered FROM (SELECT jsonb_build_array(
       (SELECT jsonb_build_array(head.seq, head.xmin::text) FROM space_change_heads AS head WHERE head.tenant = $1 AND head.space_id = $2),
       (SELECT space.owner_principal_id FROM collections AS space WHERE space.tenant = $1 AND space.id = $2),
       (SELECT jsonb_build_array(acl.role, acl.read_root_node_id) FROM space_acl AS acl
         WHERE acl.tenant = $1 AND acl.space_id = $2 AND acl.principal_id = $3),
       (SELECT key.metadata_scope FROM api_keys AS key WHERE key.tenant = $1 AND key.id = $4)
     ) AS stamp) AS probe`,
    [auth.tenant_id, spaceId, auth.principal_id, auth.api_key?.key_id ?? null],
  )).rows[0]
  if (row === undefined) throw new TypeError("space read stamp returned no row")
  return row.numbered ? row.stamp : undefined
}

/**
 * `load`'s answer, or the one it gave this identity less than `SPACE_READ_TTL_MS` ago. `read` names the read with
 * everything besides identity and Space that shapes its answer. The stamp is taken before `load` runs, so a write
 * during the scan makes the next read scan again.
 */
export async function recentSpaceRead<T>(engine: Engine, auth: AuthContext, spaceId: string, read: string, load: () => Promise<T>): Promise<T> {
  const answers = answersOf.get(engine) ?? new Map<string, Answer>()
  answersOf.set(engine, answers)
  const key = JSON.stringify([read, spaceId, auth])
  const stamp = await readStamp(engine, auth, spaceId)
  if (stamp === undefined) return load()
  const at = Date.now()
  const kept = answers.get(key)
  // The key names the read, so the value has the type `load` gives.
  if (kept !== undefined && kept.stamp === stamp && at - kept.at < SPACE_READ_TTL_MS) return kept.value as T
  const value = await load()
  for (const [other, answer] of answers) if (at - answer.at >= SPACE_READ_TTL_MS) answers.delete(other)
  answers.delete(key)
  answers.set(key, { stamp, at, value })
  const oldest = answers.keys().next()
  if (answers.size > MAX_ANSWERS && oldest.done !== true) answers.delete(oldest.value)
  return value
}
