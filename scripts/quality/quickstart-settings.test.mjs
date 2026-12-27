// node --test scripts/quality/*.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { generate, ROOT } from './env-reference.mjs'

/** Settings the starter fixes on purpose: its own services, paths and switches, which `.env` must not move. */
const FIXED = {
  MIRABASE_DEVELOPER_API: 'the starter is the developer API',
  MIRABASE_PORT: '`.env` sets the port published on the host; inside the container it stays 4010',
  MIRABASE_OBJECT_STORE_DRIVER: 'originals live in the data volume',
  MIRABASE_OBJECT_STORE_LOCAL_DIR: 'originals live in the data volume',
  MIRABASE_CAPTURE_ORIGIN_STORE: 'originals live in the data volume',
  MIRABASE_SEARCH_PROJECTION_STORE: 'this file starts no Qdrant',
  MIRABASE_PG_DENSE_SEARCH: 'this file starts no Qdrant',
  MIRABASE_ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS: 'the cleanup pace of a trial on one machine',
  MIRABASE_ORPHAN_UPLOAD_CLEANUP_BATCH_SIZE: 'the cleanup pace of a trial on one machine',
  MIRABASE_IDEMPOTENCY_SWEEP_BATCH_SIZE: 'the cleanup pace of a trial on one machine',
}

test('compose.quickstart.yml takes every common engine setting from .env', () => {
  const { curated } = generate()
  const pinned = []
  for (const line of readFileSync(join(ROOT, 'compose.quickstart.yml'), 'utf8').split('\n')) {
    const match = /^ {6}([A-Z][A-Z0-9_]+): *(\S.*)$/.exec(line)
    if (match === null || match[2].includes('${') || curated[match[1]]?.tier === undefined) continue
    if (['required', 'common'].includes(curated[match[1]].tier)) pinned.push(match[1])
  }
  const unexpected = [...new Set(pinned)].filter((name) => !Object.hasOwn(FIXED, name))
  assert.deepEqual(unexpected, [], 'a value in .env is ignored: write ${NAME:-default}, or say in FIXED why it is fixed')
})
