// Runs install.sh against a stand-in for the API in this process, with a temporary home folder and stand-ins for
// docker and the CLI: no engine, no network, and nothing outside the temporary folder is touched. CI also runs the
// installer against a real starter (ci.yml, job quickstart).
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'

import { SPACES_DIR } from './check.mjs'

const INSTALL = join(SPACES_DIR, 'install.sh')
const ROOT_KEY = 'root-key-for-tests'
const ANSWER = 'The newsletter goes out on Tuesday at 08:00'

/** The part of the API the installer uses, with its state in memory. `refuse(method, path)` may return an error. */
async function engine(t, { refuse = () => null } = {}) {
  const state = { spaces: new Map(), agents: new Map(), keys: new Map([[ROOT_KEY, null]]), calls: [], imports: 0, branches: new Map(), names: new Map(), opened: '2026-01-01T00:00:00.123456Z', diffs: new Map(), merges: [], refuse }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const raw = Buffer.concat(chunks)
    const url = new URL(request.url, 'http://x')
    const path = url.pathname
    const key = /^Bearer (.+)$/u.exec(request.headers.authorization ?? '')?.[1]
    const body = request.headers['content-type'] === 'application/json' ? JSON.parse(raw) : null
    state.calls.push({ method: request.method, path, query: url.searchParams, key, body, types: request.headersDistinct['content-type'] })
    const send = (status, value, headers = {}) => { response.writeHead(status, { 'content-type': 'application/json', ...headers }); response.end(JSON.stringify(value)) }
    const error = (status, code, headers, more) => send(status, { error: { code, message: `it said ${code}`, ...more } }, headers)
    if (!state.keys.has(key)) return error(401, 'unauthorized')
    const refused = state.refuse(request.method, path)
    if (refused) return error(refused.status, refused.code, refused.headers, refused.more)

    if (path === '/v2/whoami') return send(200, { principal: { roles: ['owner'] } })
    if (path === '/v2/principals') { const id = `prn_${state.agents.size + 1}`; state.agents.set(id, body); return send(201, { id }) }
    if (path.startsWith('/v2/principals/')) { Object.assign(state.agents.get(path.split('/')[3]), body); return send(200, {}) }
    if (path === '/v2/api-keys') {
      const token = `agent-token-${state.keys.size}`
      state.keys.set(token, body)
      return send(201, { id: `key_${token}`, token })
    }
    if (path.startsWith('/v2/api-keys/')) { state.keys.delete(path.split('/')[3].slice('key_'.length)); return send(200, {}) }
    if (path === '/v2/entries') return send(200, { data: [...(state.spaces.get(url.searchParams.get('space_id'))?.files.keys() ?? [])].slice(0, 1) })
    if (path === '/v2/jobs/merge_1') return send(200, state.mergeJob)
    if (path.startsWith('/v2/jobs/')) return send(200, { status: 'succeeded', result: state.result })
    if (path === '/v2/retrieval/context') {
      const { files } = state.spaces.get(body.space_ids[0])
      const items = [...files].filter(([name]) => name.endsWith('.md')).map(([name, text], index) => ({ citation_id: `c${index + 1}`, path: name, version_id: `ver_${index + 1}`, title: name, text }))
      return send(200, { items, tokens_used: 321, budget_tokens: body.budget_tokens })
    }
    const [, id, rest = ''] = /^\/v2\/spaces\/([^/]+)(\/.*)?$/u.exec(path) ?? []
    let space = [...state.spaces.values()].find((one) => one.id === id || one.ref === id)
    if (request.method === 'PUT' && rest === '') {
      if (space) return send(200, space.view())
      space = { id: `col_${state.spaces.size + 1}`, ref: id, ...body, files: new Map(), members: new Map(), view() { return { id: this.id, name: this.name, description: this.description, external_id: this.ref.replace('ext:', '') } } }
      state.spaces.set(space.id, space)
      return send(201, space.view())
    }
    if (!space) return error(404, 'not_found')
    const at = url.searchParams.get('path')
    if (rest === '' && request.method === 'PATCH') { space.description = body.description; return send(200, space.view()) }
    if (rest === '') return send(200, space.view())
    if (rest === '/tree') return send(200, { data: [...space.files.keys()].map((name) => ({ kind: 'file', path: name })), next_cursor: null })
    if (rest === '/processing') return send(200, { counts: { queued: 0, processing: 0, searchable: 0, ready: space.files.size, failed: 0 } })
    const [, changed] = /^\/branches\/([^/]+)\/diff$/u.exec(rest) ?? []
    if (changed) {
      // One change on each page.
      const all = state.diffs.get(changed) ?? []
      const from = Number(url.searchParams.get('cursor') ?? 0)
      return send(200, { data: all.slice(from, from + 1), next_cursor: from + 1 < all.length ? String(from + 1) : null })
    }
    const [, branch, merge] = /^\/branches\/([^/]+)(\/merge)?$/u.exec(rest) ?? []
    if (branch && merge) {
      state.merges.push({ branch, body, prefer: request.headers.prefer, idempotency: request.headers['idempotency-key'] })
      if (state.mergeJob) return send(202, { job_id: 'merge_1' })
      state.branches.set(branch, 'merged')
      return send(200, { branch_id: branch, state: 'merged' })
    }
    // By id, or by a name of `state.names`.
    const found = state.names.get(branch) ?? branch
    if (branch) return state.branches.has(found) ? send(200, { id: found, state: state.branches.get(found), created_at: state.opened }) : error(404, 'not_found')
    if (rest.startsWith('/members/')) { space.members.set(rest.split('/')[2], body); return send(200, {}) }
    if (rest === '/files' && request.method === 'PUT') { space.files.set(at, raw); return send(201, { entry: { id: at } }) }
    if (rest === '/files' && request.method === 'DELETE') { space.files.delete(at); return send(200, {}) }
    if (rest === '/imports') {
      const dir = mkdtempSync(join(tmpdir(), 'mirabase-import-'))
      writeFileSync(join(dir, 'x.tar'), space.files.get(body.source_entry_id))
      mkdirSync(join(dir, 'out'))
      execFileSync('tar', ['-xf', join(dir, 'x.tar'), '-C', join(dir, 'out')])
      state.imports += 1
      state.result = { created: 0, updated: 0, skipped: 0, failed: 0, failures: [] }
      for (const entry of readdirSync(join(dir, 'out'), { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue
        const full = join(entry.parentPath, entry.name)
        const name = full.slice(join(dir, 'out').length)
        if (space.files.has(name) && body.on_conflict === 'skip') { state.result.skipped += 1; continue }
        space.files.set(name, readFileSync(full, 'utf8'))
        state.result.created += 1
      }
      rmSync(dir, { recursive: true, force: true })
      return send(202, { job_id: 'job_1' })
    }
    return error(404, 'not_found')
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  return Object.assign(state, {
    url: `http://127.0.0.1:${server.address().port}`,
    space: (ref) => [...state.spaces.values()].find((one) => one.ref === ref),
    addSpace(ref, files, description = null) {
      const space = { id: `col_${state.spaces.size + 1}`, ref, name: ref, description, files: new Map(Object.entries(files)), members: new Map(), view() { return { id: this.id, name: this.name, description: this.description, external_id: this.ref.replace('ext:', '') } } }
      state.spaces.set(space.id, space)
      return space
    },
  })
}

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'mirabase-install-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  mkdirSync(home); mkdirSync(bin)
  const program = (name, text) => { writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${text}\n`); chmodSync(join(bin, name), 0o755) }
  // Only the stand-in answers to these names, also on a machine that has the real ones.
  program('docker', 'exit 1')
  /** Runs the installer. `env` adds to a clean environment. */
  const run = (args, env = {}, script = INSTALL) => new Promise((done) => {
    const child = spawn('bash', [script, ...args], { env: { PATH: `${bin}${delimiter}${process.env.PATH}`, HOME: home, TMPDIR: root, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (data) => { out += data })
    child.stderr.on('data', (data) => { out += data })
    child.on('close', (status) => done({ status, out }))
  })
  const config = join(home, '.config', 'mirabase')
  return { root, home, bin, program, run, config, key: join(config, 'agent-blank-helper.env'), instructions: join(config, 'instructions-blank-helper.md') }
}
const env = (api) => ({ MIRABASE_API_URL: api.url, MIRABASE_API_KEY: ROOT_KEY })
/** Names, not values: a failing assertion must be readable, and in real use must not print a key. */
const tokens = (api) => [...api.keys.keys()].filter((token) => token !== ROOT_KEY)

test('a first run: Space, files, agent, question, and the lines to connect', async (t) => {
  const api = await engine(t)
  const { run, key, instructions } = setup(t)
  const { status, out } = await run(['_blank'], env(api))
  assert.equal(status, 0, out)

  const space = api.space('ext:blank')
  assert.deepEqual([...space.files.keys()].sort(), ['/decisions/0001-send-on-tuesday.md', '/progress.md', '/start-here.md'])
  assert.match(space.description, /\(Mirabase template: blank\)$/u)
  assert.ok(api.calls.every((call) => (call.types ?? ['one']).length === 1), 'one Content-Type for each request')

  // The agent: a key of its own, for this Space only, whose changes to files of others wait for a person.
  const [token] = tokens(api)
  assert.deepEqual(api.keys.get(token).allowed_space_ids, [space.id])
  assert.deepEqual(api.keys.get(token).grant_capabilities, ['knowledge:read', 'knowledge:write', 'memory:candidate'])
  assert.deepEqual([...space.members.values()], [{ role: 'editor', write_mode: 'proposal' }])
  assert.equal(statSync(key).mode & 0o777, 0o600)
  assert.match(readFileSync(key, 'utf8'), new RegExp(`^export MIRABASE_API_URL='${api.url}'\nexport AGENT_KEY='${token}'\n`, 'u'))
  assert.ok(readFileSync(instructions, 'utf8').includes('`ext:blank`'))
  assert.ok(!readFileSync(instructions, 'utf8').includes('{{'))

  // The question is asked with the agent's key, and the answer comes with its file and version.
  assert.equal(api.calls.find((call) => call.path === '/v2/retrieval/context').key, token)
  assert.ok(out.includes(ANSWER), out)
  assert.match(out, /\/decisions\/0001-send-on-tuesday\.md, version ver_\d/u)
  for (const line of ['claude mcp add --transport http --scope local mirabase-blank', 'codex mcp add mirabase-blank', '.cursor/mcp.json']) assert.ok(out.includes(line), line)

  // No key on the screen, and the installer's own key in no file.
  assert.ok(!out.includes(ROOT_KEY) && !out.includes(token))
  assert.ok(!readFileSync(key, 'utf8').includes(ROOT_KEY) && !readFileSync(instructions, 'utf8').includes(ROOT_KEY))
})

test('a second run changes nothing and asks again', async (t) => {
  const api = await engine(t)
  const { run, key } = setup(t)
  await run(['_blank'], env(api))
  api.space('ext:blank').files.set('/progress.md', 'changed by its owner')
  const before = readFileSync(key, 'utf8')
  const { status, out } = await run(['_blank'], env(api))
  assert.equal(status, 0, out)
  assert.equal(api.imports, 1)
  assert.equal(api.agents.size, 1)
  assert.equal(readFileSync(key, 'utf8'), before)
  assert.equal(api.space('ext:blank').files.get('/progress.md'), 'changed by its owner')
  assert.ok(out.includes(ANSWER))
})

test('a kept key does not inherit the access shown for a new agent', async (t) => {
  const api = await engine(t)
  const { run, key } = setup(t)
  const first = await run(['_blank', '--access', 'write'], env(api))
  assert.equal(first.status, 0, first.out)
  assert.match(first.out, /helper: reads and writes/u)
  const before = readFileSync(key, 'utf8')
  const calls = api.calls.length

  // The template defaults to review. Neither that nor a new --access flag changes an existing membership.
  const preview = await run(['_blank', '--dry-run', '--access', 'read'], env(api))
  assert.equal(api.calls.length, calls)
  const again = await run(['_blank'], env(api))
  const override = await run(['_blank', '--access', 'read'], env(api))
  for (const { status, out } of [preview, again, override]) {
    assert.equal(status, 0, out)
    assert.doesNotMatch(out, /reads only|wait for a person|reads and writes/u)
    assert.match(out, /helper.*access unchanged/u)
  }
  assert.match(again.out, /Manage access/u)
  assert.equal(readFileSync(key, 'utf8'), before)
  assert.equal(api.agents.size, 1)
  assert.deepEqual([...api.space('ext:blank').members.values()], [{ role: 'editor', write_mode: 'direct' }])
})

test('--empty installs the empty structure, asks nothing, and is not mixed up with the sample', async (t) => {
  const api = await engine(t)
  const { run } = setup(t)
  const { status, out } = await run(['project-memory', '--empty', '--space', 'ext:mine', '--access', 'review'], env(api))
  assert.equal(status, 0, out)
  const space = api.space('ext:mine')
  assert.ok(space.files.has('/decisions/0000-how-we-write-decisions.md') && space.files.has('/handoff.md'))
  assert.ok(!space.files.has('/decisions/0006-jobs-in-postgres.md'))
  assert.deepEqual([...space.members.values()], [{ role: 'editor', write_mode: 'proposal' }], '--access goes before the template')
  assert.ok(!api.calls.some((call) => call.path === '/v2/retrieval/context'))
  assert.match(out, /files in the Space are empty forms/u)
  const again = await run(['project-memory', '--empty', '--space', 'ext:mine'], env(api))
  assert.equal(again.status, 0, again.out)
  assert.match(again.out, /left as they are/u)
  const sample = await run(['project-memory', '--space', 'ext:mine'], env(api))
  assert.equal(sample.status, 1)
  assert.match(sample.out, /already holds something else/u)
})

test('a question in another language, and the other files an answer needs', async (t) => {
  const api = await engine(t)
  const { run, root } = setup(t)
  const dir = join(root, 'two')
  cpSync(join(SPACES_DIR, '_blank'), dir, { recursive: true })
  const manifest = JSON.parse(readFileSync(join(dir, 'template.json'), 'utf8'))
  manifest.questions[1] = { ...manifest.questions[1], ask: '下一期还缺什么？', language: 'zh-CN', also: ['/start-here.md'] }
  writeFileSync(join(dir, 'template.json'), JSON.stringify(manifest))
  const first = await run([dir, '--no-agents', '--lang', 'zh-CN'], env(api))
  assert.equal(first.status, 0, first.out)
  assert.equal(api.calls.find((call) => call.path === '/v2/retrieval/context').body.task, '下一期还缺什么？')
  assert.match(first.out, / with \[c\d\] \/start-here\.md, version/u)
  const other = await run([dir, '--no-agents', '--lang', 'fr'], env(api))
  assert.match(other.out, /has no question in 'fr'/u)
  assert.ok(other.out.includes(ANSWER))
  api.space('ext:blank').files.delete('/start-here.md')
  const missing = await run([dir, '--no-agents', '--all-questions'], env(api))
  assert.equal(missing.status, 1)
  assert.match(missing.out, /the full answer also needs \/start-here\.md/u)
})

test('an answer that runs over a line break is printed whole', async (t) => {
  const api = await engine(t)
  const { run } = setup(t)
  await run(['_blank', '--no-agents'], env(api))
  api.space('ext:blank').files.set('/decisions/0001-send-on-tuesday.md', '# 1\n\n- First.\n- The newsletter goes out on Tuesday at 08:00,\n  because readers answer most on that day.\n- Last.\n')
  const { status, out } = await run(['_blank', '--no-agents'], env(api))
  assert.equal(status, 0, out)
  assert.match(out, /^ {2}The newsletter goes out on Tuesday at 08:00, because readers answer most on that day\.$/mu)
})

test('a Space that holds something else', async (t) => {
  const api = await engine(t)
  const { run, key } = setup(t)
  const space = api.addSpace('ext:mine', { '/progress.md': 'my own' }, 'My notes')
  const refused = await run(['_blank', '--space', 'ext:mine'], env(api))
  assert.equal(refused.status, 1)
  assert.match(refused.out, /already holds something else.*Nothing was changed/su)
  assert.deepEqual([...space.files], [['/progress.md', 'my own']])
  assert.equal(api.agents.size, 0)
  assert.ok(!existsSync(key))
  assert.ok(api.calls.every((call) => call.method === 'GET'), 'a refusal sends only reads')

  const added = await run(['_blank', '--space', 'ext:mine', '--add-to-existing', '--no-agents'], env(api))
  assert.equal(added.status, 0, added.out)
  assert.equal(space.files.get('/progress.md'), 'my own')
  assert.ok(space.files.has('/decisions/0001-send-on-tuesday.md'))
  assert.equal(space.description, 'My notes')
})

test('a run that stopped half way goes on', async (t) => {
  const api = await engine(t)
  const { run } = setup(t)
  api.refuse = (method, path) => (path.endsWith('/imports') ? { status: 503, code: 'unavailable' } : null)
  const first = await run(['_blank'], env(api))
  assert.equal(first.status, 1)
  assert.match(first.out, /HTTP 503: unavailable: it said unavailable/u)
  assert.deepEqual([...api.space('ext:blank').files.keys()], [], 'the archive is not left behind')
  api.refuse = () => null
  const second = await run(['_blank'], env(api))
  assert.equal(second.status, 0, second.out)
  assert.match(second.out, /an earlier run stopped; going on/u)
  assert.equal(api.space('ext:blank').files.size, 3)
})

test('--dry-run sends nothing and writes nothing', async (t) => {
  const api = await engine(t)
  const { run, home } = setup(t)
  const { status, out } = await run(['_blank', '--dry-run'], env(api))
  assert.equal(status, 0, out)
  assert.deepEqual(api.calls, [])
  assert.deepEqual(readdirSync(home), [])
  assert.match(out, /helper: .*wait for a person/u)
  for (const words of ['ext:blank', '/decisions/0001-send-on-tuesday.md', 'Which day does the newsletter go out']) assert.ok(out.includes(words), words)
})

test('the key and the address come from the stack that was named', async (t) => {
  const api = await engine(t)
  const { run, program, root } = setup(t)
  const exports = `echo "$*" >>'${root}/docker.log'; echo "# a comment"; echo "export MIRABASE_API_URL='${api.url}'"; echo "export MIRABASE_API_KEY='${ROOT_KEY}'"`
  program('docker', exports)
  assert.equal((await run(['_blank', '--starter', '-p', 'other', '--no-agents'])).status, 0)
  assert.equal((await run(['_blank', '--container', 'mb', '--no-agents'])).status, 0)
  const log = readFileSync(join(root, 'docker.log'), 'utf8')
  assert.match(log, /compose -f compose\.quickstart\.yml -p other exec -T engine node dist\/starter\/main\.js env/u)
  assert.match(log, /exec mb \/opt\/mirabase\/all-in-one\/start\.sh env/u)
  program('docker', 'exit 1')
  const down = await run(['_blank', '--starter'])
  assert.equal(down.status, 1)
  assert.match(down.out, /docker compose -f compose\.quickstart\.yml up -d --wait/u)
})

test('--self-host reads the key the one-machine stack left in its checkout', async (t) => {
  const api = await engine(t)
  const { run, root } = setup(t)
  const checkout = join(root, 'checkout')
  mkdirSync(join(checkout, 'templates/spaces'), { recursive: true })
  mkdirSync(join(checkout, '.self-host'))
  for (const path of ['install.sh', '_blank']) cpSync(join(SPACES_DIR, path), join(checkout, 'templates/spaces', path), { recursive: true })
  cpSync(join(SPACES_DIR, '../../scripts'), join(checkout, 'scripts'), { recursive: true })
  const script = join(checkout, 'templates/spaces/install.sh')
  const before = await run(['_blank', '--self-host'], {}, script)
  assert.equal(before.status, 1)
  assert.match(before.out, /self-host\.sh up/u)
  writeFileSync(join(checkout, '.self-host/client.env'), `MIRABASE_API_URL=${api.url}\nMIRABASE_API_KEY=${ROOT_KEY}\n`)
  const { status, out } = await run(['_blank', '--self-host'], {}, script)
  assert.equal(status, 0, out)
  assert.ok(out.includes(ANSWER))
})

test('an agent that cannot be made', async (t) => {
  const api = await engine(t)
  const { run, key } = setup(t)
  api.refuse = (method, path) => (path.includes('/members/') ? { status: 403, code: 'forbidden' } : null)
  const { status, out } = await run(['_blank'], env(api))
  assert.equal(status, 1)
  assert.match(out, /could not add helper to the Space/u)
  assert.deepEqual(tokens(api), [], 'the key is revoked')
  assert.deepEqual([...api.agents.values()][0].grant_capabilities, [])
  assert.ok(!existsSync(key))
  assert.ok(out.includes(ANSWER), 'the question is still asked')
})

test('a key file that is there is never replaced', async (t) => {
  const api = await engine(t)
  const { run, key, config } = setup(t)
  mkdirSync(config, { recursive: true })
  for (const [text, message] of [
    ["export MIRABASE_API_URL='https://elsewhere.example'\nexport AGENT_KEY='x'\n", /is for another server/u],
    [`export MIRABASE_API_URL='${api.url}'\nexport AGENT_KEY='revoked'\n`, /does not open this Space/u],
  ]) {
    writeFileSync(key, text)
    const { status, out } = await run(['_blank'], env(api))
    assert.equal(status, 1)
    assert.match(out, message)
    assert.equal(readFileSync(key, 'utf8'), text)
  }
  assert.equal(api.agents.size, 0)
})

test('an answer that does not come from the file fails', async (t) => {
  const api = await engine(t)
  const { run } = setup(t)
  await run(['_blank', '--no-agents'], env(api))
  api.space('ext:blank').files.delete('/decisions/0001-send-on-tuesday.md')
  const missing = await run(['_blank', '--no-agents', '--all-questions'], env(api))
  assert.equal(missing.status, 1)
  assert.match(missing.out, /the answer should come from \/decisions\/0001-send-on-tuesday\.md, which is not among the sources/u)
  api.space('ext:blank').files.set('/decisions/0001-send-on-tuesday.md', 'We send on Friday.')
  assert.match((await run(['_blank', '--no-agents', '--all-questions'], env(api))).out, /was found, but not the passage that answers/u)
  // Its owner may have changed the file since: a plain second run says so and does not fail.
  const changed = await run(['_blank', '--no-agents'], env(api))
  assert.equal(changed.status, 0, changed.out)
  assert.match(changed.out, /may have changed since the template was installed/u)
})

test('--ask with a question of the template shows the passage that answers it', async (t) => {
  const api = await engine(t)
  const { run } = setup(t)
  const { ask } = JSON.parse(readFileSync(join(SPACES_DIR, '_blank/template.json'), 'utf8')).questions[0]
  assert.match((await run(['_blank', '--no-agents', '--ask', ask], env(api))).out, /number 3 of 3 passages/u)
  assert.doesNotMatch((await run(['_blank', '--no-agents', '--ask', 'Something else?'], env(api))).out, /number \d+ of/u)
})

test('a rate limit is waited for', async (t) => {
  const api = await engine(t)
  const { run } = setup(t)
  let times = 0
  api.refuse = (method, path) => (path === '/v2/whoami' && times++ < 2 ? { status: 429, code: 'rate_limited', headers: { 'retry-after': '1' } } : null)
  const { status, out } = await run(['_blank', '--no-agents'], env(api))
  assert.equal(status, 0, out)
  assert.equal(times, 3)
})

// A stand-in for the CLI: logs its command lines, and `branch create` makes br_1, br_2 and so on. `sync` is what
// `mirabase sync` does, in shell; $BRANCH is the branch it was given.
const cli = (root, sync = '') => `[ "$1 $2" != 'drain --help' ] || { echo 'sync keeps a file it could not upload'; exit; }
[ "$1 $2" != 'sync --help' ] || { echo 'left out by .mirabaseignore'; exit; }
printf '%s|' "$@" >>'${root}/cli.log'; echo >>'${root}/cli.log'
case "$1 $2" in
  'branch create') echo x >>'${root}/branches'; printf '{"id": "br_%d"}' "$(wc -l <'${root}/branches')" ;;
  sync*) BRANCH=$6; ${sync || ':'} ;;
esac`
const sha = (text) => createHash('sha256').update(text).digest('hex')
const commands = (root) => readFileSync(join(root, 'cli.log'), 'utf8').trim().split('\n')
/** The branches `sync` was given, in order. */
const synced = (root) => commands(root).filter((line) => line.startsWith('sync|')).map((line) => line.split('|')[5])

test('--folder uses the CLI, with the key in its environment only', async (t) => {
  const api = await engine(t)
  const { run, program, root, config } = setup(t)
  mkdirSync(join(root, 'My Vault'))
  program('mirabase', `[ "$MIRABASE_API_KEY" = '${ROOT_KEY}' ] || exit 1\n${cli(root)}`)
  const { status, out } = await run(['_blank', '--folder', join(root, 'My Vault'), '--no-agents'], env(api))
  assert.equal(status, 0, out)
  const id = api.space('ext:blank-notes').id
  const [create, sync] = commands(root)
  assert.match(create, new RegExp(`^branch\\|create\\|import-[\\d-]+\\|--space\\|${id}\\|$`, 'u'))
  // By id: once merged, a branch is not found by its name, and the next sync would take every changed note for a conflict.
  // The Space as it was named: the CLI remembers a sync for each spelling, and this is the one people use by hand too.
  assert.match(sync, new RegExp(`^sync\\|.*My Vault\\|--space\\|ext:blank-notes\\|--branch\\|br_1\\|--once\\|$`, 'u'))
  assert.ok(!commands(root).some((line) => line.includes(ROOT_KEY)))
  const [merge, ...more] = api.merges
  assert.deepEqual([merge.branch, merge.body, merge.prefer, more], ['br_1', { message: 'Import My Vault', on_conflict: 'abort' }, 'respond-async', []])
  assert.ok(merge.idempotency)
  assert.equal(api.imports, 0, 'the sample files stay out')
  assert.deepEqual(readdirSync(config).filter((name) => name.startsWith('branch-')), [], 'nothing is left to merge')
})

test('--folder merges and names the notes that differed between the folder and the Space', async (t) => {
  const api = await engine(t)
  const { run, program, root } = setup(t)
  mkdirSync(join(root, 'vault'))
  const ends = (code) => program('mirabase', cli(root, `echo '  conflict /Home.md: differs here and on the server'; exit ${code}`))
  ends(3)
  const kept = await run(['_blank', '--no-agents', '--folder', join(root, 'vault')], env(api))
  assert.equal(kept.status, 0, kept.out)
  assert.match(kept.out, /differed between your folder and the Space:\n {2}conflict \/Home\.md/u)
  assert.match(commands(root).at(-1), /^drain\|/u)
  assert.equal(api.merges.length, 1)
  // Any other failure of sync merges nothing.
  ends(1)
  const failed = await run(['_blank', '--no-agents', '--folder', join(root, 'vault')], env(api))
  assert.equal(failed.status, 1)
  assert.match(failed.out, /mirabase sync failed; nothing on the main line of the Space changed/u)
  assert.equal(api.merges.length, 1)
})

test('--folder goes on with the branch of a run that ended before its merge', async (t) => {
  const api = await engine(t)
  const { run, program, root } = setup(t)
  const vault = join(root, 'vault')
  mkdirSync(vault)
  const folder = () => run(['_blank', '--no-agents', '--folder', vault], env(api))
  program('mirabase', cli(root))
  const lose = (method, path) => (path.endsWith('/merge') ? { status: 503, code: 'unavailable' } : null)
  // On a new branch, sync would delete the notes that are only on the unmerged one from the folder.
  api.refuse = lose
  const first = await folder()
  assert.equal(first.status, 1)
  assert.match(first.out, /on the branch br_1, and merging them failed \(HTTP 503: unavailable.*Run this again/su)
  api.branches.set('br_1', 'active')
  api.refuse = () => null
  const second = await folder()
  assert.equal(second.status, 0, second.out)
  assert.match(second.out, /going on with the branch br_1/u)
  assert.deepEqual(synced(root), ['br_1', 'br_1'])
  assert.deepEqual(api.merges.map(({ branch }) => branch), ['br_1'])
  // Merged: the next run makes a new branch.
  assert.equal((await folder()).status, 0)
  assert.equal(synced(root).at(-1), 'br_2')

  // The same when sync itself failed half way.
  program('mirabase', cli(root, 'exit 1'))
  assert.equal((await folder()).status, 1)
  api.branches.set('br_3', 'active')
  program('mirabase', cli(root))
  assert.equal((await folder()).status, 0)
  assert.deepEqual(synced(root).slice(-2), ['br_3', 'br_3'])

  // The merge was done and only its answer was lost: nothing is left to merge.
  api.refuse = lose
  assert.equal((await folder()).status, 1)
  api.branches.set('br_4', 'merged')
  api.refuse = () => null
  assert.equal((await folder()).status, 0)
  assert.equal(synced(root).at(-1), 'br_5')

  // A server that does not say what became of the branch: nothing is synced.
  api.refuse = lose
  await folder()
  const before = synced(root).length
  api.refuse = (method, path) => (path.endsWith('/branches/br_6') ? { status: 503, code: 'unavailable' } : null)
  assert.match((await folder()).out, /cannot read the branch br_6.*Nothing was synced/su)
  api.refuse = () => null
  assert.equal(synced(root).length, before)
  // An abandoned branch is named; the CLI keeps what was only there.
  api.branches.set('br_6', 'abandoned')
  const gone = await folder()
  assert.equal(gone.status, 0, gone.out)
  assert.match(gone.out, /branch br_6 of an earlier run was abandoned or has expired/u)
  assert.equal(synced(root).at(-1), 'br_7')
  // Another folder has a branch of its own.
  mkdirSync(join(root, 'other'))
  assert.equal((await run(['_blank', '--no-agents', '--add-to-existing', '--folder', join(root, 'other')], env(api))).status, 0)
  assert.equal(synced(root).at(-1), 'br_8')
})

test('--folder first merges what `mirabase sync` left on a branch when it was run by hand', async (t) => {
  const api = await engine(t)
  const { run, program, root, home } = setup(t)
  const vault = join(root, 'vault')
  const state = join(home, '.local/state/mirabase')
  for (const dir of [vault, join(state, 'a'), join(state, 'b'), join(state, 'c')]) mkdirSync(dir, { recursive: true })
  program('mirabase', cli(root))
  const space = api.addSpace('ext:blank-notes', {})
  const meta = (name, more) => writeFileSync(join(state, name, 'meta.json'), JSON.stringify({ dir: vault, space: space.id, api_url: api.url, branch: 'br_hand', ...more }))
  writeFileSync(join(state, 'a/meta.json'), 'not JSON')
  meta('b'); meta('c', { dir: '/elsewhere', branch: 'br_other' })
  api.branches.set('br_hand', 'active')
  const folder = () => run(['_blank', '--no-agents', '--folder', vault], env(api))
  assert.equal((await folder()).status, 0)
  assert.equal((await folder()).status, 0)
  // Merged branches disappear after some days.
  api.branches.delete('br_hand')
  assert.equal((await folder()).status, 0)
  assert.deepEqual(synced(root), ['br_hand', 'br_1', 'br_2'])
})

test('--folder first merges the branch of a stopped run when the folder moved to another one since', async (t) => {
  const api = await engine(t)
  const { run, program, root, home } = setup(t)
  const vault = join(root, 'vault')
  const state = join(home, '.local/state/mirabase/a')
  for (const dir of [vault, state]) mkdirSync(dir, { recursive: true })
  program('mirabase', cli(root))
  const folder = () => run(['_blank', '--no-agents', '--folder', vault], env(api))
  api.refuse = (method, path) => (path.endsWith('/merge') ? { status: 503, code: 'unavailable' } : null)
  assert.equal((await folder()).status, 1)
  api.refuse = () => null
  const space = api.space('ext:blank-notes')
  // `mirabase sync --branch later` by hand. The folder is on that branch now, and what is only there would leave it.
  const by = (hand) => writeFileSync(join(state, 'meta.json'), JSON.stringify({ dir: vault, space: space.id, api_url: api.url, ...hand }))
  by({ branch: 'later', branch_id: 'br_later' })
  api.branches.set('br_1', 'active').set('br_later', 'active')
  const both = await folder()
  assert.equal(both.status, 0, both.out)
  assert.match(both.out, /merged the branch br_1 of an earlier run\n.*going on with the branch br_later/u)
  assert.deepEqual(api.merges.map(({ branch }) => branch), ['br_1', 'br_later'])
  assert.deepEqual(synced(root), ['br_1', 'br_later'])

  // The person merged a newer text by hand. The old one of the stopped run must not replace it.
  api.refuse = (method, path) => (path.endsWith('/merge') ? { status: 503, code: 'unavailable' } : null)
  assert.equal((await folder()).status, 1)
  api.branches.set('br_2', 'active')
  const before = synced(root).length
  api.refuse = (method, path) => (path.endsWith('/br_2/merge')
    ? { status: 409, code: 'merge_conflict', more: { conflicts: [{ path: '/n1.md', branch_version_id: 'ver_old' }] } } : null)
  const older = await folder()
  assert.equal(older.status, 1)
  assert.match(older.out, /\n {2}\/n1\.md\n.*nothing was synced.*mirabase branch merge br_2 .*--on-conflict keep_main/su)
  assert.equal(synced(root).length, before)
  assert.deepEqual(api.merges.map(({ branch }) => branch), ['br_1', 'br_later'])
})

test('--folder keeps a note that was deleted here and changed in the Space', async (t) => {
  const api = await engine(t)
  const { run, program, root } = setup(t)
  mkdirSync(join(root, 'vault'))
  program('mirabase', cli(root))
  const conflicts = [{ path: '/gone.md', branch_version_id: null }, { path: '/mine.md', branch_version_id: 'ver_1' }]
  const asked = []
  // Each merge is refused while a conflict is left that it does not decide.
  api.refuse = (method, path) => {
    if (!path.endsWith('/merge')) return null
    const { on_conflict: choice, paths } = api.calls.at(-1).body
    asked.push([choice, paths])
    if (choice === 'abort' && conflicts.length > 0) return { status: 409, code: 'merge_conflict', more: { conflicts: [...conflicts] } }
    for (const path of paths ?? []) conflicts.splice(conflicts.findIndex((one) => one.path === path), 1)
    return null
  }
  const { status, out } = await run(['_blank', '--no-agents', '--folder', join(root, 'vault')], env(api))
  assert.equal(status, 0, out)
  assert.deepEqual(asked, [['abort', undefined], ['keep_branch', ['/mine.md']], ['abort', undefined], ['keep_main', undefined]])
  assert.match(out, /Your text becomes the current one\..*:\n {2}\/mine\.md\nwarning: these notes were deleted in your folder and changed in the Space.*:\n {2}\/gone\.md\n/su)
})

test('--folder passes on what the CLI says, and refuses a CLI that can delete notes', async (t) => {
  const api = await engine(t)
  const { run, program, root } = setup(t)
  mkdirSync(join(root, 'vault'))
  const folder = () => run(['_blank', '--no-agents', '--folder', join(root, 'vault')], env(api))
  program('mirabase', cli(root, `echo 'kept in the local cache only, never uploaded: x' >&2; echo 'the previous branch is gone: /a.md' >&2; echo '  summary: 1 uploaded'`))
  const said = await folder()
  assert.equal(said.status, 0, said.out)
  assert.match(said.out, /the previous branch is gone: \/a\.md/u)
  assert.doesNotMatch(said.out, /kept in the local cache|summary/u)

  // The help of 0.11.8. The CLI of this checkout has to say what the installer looks for.
  program('mirabase', `echo "$1" >>'${root}/old'; echo 'Exit codes: 0 everything uploaded; 1 a write was abandoned or authentication was refused; 2 timed out;'`)
  const calls = api.calls.length
  const old = await folder()
  assert.equal(old.status, 1)
  assert.match(old.out, /needs a mirabase CLI newer than 0\.11\.8.*Nothing was sent/su)
  assert.equal(api.calls.length, calls)
  assert.equal(readFileSync(join(root, 'old'), 'utf8'), 'drain\n')
  const looked = /\*"(sync keeps [^"]+)"\*/u.exec(readFileSync(INSTALL, 'utf8'))[1]
  assert.ok(readFileSync(join(SPACES_DIR, '../../clients/mirabase-cli/cmd/mirabase/main.go'), 'utf8').includes(looked))
})

test('--folder refuses a CLI that misreads .mirabaseignore or deletes notes that are only in iCloud', async (t) => {
  const api = await engine(t)
  const { run, program, root } = setup(t)
  const vault = join(root, 'vault')
  mkdirSync(join(vault, 'sub'), { recursive: true })
  writeFileSync(join(vault, 'a.md'), 'a')
  const folder = () => run(['_blank', '--no-agents', '--folder', vault], env(api))
  // Newer than 0.11.8, but its `sync --help` does not name the rules.
  program('mirabase', cli(root).replace('left out by .mirabaseignore', 'Usage: mirabase sync'))
  for (const [file, text] of [['.mirabaseignore', '日记/\n'], ['sub/.Note.md.icloud', 'bplist']]) {
    writeFileSync(join(vault, file), text)
    const calls = api.calls.length
    const { status, out } = await folder()
    assert.equal(status, 1, file)
    assert.match(out, /needs a newer mirabase CLI.*Nothing was sent/su)
    assert.equal(api.calls.length, calls)
    rmSync(join(vault, file))
  }
  assert.equal((await folder()).status, 0, 'a folder with neither')
})

test('--folder says what .mirabaseignore left out, and what the Space still has of it', async (t) => {
  const api = await engine(t)
  const { run, program, root } = setup(t)
  const vault = join(root, 'vault')
  mkdirSync(vault)
  writeFileSync(join(vault, '.mirabaseignore'), '日记/\nJournal/\n')
  program('mirabase', cli(root, `echo '  summary: 1 uploaded'; echo '  left out by .mirabaseignore: /Journal/, /日记/'; echo '  still on the server from before, and no longer synced: /日记/'`))
  const { status, out } = await run(['_blank', '--no-agents', '--folder', vault], env(api))
  assert.equal(status, 0, out)
  assert.match(out, /^Files {6}left out by \.mirabaseignore: \/Journal\/, \/日记\/$/mu)
  assert.match(out, /still in the Space\. Delete them there\nif they should not be: \/日记\/$/mu)
  assert.doesNotMatch(out, /summary/u)
})

test('--folder does not take a folder without its notes for a deletion of all of them', async (t) => {
  const api = await engine(t)
  const { run, program, root, home } = setup(t)
  const vault = join(root, 'vault')
  const state = join(home, '.local/state/mirabase/a')
  for (const dir of [join(vault, '.mirabase'), state]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(vault, '.mirabase/MEMORY.md'), 'x')
  program('mirabase', cli(root))
  const space = api.addSpace('ext:blank-notes', {})
  writeFileSync(join(state, 'meta.json'), JSON.stringify({ dir: vault, space: space.id, api_url: api.url, branch: 'br_0' }))
  const file = { kind: 'file', sha256: 'x' }
  const manifest = (path, entry) => writeFileSync(join(state, 'sync-manifest.json'), JSON.stringify({ [path]: entry }))
  const folder = () => run(['_blank', '--no-agents', '--folder', vault], env(api))
  // As the CLI leaves it after the run that uploaded the note, and after a later one.
  for (const entry of [{ kind: '', sent: { ...file, seq: 1 } }, { ...file, etag: 'e' }]) {
    manifest('/a.md', entry)
    const { status, out } = await folder()
    assert.equal(status, 1)
    assert.match(out, /there is no note in .*vault any more.*Nothing was synced/su)
  }
  assert.ok(!existsSync(join(root, 'cli.log')), 'the CLI was asked nothing')
  // One note is enough, and so is a folder whose notes were never synced.
  writeFileSync(join(vault, 'b.md'), 'b')
  assert.equal((await folder()).status, 0)
  rmSync(join(vault, 'b.md'))
  manifest('/.mirabaseignore', file)
  assert.equal((await folder()).status, 0)
})

test('--folder merges a large folder as a job, and settles what changed in the Space meanwhile', async (t) => {
  const api = await engine(t)
  const { run, program, root } = setup(t)
  mkdirSync(join(root, 'vault'))
  program('mirabase', cli(root))
  const folder = () => run(['_blank', '--no-agents', '--folder', join(root, 'vault')], env(api))
  api.mergeJob = { status: 'succeeded', result: { merged: 1500 } }
  assert.equal((await folder()).status, 0)
  api.mergeJob = { status: 'failed', error: { code: 'quota_exceeded' }, result: { merged: 200 } }
  const failed = await folder()
  assert.equal(failed.status, 1)
  assert.match(failed.out, /merging them failed \(the merge ended as 'failed': quota_exceeded\)/u)
  api.branches.set('br_2', 'active')
  api.mergeJob = { status: 'failed', error: { code: 'merge_conflict' }, result: { conflicts: [{ path: '/Home.md', branch_version_id: 'ver_1' }] } }
  const both = await folder()
  assert.equal(both.status, 1, 'a conflict that stays')
  assert.match(both.out, /changed in the Space after they were uploaded.*\n {2}\/Home\.md\n/su)
  assert.deepEqual(api.merges.map(({ branch, body }) => `${branch} ${body.on_conflict}`), ['br_1 abort', 'br_2 abort', 'br_2 abort', 'br_2 keep_branch'])
  // The answer without a job, and a second merge that works.
  api.mergeJob = null
  let times = 0
  api.refuse = (method, path) => (path.endsWith('/merge') && times++ === 0 ? { status: 409, code: 'merge_conflict', more: { conflicts: [{ path: '/Two.md', branch_version_id: 'ver_2' }] } } : null)
  const settled = await folder()
  assert.equal(settled.status, 0, settled.out)
  assert.match(settled.out, /\n {2}\/Two\.md\n/u)
  assert.deepEqual(api.merges.slice(-2).map(({ body }) => [body.on_conflict, body.paths]), [['keep_branch', ['/Two.md']], ['abort', undefined]])
})

test('--folder takes the links out of the folder for the sync and puts them back', async (t) => {
  const api = await engine(t)
  const { run, program, root, config } = setup(t)
  const vault = join(root, 'vault')
  mkdirSync(join(vault, 'Sub folder'), { recursive: true })
  mkdirSync(join(root, 'elsewhere'))
  writeFileSync(join(vault, 'a.md'), 'a')
  symlinkSync('../a.md', join(vault, 'Sub folder/to a.md'))
  symlinkSync('/nowhere', join(vault, 'broken'))
  // A note and a folder that were imported before and have been replaced by links to another place.
  symlinkSync('../elsewhere/n.md', join(vault, 'n.md'))
  symlinkSync('../elsewhere', join(vault, 'Attachments'))
  const links = () => ['Sub folder/to a.md', 'broken', 'n.md', 'Attachments'].map((name) => readlinkSync(join(vault, name)))
  const all = ['../a.md', '/nowhere', '../elsewhere/n.md', '../elsewhere']
  const folder = () => run(['_blank', '--no-agents', '--folder', vault], env(api))
  const none = `[ -z "$(find "$2" -type l)" ] || { echo 'a link is in the folder' >&2; exit 1; }`
  // sync brings the Space's old copy of the note and an empty folder, in every run.
  const brings = `${none}; mkdir "$2/Attachments"; rm -r "$2/Sub folder"`
  for (const code of [0, 0, 1]) {
    program('mirabase', cli(root, `${brings}; exit ${code}`))
    const { status, out } = await folder()
    assert.equal(status, code, out)
    assert.match(out, /left out, because they are links: .*Sub folder\/to a\.md/u)
    assert.deepEqual(links(), all)
  }
  api.branches.set('br_3', 'active')
  program('mirabase', cli(root, `${none}; echo old >"$2/n.md"; mkdir "$2/Attachments"; echo pic >"$2/Attachments/p.png"`))
  for (const name of ['n (in place of a link).md', 'n (in place of a link 2).md']) {
    const { status, out } = await folder()
    assert.equal(status, 0, out)
    assert.ok(out.includes(name), out)
    assert.equal(readFileSync(join(vault, name), 'utf8'), 'old\n')
    assert.deepEqual(links(), all)
  }
  assert.equal(readFileSync(join(vault, 'Attachments (in place of a link)/p.png'), 'utf8'), 'pic\n')
  assert.deepEqual(readdirSync(join(root, 'elsewhere')), [])

  // Killed in the middle: the next run puts them back before it does anything else.
  program('mirabase', cli(root, 'kill -9 $PPID'))
  await folder()
  assert.ok(!existsSync(join(vault, 'Sub folder/to a.md')))
  assert.equal(readdirSync(config).filter((name) => name.startsWith('links-')).length, 1)
  api.refuse = (method, path) => (path === '/v2/whoami' ? { status: 401, code: 'unauthorized' } : null)
  assert.equal((await folder()).status, 1)
  assert.deepEqual(links(), all)
  assert.equal(readdirSync(config).filter((name) => name.startsWith('links-')).length, 0)

  // Killed again, and then the person writes a note where the link was. Nobody says that it came from the Space.
  api.refuse = () => null
  await folder()
  writeFileSync(join(vault, 'n.md'), 'my own')
  program('mirabase', cli(root))
  const own = await folder()
  assert.equal(own.status, 0, own.out)
  assert.match(own.out, /something else was in the place of the link .*n\.md\. It is now .*n \(in place of a link 3\)\.md/u)
  assert.equal(readFileSync(join(vault, 'n (in place of a link 3).md'), 'utf8'), 'my own')
  assert.deepEqual(links(), all)
})

test('--folder with a link to the folder is the folder itself', async (t) => {
  const api = await engine(t)
  const { run, program, root } = setup(t)
  const real = join(realpathSync(root), 'real')
  mkdirSync(real)
  symlinkSync(real, join(root, 'link'))
  program('mirabase', cli(root))
  for (const name of ['link', 'real']) assert.equal((await run(['_blank', '--no-agents', '--folder', join(root, name)], env(api))).status, 0)
  assert.deepEqual(commands(root).filter((line) => line.startsWith('sync|')).map((line) => line.split('|')[1]), [real, real])
})

test('--folder goes on with what the CLI knows, under the spelling it was synced with last', async (t) => {
  const api = await engine(t)
  const { run, program, root, home } = setup(t)
  const vault = join(realpathSync(root), 'vault')
  const states = join(home, '.local/state/mirabase')
  mkdirSync(vault)
  symlinkSync(vault, join(root, 'link'))
  program('mirabase', cli(root))
  const space = api.addSpace('ext:blank-notes', {})
  const used = (name, at, meta) => {
    mkdirSync(join(states, name), { recursive: true })
    writeFileSync(join(states, name, 'meta.json'), JSON.stringify({ dir: vault, space: space.id, api_url: api.url, ...meta }))
    utimesSync(join(states, name, 'meta.json'), at, at)
  }
  used('a', 1000, { branch: 'one', branch_id: 'br_old' })
  used('b', 3000, { branch: 'two', branch_id: 'br_hand', space: 'ext:blank-notes', dir: join(root, 'link') })
  used('c', 2000, { branch: 'three', branch_id: 'br_other' })
  used('d', 4000, { branch: 'four', branch_id: 'br_wrong', space: 'ext:another' })
  for (const branch of ['br_old', 'br_hand', 'br_other', 'br_wrong']) api.branches.set(branch, 'active')
  const by = async (ref) => {
    const { status, out } = await run(['_blank', '--no-agents', '--add-to-existing', '--space', ref, '--folder', vault], env(api))
    assert.equal(status, 0, out)
    return commands(root).filter((line) => line.startsWith('sync|')).at(-1).split('|').slice(1, 6)
  }
  assert.deepEqual(await by('ext:blank-notes'), [join(root, 'link'), '--space', 'ext:blank-notes', '--branch', 'br_hand'])
  used('c', 5000, { branch: 'three', branch_id: 'br_other' })
  assert.deepEqual(await by(space.id), [vault, '--space', space.id, '--branch', 'br_other'])
  used('b', 6000, { branch: 'two', branch_id: 'br_hand', space: 'ext:blank-notes', dir: join(root, 'link') })
  assert.deepEqual((await by(space.id)).slice(0, 3), [join(root, 'link'), '--space', 'ext:blank-notes'])
})

test('--folder does not merge an older branch over other notes in the folder', async (t) => {
  const api = await engine(t)
  const { run, program, root, home } = setup(t)
  const vault = join(root, 'vault')
  const state = join(home, '.local/state/mirabase/a')
  for (const dir of [join(vault, 'Sub'), join(vault, 'Empty'), state]) mkdirSync(dir, { recursive: true })
  program('mirabase', cli(root))
  const folder = () => run(['_blank', '--no-agents', '--folder', vault], env(api))
  api.refuse = (method, path) => (path.endsWith('/merge') ? { status: 503, code: 'unavailable' } : null)
  assert.equal((await folder()).status, 1)
  api.refuse = () => null
  // The notes are put back, and the folder is synced to another branch by hand, which is merged.
  writeFileSync(join(vault, 'x y.md'), 'x')
  writeFileSync(join(vault, 'Sub/z.md'), 'z')
  writeFileSync(join(vault, 'same.md'), 'n')
  writeFileSync(join(vault, 'back.md'), 'v1')
  writeFileSync(join(state, 'meta.json'), JSON.stringify({ dir: vault, space: api.space('ext:blank-notes').id, api_url: api.url, branch: 'later', branch_id: 'br_later' }))
  api.branches.set('br_1', 'active').set('br_later', 'merged')
  api.diffs.set('br_1', [
    { path: '/same.md', change: 'modified', kind: 'file', sha256: sha('n') }, { path: '/back.md', change: 'modified', kind: 'file', sha256: sha('v2 draft') },
    { path: '/only there.md', change: 'added', kind: 'file', sha256: sha('o') }, { path: '/Sub', change: 'added', kind: 'directory' },
    { path: '/gone.md', change: 'deleted' }, { path: '/Empty', change: 'deleted' },
    { path: '/x y.md', change: 'deleted' }, { path: '/Sub', change: 'deleted' },
  ])
  const before = synced(root).length
  const { status, out } = await folder()
  assert.equal(status, 1)
  assert.match(out, /these notes in your folder are not what it has:\n {2}\/back\.md \(another text there\)\n {2}\/x y\.md \(deleted there\)\n {2}\/Sub \(deleted there\)\nerror: nothing was merged and nothing was synced/u)
  assert.equal(api.merges.length, 0)
  assert.equal(synced(root).length, before)
  // Moved out, as it says.
  renameSync(join(vault, 'back.md'), join(root, 'back.md'))
  renameSync(join(vault, 'x y.md'), join(root, 'x y.md'))
  renameSync(join(vault, 'Sub'), join(root, 'Sub'))
  const after = await folder()
  assert.equal(after.status, 0, after.out)
  assert.deepEqual(api.merges.map(({ branch }) => branch), ['br_1', 'br_2'])
})

test('--folder goes on with its own folder and refuses another one', async (t) => {
  const api = await engine(t)
  const { run, program, root } = setup(t)
  program('mirabase', cli(root))
  for (const name of ['a', 'b', 'c']) mkdirSync(join(root, name))
  const folder = (name, ...more) => run(['_blank', '--no-agents', '--folder', join(root, name), ...more], env(api))
  for (let time = 1; time <= 2; time += 1) assert.equal((await folder('a')).status, 0)
  assert.equal(synced(root).length, 2)
  const other = await folder('b')
  assert.equal(other.status, 1)
  assert.match(other.out, /nothing on this computer says that the Space .* was filled from .*Nothing was changed/su)
  assert.equal(synced(root).length, 2, 'nothing was synced')
  assert.equal((await folder('b', '--add-to-existing')).status, 0)
  assert.equal((await folder('a')).status, 0, 'the first folder is still known')
  // The same when the first run was cut off right after its merge, and only its answer was lost.
  const space = api.space('ext:blank-notes')
  space.description = space.description.replace(')', ', installing)')
  assert.equal((await folder('a')).status, 0, 'nothing is in the Space yet')
  space.description = space.description.replace(')', ', installing)')
  space.files.set('/a.md', 'a')
  const cut = await folder('c')
  assert.equal(cut.status, 1)
  assert.match(cut.out, /nothing on this computer says that the Space .* was filled from .*Nothing was changed/su)
  assert.equal(synced(root).length, 5)
  // Neither may the sample files come into someone's folder.
  await run(['_blank', '--no-agents'], env(api))
  assert.equal((await folder('a', '--space', 'ext:blank')).status, 1)
  assert.equal(synced(root).length, 5)
})

test('--folder knows its Space when another name starts alike, and by its id', async (t) => {
  const api = await engine(t)
  const { run, program, root } = setup(t)
  program('mirabase', cli(root))
  const folder = (name, space) => { mkdirSync(join(root, name), { recursive: true }); return run(['_blank', '--no-agents', '--space', space, '--folder', join(root, name)], env(api)) }
  const [home, office] = ['ext:second-brain-notes-work-home', 'ext:second-brain-notes-work-office']
  for (const [name, space] of [['a', home], ['b', office], ['a', home], ['b', office]]) {
    const { status, out } = await folder(name, space)
    assert.equal(status, 0, out)
  }
  const byId = await folder('a', api.space(home).id)
  assert.equal(byId.status, 0, byId.out)
  assert.equal((await folder('b', api.space(home).id)).status, 1)
  // The branch of a stopped run is found under the other spelling too.
  api.refuse = (method, path) => (path.endsWith('/merge') ? { status: 503, code: 'unavailable' } : null)
  assert.equal((await folder('a', home)).status, 1)
  api.refuse = () => null
  const left = synced(root).at(-1)
  api.branches.set(left, 'active')
  assert.equal((await folder('a', api.space(home).id)).status, 0)
  assert.equal(synced(root).at(-1), left)
})

test('--folder does not take over a branch that only has the name of the last one', async (t) => {
  const api = await engine(t)
  const { run, program, root, home } = setup(t)
  const vault = join(root, 'vault')
  const state = join(home, '.local/state/mirabase/a')
  for (const dir of [vault, state]) mkdirSync(dir, { recursive: true })
  program('mirabase', cli(root))
  const space = api.addSpace('ext:blank-notes', {})
  // As CLI 0.11.8 leaves it: no id of the branch.
  writeFileSync(join(state, 'meta.json'), JSON.stringify({ dir: vault, space: space.id, api_url: api.url, branch: 'vault update' }))
  writeFileSync(join(state, 'sync-manifest.json'), '{}')
  const at = (time) => utimesSync(join(state, 'sync-manifest.json'), new Date(time), new Date(time))
  api.names.set('vault%20update', 'br_named')
  api.branches.set('br_named', 'active')
  api.opened = '2026-03-01T10:00:00.123456Z'
  const folder = async () => { const { status, out } = await run(['_blank', '--no-agents', '--folder', vault], env(api)); assert.equal(status, 0, out) }
  at('2026-03-01T09:59:59Z')
  await folder()
  assert.deepEqual(synced(root), ['br_1'], 'opened after the last sync: of somebody else')
  at('2026-03-01T10:00:01Z')
  await folder()
  assert.deepEqual(synced(root), ['br_1', 'br_named'])
  assert.deepEqual(api.merges.map(({ branch }) => branch), ['br_1', 'br_named'])
})

test('--folder refuses a .mirabaseignore that is a link', async (t) => {
  const api = await engine(t)
  const { run, program, root } = setup(t)
  const vault = join(root, 'my vault')
  mkdirSync(join(vault, 'dot'), { recursive: true })
  writeFileSync(join(vault, 'dot/ignore'), 'Journal/\n')
  symlinkSync('dot/ignore', join(vault, '.mirabaseignore'))
  program('mirabase', cli(root))
  const folder = () => run(['_blank', '--no-agents', '--folder', vault], env(api))
  const { status, out } = await folder()
  assert.equal(status, 1)
  assert.match(out, /\.mirabaseignore is a symbolic link.*Nothing was sent/su)
  assert.deepEqual(api.calls, [])
  assert.ok(!existsSync(join(root, 'cli.log')))
  // The command it prints puts the file there.
  execFileSync('bash', ['-c', /^ {2}(cd .*)$/mu.exec(out)[1]])
  assert.ok(lstatSync(join(vault, '.mirabaseignore')).isFile())
  assert.equal(readFileSync(join(vault, '.mirabaseignore'), 'utf8'), 'Journal/\n')
  assert.equal((await folder()).status, 0)
})

test('--folder prints commands that load the address and the key of the stack that was named', async (t) => {
  const api = await engine(t)
  const { run, program, root } = setup(t)
  const vault = join(root, 'vault')
  mkdirSync(vault)
  program('docker', `echo "export MIRABASE_API_URL='${api.url}'"; echo "export MIRABASE_API_KEY='${ROOT_KEY}'"`)
  program('mirabase', `[ "$1 $2" != 'branch diff' ] || { echo "$MIRABASE_API_URL $MIRABASE_API_KEY $3" >>'${root}/diff.log'; exit; }\n${cli(root)}`)
  for (const [target, more] of [[['--starter', '-p', 'other'], {}], [['--container', 'mb'], {}], [[], env(api)], [['--starter', '--url', api.url], {}]]) {
    const folder = () => run(['_blank', '--no-agents', '--folder', vault, ...target], more)
    api.refuse = (method, path) => (path.endsWith('/merge') ? { status: 503, code: 'unavailable' } : null)
    assert.equal((await folder()).status, 1)
    api.refuse = () => null
    const left = synced(root).at(-1)
    api.branches.set(left, 'abandoned')
    const { status, out } = await folder()
    assert.equal(status, 0, out)
    assert.ok(!out.includes(ROOT_KEY))
    const lines = out.split('\n').filter((line) => /^ {2}(eval|export|mirabase) /u.test(line))
    assert.equal(lines.length, target.includes('--url') ? 3 : 2, out)
    execFileSync('bash', ['-c', lines.join('\n')], { env: { PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH}`, ...(more.MIRABASE_API_KEY && { MIRABASE_API_KEY: ROOT_KEY }) } })
    assert.equal(readFileSync(join(root, 'diff.log'), 'utf8').trim().split('\n').at(-1), `${api.url} ${ROOT_KEY} ${left}`)
  }
})

test('two Spaces whose names start alike do not share a key or instructions', async (t) => {
  const api = await engine(t)
  const { run, config } = setup(t)
  const files = () => readdirSync(config).map((name) => readFileSync(join(config, name), 'utf8'))
  assert.equal((await run(['_blank', '--space', 'ext:a-very-long-project-name-one'], env(api))).status, 0)
  const before = files()
  const { status, out } = await run(['_blank', '--space', 'ext:a-very-long-project-name-two'], env(api))
  assert.equal(status, 1)
  assert.match(out, /belongs to the Space ext:a-very-long-project-name-one, so it was left alone/u)
  assert.deepEqual(files(), before)
})

test('a template from elsewhere cannot reach outside its folder', async (t) => {
  const api = await engine(t)
  const { run, root } = setup(t)
  const dir = join(root, 'theirs')
  const manifest = JSON.parse(readFileSync(join(SPACES_DIR, '_blank/template.json'), 'utf8'))
  for (const change of [{ instructions: '../secret.md' }, { instructions: '/etc/hosts.md' }, { name: '../../x' }, { access: 'admin' }]) {
    rmSync(dir, { recursive: true, force: true })
    cpSync(join(SPACES_DIR, '_blank'), dir, { recursive: true })
    writeFileSync(join(dir, 'template.json'), JSON.stringify({ ...manifest, agents: [{ ...manifest.agents[0], ...change }] }))
    const { status, out } = await run([dir], env(api))
    assert.equal(status, 1)
    assert.match(out, /is not a template of format 1/u)
  }
  assert.deepEqual(api.calls, [])
})

test('command lines that cannot work', async (t) => {
  const { run } = setup(t)
  for (const [args, status, message] of [
    [[], 2, /name a template/u],
    [['_blank', '--starter', '--cloud'], 2, /choose one of/u],
    [['_blank', '--space', 'my space'], 2, /--space takes/u],
    [['_blank', '--space', '../x'], 2, /--space takes/u],
    [['_blank', '--agents', 'nobody', '--starter'], 2, /has no agent 'nobody'/u],
    [['_blank', '--what'], 2, /unknown option/u],
    [['_blank', '--access', 'admin', '--starter'], 2, /--access takes/u],
    [['_blank', '--empty', '--space', 'ext:x', '--starter'], 2, /has no empty structure/u],
    [['project-memory', '--empty', '--starter'], 2, /name its Space/u],
    [['missing', '--starter'], 1, /there is no template 'missing'/u],
    [['_blank'], 1, /say which Mirabase to use/u],
    [['_blank', '--cloud'], 1, /set MIRABASE_API_KEY/u],
  ]) {
    const result = await run(args)
    assert.equal(result.status, status, args.join(' '))
    assert.match(result.out, message)
  }
  const plain = await run(['_blank'], { MIRABASE_API_URL: 'http://mirabase.example.com', MIRABASE_API_KEY: ROOT_KEY })
  assert.equal(plain.status, 1)
  assert.match(plain.out, /would send the key unencrypted/u)
})
