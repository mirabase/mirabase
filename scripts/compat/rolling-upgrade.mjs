#!/usr/bin/env node
// Rehearses a rolling upgrade: the previous release and this checkout serve one database at the same time.
//
//   node scripts/compat/rolling-upgrade.mjs --previous <checkout of the previous release, built> \
//     --admin-url postgres://postgres:<password>@127.0.0.1:5432/mirabase \
//     --owner-url postgres://mirabase_owner:<password>@127.0.0.1:5432/mirabase \
//     --runtime-url postgres://mirabase_runtime:<password>@127.0.0.1:5432/mirabase [--current <checkout, built>]
//
// The database must be empty and hold the roles of `deploy/quickstart/initdb`; `.github/workflows/rolling-upgrade.yml`
// has the commands that prepare it and both checkouts.
//
//   1. The previous release opens the database, then serves the API without workers. Files, an edit and a conversation
//      are written through it, so their jobs wait in the queue.
//   2. `migrate-rolling.js` of this checkout migrates the database under the running release. If it refuses, a pending
//      migration is not declared backward compatible: the release needs a stopped upgrade, and the rehearsal ends there.
//   3. The previous API goes on reading and writing, and this checkout's API writes too.
//   4. A worker of the previous release processes the queue. Everything both APIs wrote must be published. Jobs of a
//      stage it does not know must still be waiting, untouched.
//   5. A worker of this checkout takes over, publishes one more file and must leave the queue empty, with nothing failed.
//   6. Both APIs find every file, and the previous release starts again on the migrated database, as after a rollback.
//
// When the previous release claims only the stages it knows (0.12.0 and later), a job of a made-up stage is queued ahead of
// everything else, and both workers must pass it by. `--unknown-stage` queues it for an older release too, which fails on
// it at every claim: that is how to see the rehearsal fail.
//
// The language model is the repository's stand-in (`examples/stub-model`) and embeddings are word hashes: no key, no
// download, no paid call. The rehearsal says nothing about quality.

import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/** A stage that no release has. */
const UNKNOWN_STAGE = 'stage_of_a_later_release'
const PORTS = { previous: 4031, current: 4032, model: 4033 }
const STEP_TIMEOUT_MS = 120_000

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const at = args.indexOf(name)
  return at === -1 ? fallback : args[at + 1]
}
const required = (name) => option(name) ?? fail(`${name} is required`)

function fail(message) {
  throw new Error(message)
}

const checkouts = { previous: resolve(required('--previous')), current: resolve(option('--current', '.')) }
const urls = { admin: required('--admin-url'), owner: required('--owner-url'), runtime: required('--runtime-url') }
const engineDir = (release) => join(checkouts[release], 'apps', 'mirabase-engine')
const pg = createRequire(join(engineDir('current'), 'package.json'))('pg')

const root = mkdtempSync(join(tmpdir(), 'mirabase-rolling-'))
const running = new Set()
const started = Date.now()
const say = (line) => console.log(`[${String(Math.round((Date.now() - started) / 1000)).padStart(3)} s] ${line}`)

const sharedEnv = {
  PATH: process.env.PATH, HOME: root,
  MIRABASE_DEVELOPER_API: 'on', MIRABASE_HOST: '127.0.0.1', MIRABASE_STORAGE_ROOT: join(root, 'storage'),
  MIRABASE_DATABASE_URL: urls.runtime, MIRABASE_JOB_NOTIFY_DATABASE_URL: urls.runtime, MIRABASE_MIGRATION_DATABASE_URL: urls.owner,
  MIRABASE_OBJECT_STORE_DRIVER: 'local', MIRABASE_OBJECT_STORE_LOCAL_DIR: join(root, 'storage', 'objects'), MIRABASE_CAPTURE_ORIGIN_STORE: 'object',
  MIRABASE_SEARCH_PROJECTION_STORE: 'pg', MIRABASE_PG_DENSE_SEARCH: 'on', MIRABASE_EMBEDDING: 'hash',
  MIRABASE_ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS: '3600', MIRABASE_ORPHAN_UPLOAD_CLEANUP_BATCH_SIZE: '100', MIRABASE_IDEMPOTENCY_SWEEP_BATCH_SIZE: '100',
  MIRABASE_WORKERS: '2', MIRABASE_DB_POOL_SIZE: '12',
  MIRABASE_KNOWLEDGE_MAP: 'on', MIRABASE_MEMORY_EVIDENCE: 'on', MIRABASE_MEMORY_LINKING: 'on',
  LLM_BASE_URL: `http://127.0.0.1:${PORTS.model}/v1`, LLM_MODEL: 'stub-answer', LLM_API_KEY: 'stub-not-a-secret',
  MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS: '0', MIRABASE_AUTO_DISTILL_DELAY_SECONDS: '0', MIRABASE_AUTO_CUES_DELAY_SECONDS: '0',
}

function start(name, script, { cwd = engineDir('current'), env = {}, scriptArgs = [] } = {}) {
  const child = spawn(process.execPath, [script, ...scriptArgs], { cwd, env: { ...sharedEnv, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  const process_ = { name, child, log: '', exit: undefined }
  const keep = (chunk) => { process_.log = (process_.log + String(chunk)).slice(-400_000) }
  child.stdout.on('data', keep)
  child.stderr.on('data', keep)
  process_.exited = new Promise((done) => child.on('exit', (code) => { process_.exit = code ?? 1; running.delete(process_); done(process_.exit) }))
  running.add(process_)
  return process_
}

async function stop(process_) {
  if (process_.exit !== undefined) return
  process_.child.kill('SIGTERM')
  const killer = setTimeout(() => process_.child.kill('SIGKILL'), 30_000)
  await process_.exited
  clearTimeout(killer)
}

async function waitFor(what, check, timeoutMs = STEP_TIMEOUT_MS) {
  const until = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value !== undefined && value !== false) return value
    if (Date.now() > until) fail(`timed out after ${timeoutMs / 1000} s waiting for ${typeof what === 'function' ? what() : what}`)
    await new Promise((next) => setTimeout(next, 500))
  }
}

async function healthy(process_, port) {
  await waitFor(`${process_.name} to start`, async () => {
    if (process_.exit !== undefined) fail(`${process_.name} stopped with exit code ${process_.exit}:\n${process_.log.split('\n').filter((line) => !line.includes('"level":"info"')).slice(-15).join('\n')}`)
    return fetch(`http://127.0.0.1:${port}/health`).then((response) => response.status === 200, () => false)
  })
}

const api = (release, secrets) => start(`the ${release} API`, 'dist/developer-server.js', {
  cwd: engineDir(release),
  env: { ...secrets, MIRABASE_ROLE: 'ingest,retriever', MIRABASE_PORT: String(PORTS[release]), MIRABASE_PUBLIC_BASE_URL: `http://127.0.0.1:${PORTS[release]}` },
})
// A worker serves /health only; it gets a port of its own so that it can run beside its API.
const worker = (release, secrets) => start(`the ${release} worker`, 'dist/developer-server.js', {
  cwd: engineDir(release),
  env: { ...secrets, MIRABASE_ROLE: 'worker', MIRABASE_PORT: String(PORTS[release] + 10), MIRABASE_PUBLIC_BASE_URL: `http://127.0.0.1:${PORTS[release] + 10}` },
})

async function call(release, key, method, path, body, headers = {}) {
  const text = typeof body === 'string'
  const response = await fetch(`http://127.0.0.1:${PORTS[release]}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'content-type': text ? 'text/markdown; charset=utf-8' : 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: text ? body : JSON.stringify(body) }),
  })
  const answer = await response.text()
  if (!response.ok) fail(`${release} API: ${method} ${path} answered ${response.status}: ${answer.slice(0, 400)}`)
  return answer === '' ? {} : JSON.parse(answer)
}

const TOPICS = ['aurora', 'basalt', 'cobalt', 'dahlia', 'ember', 'fjord', 'garnet', 'harbor', 'indigo', 'juniper']
/** The files the previous release writes before and after the migration, this checkout's, and one after the last old worker. */
const BY = { before: TOPICS.slice(0, 5), after: TOPICS.slice(5, 6), current: TOPICS.slice(6, 9), last: TOPICS.slice(9) }
const pathOf = (topic) => `/rolling/${topic}.md`
const textOf = (topic, day) => `# ${topic}\n\nThe ${topic} release ships on ${day}. Tina owns the ${topic} checklist and keeps it in the handbook.\n`

async function main() {
  const database = new pg.Client({ connectionString: urls.admin })
  await database.connect()
  const rows = async (sql, params) => (await database.query(sql, params)).rows
  const queue = () => rows(`SELECT stage, status, count(*)::int AS jobs, GREATEST(0, round(extract(epoch FROM min(run_after) - now())))::int AS due_in_seconds
     FROM jobs WHERE status IN ('queued', 'running', 'failed') GROUP BY 1, 2 ORDER BY 1, 2`)

  try {
    const model = start('the stand-in model', join(checkouts.current, 'examples', 'stub-model', 'server.mjs'), {
      env: { STUB_MODEL_PORT: String(PORTS.model), STUB_MODEL_DOCUMENTS: 'on' },
    })
    await waitFor('the stand-in model', () => fetch(`http://127.0.0.1:${PORTS.model}/v1/models`).then(() => true, () => model.exit !== undefined && fail(model.log)))

    // The starter's first start migrates, generates the deployment's secrets and opens a tenant with a key.
    const first = start('the previous release', 'dist/starter/main.js', {
      cwd: engineDir('previous'), env: { MIRABASE_PORT: String(PORTS.previous), MIRABASE_PUBLIC_BASE_URL: `http://127.0.0.1:${PORTS.previous}` },
    })
    await healthy(first, PORTS.previous)
    const printed = start('the key', 'dist/starter/main.js', { cwd: engineDir('previous'), scriptArgs: ['env'] })
    await printed.exited
    const key = /MIRABASE_API_KEY='?([^'\s]+)/u.exec(printed.log)?.[1] ?? fail(`no key in the starter's answer:\n${printed.log}`)
    await stop(first)
    const secrets = secretsEnv(JSON.parse(readFileSync(join(sharedEnv.MIRABASE_STORAGE_ROOT, 'starter', 'secrets.json'), 'utf8')))
    const types = async (release) => import(join(engineDir(release), 'dist', 'jobs', 'types.js'))
    const known = (await types('previous')).JOB_STAGES
    const added = (await types('current')).JOB_STAGES.filter((stage) => !known.includes(stage))
    const plantUnknown = 'KNOWN_STAGES_SQL' in await types('previous') || args.includes('--unknown-stage')
    say(`previous release ready; stages it does not know: ${added.length === 0 ? 'none' : added.join(', ')}`)

    let previous = api('previous', secrets)
    await healthy(previous, PORTS.previous)
    const spaceId = (await call('previous', key, 'GET', '/v2/spaces')).data?.[0]?.id ?? fail('no Space')
    const files = `/v2/spaces/${encodeURIComponent(spaceId)}/files?path=`
    const write = (release, topic, day, headers) => call(release, key, 'PUT', `${files}${encodeURIComponent(pathOf(topic))}`, textOf(topic, day), headers)
    if (plantUnknown) {
      await rows(
        `INSERT INTO jobs (id, tenant, entry_id, version_id, stage)
         SELECT 'job_unknown', tenant, 'entry_unknown', 'version_unknown', $1 FROM collections WHERE id = $2`, [UNKNOWN_STAGE, spaceId])
      added.push(UNKNOWN_STAGE)
    }
    for (const topic of BY.before) await write('previous', topic, 'Friday')
    await write('previous', 'aurora', 'Monday')
    await call('previous', key, 'POST', `/v2/spaces/${encodeURIComponent(spaceId)}/ingest`, {
      kind: 'conversation', session_id: 'rolling', messages: [{ role: 'user', content: 'I prefer short release notes.' }],
    })
    const waiting = (await rows("SELECT count(*)::int AS jobs FROM jobs WHERE status = 'queued'"))[0].jobs
    if (waiting === 0) fail('nothing is waiting in the queue: the rehearsal would prove nothing')
    say(`the previous API wrote 5 files, an edit and a conversation; ${waiting} jobs wait`)

    const migration = start('the rolling migration', 'dist/migrate-rolling.js', { env: secrets })
    const code = await migration.exited
    if (code === 3) {
      say(`a pending migration is not declared backward compatible: this upgrade needs a stop.\n${tail(migration)}`)
      console.log('::notice title=Rolling upgrade::A pending migration is not backward compatible, so the next release needs a stopped upgrade. Say so under "Migrations" in the changelog.')
      return
    }
    if (code !== 0) fail(`migrate-rolling.js stopped with exit code ${code}:\n${tail(migration)}`)
    say('migrated under the running release')

    for (const topic of BY.after) await write('previous', topic, 'Friday')
    const current = api('current', secrets)
    await healthy(current, PORTS.current)
    for (const topic of BY.current) await write('current', topic, 'Friday')
    await write('current', 'basalt', 'Monday')
    say('both APIs wrote after the migration')

    /** Waits until `process_` has emptied the queue of everything but `except`. */
    const drained = async (process_, except) => {
      let depth = []
      let told = Date.now()
      await waitFor(() => `${process_.name} to finish its work; the queue still holds ${JSON.stringify(depth)}\n${tail(process_)}`, async () => {
        if (process_.exit !== undefined) fail(`${process_.name} stopped with exit code ${process_.exit}:\n${tail(process_)}`)
        depth = await queue()
        const failed = depth.filter((row) => row.status === 'failed')
        if (failed.length > 0) fail(`jobs failed: ${JSON.stringify(failed)}`)
        if (depth.every((row) => except.includes(row.stage))) return true
        if (Date.now() - told > 15_000) {
          told = Date.now()
          say(`${process_.name} is still working: ${JSON.stringify(depth)}`)
        }
        return false
      })
      // A worker can get through its queue and still fail on one job at every claim: another loop holds that job for a moment.
      const errors = process_.log.split('\n').filter((line) => line.includes('"event":"worker.loop_error"'))
      if (errors.length > 0) fail(`${process_.name} finished its work, but its loop failed ${errors.length} times; the first:\n${errors[0].slice(0, 600)}`)
    }
    const oldWorker = worker('previous', secrets)
    await drained(oldWorker, added)
    const unpublished = await rows(
      `SELECT node.name, version.status FROM path_nodes node JOIN entries entry ON entry.id = node.entry_id
         JOIN versions version ON version.id = entry.latest_version_id
        WHERE node.entry_id IS NOT NULL AND (version.status <> 'published' OR entry.current_version_id IS DISTINCT FROM entry.latest_version_id)`)
    if (unpublished.length > 0) fail(`not published by the previous worker: ${JSON.stringify(unpublished)}`)
    const left = await rows("SELECT stage, attempts FROM jobs WHERE status = 'queued'")
    if (left.some((row) => !added.includes(row.stage) || row.attempts > 0)) fail(`the previous worker touched work it does not know: ${JSON.stringify(left)}`)
    say(`the previous worker published everything both APIs wrote; left for the new worker: ${left.length}`)
    await stop(oldWorker)

    for (const topic of BY.last) await write('previous', topic, 'Friday')
    await drained(worker('current', secrets), [UNKNOWN_STAGE])
    const planted = (await rows('SELECT status, attempts, claim_sequence::int AS claims FROM jobs WHERE stage = $1', [UNKNOWN_STAGE]))[0]
    if (plantUnknown && (planted?.status !== 'queued' || planted.attempts !== 0 || planted.claims !== 0)) fail(`a worker took a job of a stage it does not know: ${JSON.stringify(planted)}`)
    say(`the new worker published the last file and left nothing${plantUnknown ? ' but the job of the made-up stage' : ''} in the queue; nothing failed`)

    const find = async (release) => {
      for (const topic of TOPICS) {
        const day = topic === 'aurora' || topic === 'basalt' ? 'Monday' : 'Friday'
        const found = await call(release, key, 'POST', '/v2/retrieval/search', { query: `When does the ${topic} release ship?`, space_ids: [spaceId] })
        const text = JSON.stringify(found)
        if (!text.includes(pathOf(topic)) || !text.includes(`${topic} release ships on ${day}`)) fail(`${release} API: ${pathOf(topic)} is not found with its current text (${day})`)
      }
    }
    await find('previous')
    await find('current')
    say(`both APIs find all ${TOPICS.length} files with their current text`)

    await stop(previous)
    previous = api('previous', secrets)
    await healthy(previous, PORTS.previous)
    await find('previous')
    say('the previous release starts again on the migrated database: a rollback works')
  } finally {
    await Promise.all([...running].map(stop))
    await database.end()
    rmSync(root, { recursive: true, force: true })
  }
}

const tail = (process_) => process_.log.split('\n').filter((line) => line.trim() !== '' && !line.includes('"level":"info"')).slice(-15).join('\n')

/** The secrets the starter generated, as every process of a deployment gets them (`starter/starter-state.ts`). */
function secretsEnv(stored) {
  return {
    MIRABASE_API_KEY: stored.operatorKey,
    MIRABASE_OBJECT_STORE_KEY_SECRET: stored.objectKeySecret,
    MIRABASE_ACCOUNT_MEMORY_KEY_SECRET: stored.memoryKeySecret,
    ...(stored.apiKeySealKeys === undefined ? {} : { MIRABASE_API_KEY_SEAL_KEYS: stored.apiKeySealKeys }),
  }
}

main().catch((error) => {
  console.error(`rolling upgrade rehearsal failed: ${error.message}`)
  process.exitCode = 1
})
