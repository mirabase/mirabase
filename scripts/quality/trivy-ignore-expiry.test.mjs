// node --test scripts/quality/*.test.mjs
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { ignoreEntries, ignoreFileProblems, workflowProblems } from './trivy-ignore-expiry.mjs'

const entry = (fields) => `vulnerabilities:\n  - id: CVE-2026-1\n${fields}`
const valid = entry(`    purls:
      - pkg:apk/alpine/busybox@1.37.0-r31?arch=aarch64
    expired_at: 2026-12-31
    statement: Accepted for linux/arm64 only until 2026-12-31.
`)

test('reads the entries of an ignore file', () => {
  assert.deepEqual(ignoreEntries(valid), [{
    id: 'CVE-2026-1',
    line: 2,
    purls: ['pkg:apk/alpine/busybox@1.37.0-r31?arch=aarch64'],
    expired_at: '2026-12-31',
    statement: 'Accepted for linux/arm64 only until 2026-12-31.',
  }])
})

test('an entry is valid until the day before expired_at, and fails from that day on', () => {
  assert.deepEqual(ignoreFileProblems(valid, 'f.yaml', '2026-12-30'), [])
  assert.match(ignoreFileProblems(valid, 'f.yaml', '2026-12-31').join('\n'), /expired on 2026-12-31/u)
  assert.match(ignoreFileProblems(valid, 'f.yaml', '2027-01-15').join('\n'), /expired on 2026-12-31/u)
})

test('every entry needs an end date, a statement and versioned purls', () => {
  const problems = ignoreFileProblems(entry('    purls:\n      - pkg:apk/alpine/busybox?arch=aarch64\n'), 'f.yaml', '2026-12-19').join('\n')
  assert.match(problems, /has no expired_at/u)
  assert.match(problems, /has no statement/u)
  assert.match(problems, /has no exact version/u)
  assert.match(ignoreFileProblems(entry('    expired_at: 2026-12-31\n    statement: x\n'), 'f.yaml', '2026-12-19').join('\n'), /has no purls/u)
  assert.match(ignoreFileProblems(entry('    expired_at: 31.12.2026\n'), 'f.yaml', '2026-12-19').join('\n'), /not YYYY-MM-DD/u)
  assert.match(ignoreFileProblems('vulnerabilities: []\n', 'f.yaml', '2026-12-19').join('\n'), /no entries/u)
})

const matrix = (entryLine) => `    strategy:
      matrix:
        include:
          - arch: amd64
            runner: ubuntu-latest
          ${entryLine}
            runner: ubuntu-24.04-arm
            trivy_ignorefile: .github/trivy/a.yaml
`

test('an ignore file is passed only by arm64 matrix entries, exists, and is used', () => {
  const exists = (path) => path === '.github/trivy/a.yaml'
  assert.deepEqual(workflowProblems({ 'w.yml': matrix('- arch: arm64') }, ['.github/trivy/a.yaml'], exists), [])
  assert.deepEqual(workflowProblems({ 'w.yml': matrix('- platform: linux/arm64') }, ['.github/trivy/a.yaml'], exists), [])
  assert.match(workflowProblems({ 'w.yml': matrix('- arch: amd64') }, ['.github/trivy/a.yaml'], exists).join('\n'), /not arm64/u)
  assert.match(workflowProblems({ 'w.yml': matrix('- arch: arm64') }, [], () => false).join('\n'), /does not exist/u)
  assert.match(workflowProblems({ 'w.yml': '' }, ['.github/trivy/a.yaml'], exists).join('\n'), /no workflow passes/u)
})

// Skipped once the exception has been removed.
const repoFile = '.github/trivy/arm64-alpine-lag.yaml'
const repoUrl = new URL(`../../${repoFile}`, import.meta.url)
test('the repository ignore file parses into complete entries', { skip: !existsSync(repoUrl) }, () => {
  const file = repoFile
  const text = readFileSync(repoUrl, 'utf8')
  assert.deepEqual(ignoreFileProblems(text, file, '2026-12-19'), [])
  for (const { purls } of ignoreEntries(text)) {
    for (const purl of purls) assert.match(purl, /^pkg:apk\/alpine\/[a-z0-9_+.-]+@[^?]+\?arch=aarch64$/u)
  }
})
