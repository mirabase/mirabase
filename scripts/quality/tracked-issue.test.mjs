// node --test scripts/quality/*.test.mjs
//
// scripts/quality/tracked-issue.sh keeps one issue per subject, and the last step of apk-pins-refresh.yml uses it when
// the repository App is not set up. `gh` is a stand-in with a list of issues; git is real, against a local repository.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const BOT = 'github-actions[bot]'

// Answers `gh api .../issues` through jq, as gh does; keeps the issues in issues.json; refuses anything else.
const GH = `#!/usr/bin/env node
const { execFileSync } = require('node:child_process')
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs')
const args = process.argv.slice(2)
const option = (name) => args[args.indexOf(name) + 1]
const file = process.env.FAKE_ISSUES
const issues = JSON.parse(readFileSync(file, 'utf8'))
const [group, verb, third] = args
if (group === 'api' && args.some((a) => a.includes('/users/'))) console.log(41898282)
else if (group === 'api') {
  const url = args.find((a) => a.startsWith('repos/mirabase/mirabase/issues?'))
  if (!url || !url.includes('state=open') || !url.includes('creator=github-actions%5Bbot%5D')) throw new Error('unexpected ' + args)
  const open = issues.filter((i) => i.state === 'open' && i.user.login === '${BOT}')
  process.stdout.write(execFileSync('jq', ['-r', option('--jq')], { input: JSON.stringify(open) }))
} else if (group === 'issue' && process.env.GH_REPO === 'mirabase/mirabase') {
  if (verb === 'create') issues.push({ number: 100 + issues.length, state: 'open', user: { login: '${BOT}' }, title: option('--title'), body: readFileSync(option('--body-file'), 'utf8') })
  const issue = issues.find((i) => String(i.number) === third)
  if (verb === 'edit') Object.assign(issue, { title: option('--title'), body: readFileSync(option('--body-file'), 'utf8') })
  if (verb === 'close') Object.assign(issue, { state: 'closed', comment: option('--comment') })
  writeFileSync(file, JSON.stringify(issues))
} else throw new Error('unexpected ' + args)
`

function setup(t, issues) {
  const dir = mkdtempSync(join(tmpdir(), 'tracked-issue-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'bin'))
  writeFileSync(join(dir, 'bin/gh'), GH, { mode: 0o755 })
  const file = join(dir, 'issues.json')
  writeFileSync(file, JSON.stringify(issues))
  const env = { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, FAKE_ISSUES: file, GITHUB_REPOSITORY: 'mirabase/mirabase' }
  return { dir, env, issues: () => JSON.parse(readFileSync(file, 'utf8')) }
}

const issue = (number, body, more = {}) => ({ number, state: 'open', user: { login: BOT }, title: 'Old', body, ...more })

test('opens one issue, updates it the next day, and closes it', (t) => {
  const box = setup(t, [issue(1, '<!-- another -->\nNot this one'), issue(2, '<!-- a-key -->\nA person', { user: { login: 'ada' } }), issue(3, '<!-- a-key -->', { pull_request: {} })])
  const body = join(box.dir, 'body.md')
  const run = (...args) => {
    const result = spawnSync(join(root, 'scripts/quality/tracked-issue.sh'), args, { env: box.env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  }
  run('close', 'a-key', 'Nothing to close')
  writeFileSync(body, 'First\n')
  run('open', 'a-key', 'A title', body)
  writeFileSync(body, 'Second\n')
  run('open', 'a-key', 'A title', body)
  const mine = box.issues().slice(3)
  assert.deepEqual(mine.map(({ state, title, body: text }) => [state, title, text]), [['open', 'A title', '<!-- a-key -->\nSecond\n']])
  run('close', 'a-key', 'Resolved')
  assert.deepEqual(box.issues().map(({ state }) => state), ['open', 'open', 'open', 'closed'])
})

test('of several open ones, keeps the oldest and closes the rest', (t) => {
  const box = setup(t, [issue(583, '<!-- a-key -->\n'), issue(670, '<!-- a-key -->\n'), issue(787, '<!-- a-key -->\n')])
  const body = join(box.dir, 'body.md')
  writeFileSync(body, 'Now\n')
  const result = spawnSync(join(root, 'scripts/quality/tracked-issue.sh'), ['open', 'a-key', 'T', body], { env: box.env, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(box.issues().map(({ number, state }) => [number, state]), [[583, 'open'], [670, 'closed'], [787, 'closed']])
  assert.match(box.issues()[2].comment, /Duplicate of #583/u)
})

/** The script of the last step of apk-pins-refresh.yml. */
function lastStep() {
  const text = readFileSync(join(root, '.github/workflows/apk-pins-refresh.yml'), 'utf8')
  return text.slice(text.lastIndexOf('        run: |\n') + '        run: |\n'.length).replace(/^ {10}/gmu, '')
}

test('apk-pins-refresh.yml: without the App it pushes the branch and keeps one issue with the link to open the pull request', (t) => {
  const box = setup(t, [])
  const git = (cwd, ...args) => {
    const result = spawnSync('git', ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args], { cwd, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const remote = join(box.dir, 'remote.git')
  const work = join(box.dir, 'work')
  git(box.dir, 'init', '--quiet', '--bare', remote)
  git(box.dir, 'init', '--quiet', '-b', 'main', work)
  writeFileSync(join(work, 'Dockerfile'), 'old\n')
  mkdirSync(join(work, 'scripts'))
  symlinkSync(join(root, 'scripts/quality'), join(work, 'scripts/quality'))
  git(work, 'add', '--all')
  git(work, 'commit', '--quiet', '-m', 'start')
  git(work, 'remote', 'add', 'origin', remote)
  git(work, 'push', '--quiet', 'origin', 'main')
  git(work, 'fetch', '--quiet', 'origin')
  git(work, 'config', `url.${remote}.insteadOf`, 'https://x-access-token:token@github.com/mirabase/mirabase.git')
  const run = (pins, body) => {
    git(work, 'checkout', '--quiet', '-B', 'main', 'origin/main')
    writeFileSync(join(work, 'Dockerfile'), pins)
    writeFileSync(join(box.dir, 'body.md'), body)
    return spawnSync('bash', ['-c', lastStep()], {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...box.env, RUNNER_TEMP: box.dir, GH_TOKEN: 'token', WORKFLOW_TOKEN: 'token', APP_CONFIGURED: 'false', APP_SLUG: 'github-actions',
        BASE: 'main', BRANCH: 'automation/apk-pins', RUN_URL: 'https://run', GITHUB_SERVER_URL: 'https://github.com',
      },
    })
  }
  // Two days with the same move, then another one: one issue all along, and the branch has the newest pins.
  for (const pins of ['new\n', 'new\n', 'newer\n']) {
    const result = run(pins, '| table |\n')
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stdout, /::error::The pins of main are out of date/u)
    assert.equal(git(remote, 'show', 'automation/apk-pins:Dockerfile'), pins.trim())
  }
  const message = git(remote, 'log', '-1', '--format=%an <%ae>%n%B', 'automation/apk-pins').split('\n')
  assert.ok(message.includes(`Signed-off-by: ${message[0]}`), 'the DCO check needs the author’s own sign-off')
  assert.equal(git(remote, 'rev-list', '--count', 'main..automation/apk-pins'), '1')
  assert.equal(box.issues().length, 1)
  assert.match(box.issues()[0].body, /https:\/\/github\.com\/mirabase\/mirabase\/compare\/main\.\.\.automation\/apk-pins\?expand=1/u)

  // Main has the pins: closed. A pin that the run cannot move: not taken for "up to date".
  assert.equal(run('old\n', 'No pin moves.\n').status, 0)
  assert.equal(box.issues()[0].state, 'closed')
  assert.equal(run('old\n', 'No pin moves.\n\nNeeds a hand edit:\n\n- x\n').status, 1)
  assert.deepEqual(box.issues().map(({ state }) => state), ['closed', 'open'])
})
