import { afterEach, expect, test } from "vitest"

import { KEY_ROTATION_REBINDS_WORK_ENV } from "./key-rotation-config.js"
import { FILE_ENV } from "./file-test-support.js"
import { column, createHook, openWebhookWorld, send, type WebhookWorld } from "./webhook-test-support.js"
import { ok } from "./write-root-test-support.js"

// `POST /v2/api-keys/{id}/rotate` and the work bound to the old key.
// Off (the default): the webhook stays on the revoked key and is disabled at its next delivery, as before.
// On: the replacement inherits the webhooks and unstarted tree jobs, as the team settlement always did.

let world: WebhookWorld | undefined

afterEach(async () => {
  await world?.fixture.close()
  world = undefined
})

type Rebound = {
  readonly previous: string
  readonly next: string
  readonly bound: string | undefined
  /** `key_id` of the seeded tree jobs by id: one queued, one running, one already finished. */
  readonly jobs: Readonly<Record<string, string | null>>
}

async function rotateUnderHook(env: Readonly<Record<string, string>>): Promise<Rebound> {
  world = await openWebhookWorld({ engineEnv: env })
  const other = await world.fixture.seedKey({ principalId: "principal-alice" })
  const hook = await createHook(world)
  const previous = await column<string>(world, "SELECT key_id AS value FROM webhooks WHERE id = $1", [hook.id])
  if (previous === undefined) throw new Error("webhook has no key")
  // Tree jobs of the same key: queued and running ones follow the key, a finished one keeps the key it ran with.
  await world.fixture.admin.query(
    `INSERT INTO tree_jobs (tenant, id, space_id, kind, principal_id, key_id, request, status, finished_at, next_run_at)
     SELECT hook.tenant, job.id, hook.space_id, 'delete', hook.principal_id, hook.key_id,
            CASE WHEN job.status = 'succeeded' THEN NULL ELSE '{"op":"delete","path":"/x"}'::jsonb END,
            job.status, CASE WHEN job.status = 'succeeded' THEN now() END, now() + interval '1 hour'
       FROM webhooks AS hook,
            (VALUES ('tjb_queued', 'queued'), ('tjb_running', 'running'), ('tjb_done', 'succeeded')) AS job (id, status)
      WHERE hook.id = $1`,
    [hook.id],
  )
  const rotated = await ok<{ readonly id: string }>(
    await send(world, "POST", `/v2/api-keys/${previous}/rotate`, undefined, other.token, { "idempotency-key": "rotate-rebind" }),
  )
  const bound = await column<string>(world, "SELECT key_id AS value FROM webhooks WHERE id = $1", [hook.id])
  const jobs = Object.fromEntries((await world.fixture.admin.query<{ readonly id: string; readonly key_id: string | null }>(
    "SELECT id, key_id FROM tree_jobs WHERE id IN ('tjb_queued', 'tjb_running', 'tjb_done') ORDER BY id",
  )).rows.map((job) => [job.id, job.key_id]))
  return { previous, next: rotated.id, bound, jobs }
}

test("off by default: rotation leaves the webhook and tree jobs on the old key", async () => {
  const { previous, next, bound, jobs } = await rotateUnderHook(FILE_ENV)
  expect(next).not.toBe(previous)
  expect(bound).toBe(previous)
  expect(jobs).toEqual({ tjb_done: previous, tjb_queued: previous, tjb_running: previous })
}, 120_000)

test("on: rotation moves the webhook and unfinished tree jobs to the replacement key", async () => {
  const { previous, next, bound, jobs } = await rotateUnderHook({ ...FILE_ENV, [KEY_ROTATION_REBINDS_WORK_ENV]: "on" })
  expect(next).not.toBe(previous)
  expect(bound).toBe(next)
  expect(jobs).toEqual({ tjb_done: previous, tjb_queued: next, tjb_running: next })
}, 120_000)
