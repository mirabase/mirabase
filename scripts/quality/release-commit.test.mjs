// node --test scripts/quality/*.test.mjs
//
// scripts/publish/release-commit.sh decides whether a tagged commit may be released, for `verify` in release.yml and for
// preflight.sh. A tag never moves, so a wrong answer costs a version. `gh` is a stand-in here.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const COMMIT = 'c0'.repeat(20)

/**
 * Asks for `tag` on COMMIT. `status`: how GitHub compares the commit with main. `branches`: the tip of each branch.
 * Whatever is not given is answered as GitHub answers for something that does not exist: the error as JSON, exit code 1.
 */
function mayRelease(t, tag, { status, branches = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'release-commit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const answers = Object.fromEntries(Object.entries(branches).map(([name, tip]) => [`repos/o/r/git/ref/heads/${name}`, tip]))
  if (status !== undefined) answers[`repos/o/r/compare/main...${COMMIT}`] = status
  const lines = Object.entries(answers).map(([path, answer]) => `'${path}') echo '${answer}' ;;`)
  writeFileSync(join(dir, 'gh'), ['#!/bin/sh', 'case "$2" in', ...lines, `*) echo '{"message":"Not Found"}'; exit 1 ;;`, 'esac', ''].join('\n'), { mode: 0o755 })
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` }
  const { status: code, stdout, stderr } = spawnSync(join(root, 'scripts/publish/release-commit.sh'), [tag, COMMIT, 'o/r'], { env, encoding: 'utf8' })
  assert.ok(code === 0 || code === 1, stderr)
  assert.equal(code === 0 ? stderr : stdout, '')
  return code === 0
}

test('a commit on main may be released', (t) => {
  assert.equal(mayRelease(t, 'v0.12.0', { status: 'identical' }), true)
  assert.equal(mayRelease(t, 'v0.12.0', { status: 'behind' }), true)
})

test("the tip of the version's own release branch may be released", (t) => {
  for (const status of ['diverged', 'ahead']) {
    assert.equal(mayRelease(t, 'v0.11.9', { status, branches: { 'release/0.11.9': COMMIT } }), true)
    assert.equal(mayRelease(t, 'v0.11.9-rc.2', { status, branches: { 'release/0.11.9': COMMIT } }), true)
  }
})

test('nothing else may', (t) => {
  // No such branch, a commit further down it, the branch of another version, another branch.
  assert.equal(mayRelease(t, 'v0.11.9', { status: 'diverged' }), false)
  assert.equal(mayRelease(t, 'v0.11.9', { status: 'ahead', branches: { 'release/0.11.9': 'd1'.repeat(20) } }), false)
  assert.equal(mayRelease(t, 'v0.11.9', { status: 'diverged', branches: { 'release/0.11.90': COMMIT, 'release/0.11': COMMIT } }), false)
  assert.equal(mayRelease(t, 'v0.11.9', { status: 'diverged', branches: { 'fix/0.11.9': COMMIT } }), false)
  // GitHub does not answer, or knows the commit nowhere.
  assert.equal(mayRelease(t, 'v0.11.9', {}), false)
})

test('both places that decide ask the script, and nothing on the line softens its answer', () => {
  const asks = {
    '.github/workflows/release.yml': /^ {8}run: scripts\/publish\/release-commit\.sh "\$GITHUB_REF_NAME" "\$GITHUB_SHA" "\$GITHUB_REPOSITORY"$/mu,
    'scripts/publish/preflight.sh': /^if where=\$\(scripts\/publish\/release-commit\.sh "\$TAG" "\$SHA" "\$REPOSITORY" 2>&1\); then$/mu,
  }
  for (const [file, ask] of Object.entries(asks)) {
    const text = readFileSync(join(root, file), 'utf8')
    assert.match(text, ask, file)
    assert.doesNotMatch(text, /compare\/main/u, file)
  }
})
