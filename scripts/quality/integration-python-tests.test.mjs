// node --test scripts/quality/*.test.mjs
// Runs integrations/scripts/python.mjs with a stand-in `uv` that only records how it was called.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const integrations = fileURLToPath(new URL('../../integrations/', import.meta.url))

/** The uv calls of one run, by package: { hermes: ['run --python 3.13 pytest -q'] }. */
function uvCalls(...args) {
  const dir = mkdtempSync(join(tmpdir(), 'mirabase-uv-'))
  try {
    const log = join(dir, 'calls')
    writeFileSync(join(dir, 'uv'), '#!/bin/sh\nprintf "%s\\t%s\\n" "$PWD" "$*" >> "$UV_CALLS"\n')
    chmodSync(join(dir, 'uv'), 0o755)
    execFileSync(process.execPath, [join(integrations, 'scripts/python.mjs'), ...args], {
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, UV_CALLS: log },
      stdio: 'pipe',
    })
    const calls = {}
    for (const line of readFileSync(log, 'utf8').trim().split('\n')) {
      const [cwd, call] = line.split('\t')
      const name = basename(cwd)
      calls[name] = [...(calls[name] ?? []), call]
    }
    return calls
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('the Hermes tests, and no others, get an exact hermes-agent at test time', () => {
  const { hermes, ...others } = uvCalls('test')
  assert.equal(hermes.length, 1)
  assert.match(hermes[0], /^run --python 3\.13 --with hermes-agent==\d+\.\d+\.\d+ pytest -q$/u)
  assert.ok(Object.keys(others).length > 0)
  for (const [name, calls] of Object.entries(others)) assert.deepEqual(calls, ['run --python 3.13 pytest -q'], name)
})

test('the linters install nothing extra', () => {
  const calls = uvCalls('lint', 'hermes')
  assert.deepEqual(calls, { hermes: ['run --python 3.13 ruff check .', 'run --python 3.13 ruff format --check .'] })
})

test('hermes-agent stays out of the files the dependency graph reads', () => {
  const read = (file) => readFileSync(join(integrations, 'python/hermes', file), 'utf8')
  assert.doesNotMatch(read('uv.lock'), /name = "hermes-agent"/u)
  assert.doesNotMatch(read('pyproject.toml'), /hermes-agent(?:\[[^\]]*\])?\s*(?:[=<>~!]=?|@)/u)
})
