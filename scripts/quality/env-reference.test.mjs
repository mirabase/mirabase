// node --test scripts/quality/*.test.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SETTINGS } from '../../apps/mirabase-engine/src/settings/definitions.ts'
import { CLIENT_NAMES, descriptionProblems, EXAMPLE_PATH, generate, KNOWN_NAMES_PATH, knownNames, REFERENCE_PATH, ROOT, tierProblems, typedEntries, typedProblems } from './env-reference.mjs'

const scanned = (runtime, testOnly = []) => ({
  runtime: runtime.map((name) => ({ name })),
  testOnly: testOnly.map((name) => ({ name })),
})

test('accepts runtime variables with a tier and a description', () => {
  const curated = { A_ONE: { tier: 'common', description: 'one' } }
  assert.deepEqual(tierProblems(scanned(['A_ONE']), curated), [])
  assert.deepEqual(descriptionProblems(scanned(['A_ONE']), curated), [])
})

test('reports a missing or unknown tier', () => {
  const problems = tierProblems(scanned(['A_ONE', 'A_TWO']), { A_TWO: { tier: 'sometimes' } })
  assert.equal(problems.length, 2)
  assert.match(problems[0], /^A_ONE: no tier/)
  assert.match(problems[1], /^A_TWO: no tier/)
})

test('reports a hosted-only variable marked required', () => {
  const problems = tierProblems(scanned(['A_ONE']), { A_ONE: { tier: 'required' } }, ['A_ONE'])
  assert.deepEqual(problems, ['A_ONE: a Mirabase Cloud setting cannot be required'])
})

test('reports a test-only variable with a tier', () => {
  const problems = tierProblems(scanned([], ['A_ONE']), { A_ONE: { tier: 'common' } })
  assert.deepEqual(problems, ['A_ONE: only tests read it, so it has no tier'])
})

test('reports a missing or empty description', () => {
  const curated = { A_TWO: { description: '' }, A_THREE: { description: '  ' } }
  const problems = descriptionProblems(scanned(['A_ONE', 'A_TWO', 'A_THREE']), curated)
  assert.deepEqual(problems.map((problem) => problem.split(':')[0]), ['A_ONE', 'A_TWO', 'A_THREE'])
})

test('excuses a variable listed in undescribed', () => {
  assert.deepEqual(descriptionProblems(scanned(['A_ONE']), {}, ['A_ONE']), [])
})

test('reports an undescribed name that now has a description or is no longer read', () => {
  const curated = { A_ONE: { description: 'one' } }
  const problems = descriptionProblems(scanned(['A_ONE']), curated, ['A_ONE', 'A_GONE'])
  assert.equal(problems.length, 2)
  assert.match(problems[0], /^A_ONE: has a description/)
  assert.match(problems[1], /^A_GONE: listed in undescribed/)
})

test('a typed setting brings its default and allowed values', () => {
  const typed = typedEntries({
    A_ONE: { kind: 'integer', min: 0, max: 9, default: 3, zero: 'off', tier: 'common', description: 'one' },
    A_TWO: { kind: 'text', tier: 'advanced', description: 'two' },
  })
  assert.deepEqual(typed.A_ONE, { description: 'one', tier: 'common', default: '3', values: 'integer from 0 (off) to 9' })
  assert.equal(typed.A_TWO.default, null)
})

test('reports a typed setting nobody reads or that is described twice', () => {
  const problems = typedProblems(scanned(['A_ONE']), { A_ONE: { description: 'again' } }, { A_ONE: {}, A_GONE: {} })
  assert.deepEqual(problems.map((problem) => problem.split(':')[0]), ['A_ONE', 'A_GONE'])
})

test('the committed reference shows every typed setting as the engine defines it', () => {
  const output = generate()
  assert.deepEqual(typedProblems(output.result, output.handWritten), [])
  const committed = readFileSync(join(ROOT, REFERENCE_PATH), 'utf8').split('\n')
  for (const [name, entry] of Object.entries(typedEntries())) {
    const row = committed.findLast((line) => line.startsWith(`| \`${name}\` |`)) ?? ''
    assert.ok(row.includes(` ${entry.values} |`), `${name}: ${entry.values}`)
    if (entry.default !== null) assert.ok(row.includes(` \`${entry.default}\` |`), `${name}: default ${entry.default}`)
  }
})

test('a typed setting the reference marks as secret keeps its value out of messages', () => {
  for (const entry of generate().result.runtime.filter((candidate) => candidate.secret && Object.hasOwn(SETTINGS, candidate.name))) {
    assert.equal(SETTINGS[entry.name].secret, true, entry.name)
  }
})

test('the committed files are what the generator writes', () => {
  const output = generate()
  for (const [path, text] of [[REFERENCE_PATH, output.reference], [EXAMPLE_PATH, output.example], [KNOWN_NAMES_PATH, output.known]]) {
    assert.ok(readFileSync(join(ROOT, path), 'utf8') === text, `${path} is stale; run \`pnpm env:reference\``)
  }
})

test('the start knows the names of the engine and of the rest of a deployment, apart, and no stubs', () => {
  const { engine, deployment } = knownNames(generate().result)
  assert.ok(engine.includes('MIRABASE_WORKERS'))
  // A Compose file, the installer, the CLI, the tests.
  for (const name of ['MIRABASE_IMAGE', 'MIRABASE_SETUP_MODELS', 'MIRABASE_MANAGEMENT_KEY', 'MIRABASE_TEST_PG_URL']) {
    assert.ok(deployment.includes(name) && !engine.includes(name), name)
  }
  // Only a README of an SDK and an example name these.
  for (const name of ['MIRABASE_WEBHOOK_SECRET', 'MIRABASE_WRITE_TOOL']) assert.ok(!engine.includes(name) && !deployment.includes(name), name)
  assert.deepEqual(engine.filter((name) => deployment.includes(name)), [])
  assert.deepEqual([...engine, ...deployment].filter((name) => !/^MIRABASE_[A-Z0-9_]*[A-Z0-9]$/.test(name) || name === 'MIRABASE_WORKER'), [])
})

test('every client name written by hand is still read by a client', () => {
  // The agent hooks are not in this repository; their page documents what they read.
  const hooks = readFileSync(join(ROOT, 'docs/integrations/claude-code.md'), 'utf8')
  const sources = hooks + execFileSync('git', ['ls-files', '-z', 'clients', 'integrations', 'examples'], { cwd: ROOT, encoding: 'utf8' }).split('\0')
    .filter((file) => /\.(?:go|ts|js|mjs|sh|py)$/.test(file) && !/(?:\.test\.|_test\.)/.test(file)).map((file) => readFileSync(join(ROOT, file), 'utf8')).join('\n')
  assert.deepEqual(CLIENT_NAMES.filter((name) => !new RegExp(`\\b${name}\\b`).test(sources)), [])
})

test('every name a client or an example reads is known', () => {
  const { engine, deployment } = knownNames(generate().result)
  const known = new Set([...engine, ...deployment])
  const files = execFileSync('git', ['ls-files', '-z', 'clients', 'integrations', 'examples'], { cwd: ROOT, encoding: 'utf8' }).split('\0')
    .filter((file) => !/(?:\.test\.|_test\.|(?:^|\/)tests?\/)/.test(file))
  // In code: `process.env.NAME`, a quoted name, `$NAME`. In an example's `.env.example`: a line that sets it.
  const read = files.flatMap((file) => {
    const pattern = file.endsWith('.env.example') ? /^#?\s*(MIRABASE_[A-Z0-9_]*[A-Z0-9])=/gm
      : /\.(?:go|ts|js|mjs|sh|py)$/.test(file) ? /(?:\benv\.|["'`]|\$\{?)(MIRABASE_[A-Z0-9_]*[A-Z0-9])(?![A-Z0-9_*$<{])/g : undefined
    return pattern === undefined ? [] : [...readFileSync(join(ROOT, file), 'utf8').matchAll(pattern)].map((match) => ({ file, name: match[1] }))
  })
  assert.ok(read.some(({ name }) => name === 'MIRABASE_API_URL'))
  assert.deepEqual(read.filter(({ name }) => !known.has(name)), [])
})
