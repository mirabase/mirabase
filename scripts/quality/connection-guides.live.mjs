// Runs the Multica section of docs/mcp.md against a local engine, command by command as the page has them, and checks
// what the section promises: each agent's writes carry its own name, a write based on an old version is refused, and
// one agent finds what the other saved.
//
//   eval "$(docker exec <container> /opt/mirabase/all-in-one/start.sh env)"   # or the starter's `env` line
//   node --test scripts/quality/connection-guides.live.mjs
//
// It needs bash, curl and jq, and an engine on 127.0.0.1 with its root key. It works in Spaces of its own, writes the
// keys into a temporary home folder and revokes them at the end. Two programs are stand-ins on PATH: `multica`, which
// keeps agents in a file and takes only the commands and flags of Multica's CLI reference, and `docker`, which answers
// the starter's `env` command with the address and key from the environment. CI does not run this file: its
// name does not end in .test.mjs. Use an engine you throw away, and wait a minute between runs: one run takes a good
// part of the requests a key may send in a minute, and the revoked keys stay in the engine's list.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { blockWith, codeBlocks } from '../docs/code-blocks.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const { MIRABASE_API_URL: api, MIRABASE_API_KEY: rootKey } = process.env
if (!api || !rootKey) throw new Error('set MIRABASE_API_URL and MIRABASE_API_KEY to a local engine and its root key (see the top of this file)')
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(api).hostname)) throw new Error(`${new URL(api).hostname} is not this machine: this check creates agents and keys, so it runs against a local engine only`)

const blocks = codeBlocks(readFileSync(join(root, 'docs/mcp.md'), 'utf8'))
const guide = (heading, text) => blockWith(blocks, heading, text).code
const KEY_STEPS = 'Give the agent its own key'
const run = Date.now().toString(36)
const space = `ext:multica-${run}`
const home = mkdtempSync(join(tmpdir(), 'mirabase-guide-'))
const bin = join(home, 'bin')
const multicaState = join(home, 'multica.json')

const STAND_INS = {
  docker: `#!/usr/bin/env node
const args = process.argv.slice(2).join(' ')
if (args.startsWith('ps ')) process.exit(0)
if (/^compose .*ps -q engine$/.test(args)) { console.log('stand-in'); process.exit(0) }
if (!/^compose .*exec -T engine node dist\\/starter\\/main\\.js env$/.test(args)) process.exit(1)
console.log("export MIRABASE_API_URL='" + process.env.STAND_IN_URL + "'\\nexport MIRABASE_API_KEY='" + process.env.STAND_IN_ROOT_KEY + "'")
`,
  multica: `#!/usr/bin/env node
const fs = require('node:fs')
const file = process.env.STAND_IN_MULTICA
const state = JSON.parse(fs.readFileSync(file, 'utf8'))
const args = process.argv.slice(2)
const fail = (text) => { console.error('multica: ' + text); process.exit(2) }
const take = (flag, value = true) => {
  const at = args.indexOf(flag)
  return at < 0 ? undefined : args.splice(at, value ? 2 : 1)[value ? 1 : 0]
}
const output = take('--output') ?? 'table'
const agentOf = (id) => state.agents.find((agent) => agent.id === id) ?? fail('no agent ' + id)
const show = (agent) => console.log(output === 'json' ? JSON.stringify(agent) : agent.name + '  ' + agent.id)
const command = args.slice(0, 2).join(' ')
if (command === 'agent get') {
  if (args.length !== 3) fail('unexpected ' + args.slice(3))
  show(agentOf(args[2]))
} else if (command === 'agent update') {
  if (!take('--mcp-config-stdin', false)) fail('nothing to update')
  if (args.length !== 3) fail('unexpected ' + args.slice(3))
  const agent = agentOf(args[2])
  const text = fs.readFileSync(0, 'utf8')
  if (text.trim() === '') fail('empty configuration')
  agent.mcp_config = JSON.parse(text)
  fs.writeFileSync(file, JSON.stringify(state))
  show(agent)
} else if (command === 'skill import') {
  const url = take('--url') ?? fail('--url is required')
  if (args.length !== 2) fail('unexpected ' + args.slice(2))
  state.skills.push({ id: 'skl_' + state.skills.length, url })
  fs.writeFileSync(file, JSON.stringify(state))
  console.log(url.split('/').at(-1) + '  ' + state.skills.at(-1).id)
} else if (args.slice(0, 3).join(' ') === 'agent skills add') {
  const ids = (take('--skill-ids') ?? fail('--skill-ids is required')).split(',')
  if (args.length !== 4) fail('unexpected ' + args.slice(4))
  for (const id of ids) if (!state.skills.some((skill) => skill.id === id)) fail('no skill ' + id)
  agentOf(args[3]).skills = ids
  fs.writeFileSync(file, JSON.stringify(state))
} else fail('unknown command ' + args.join(' '))
`,
}

/** Runs commands of the guide the way a person does: in bash, in the checkout, with a home folder of their own. */
function shell(code, { withRootKey = false } = {}) {
  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: home, NO_PROXY: '*', no_proxy: '*',
    STAND_IN_URL: api, STAND_IN_ROOT_KEY: rootKey, STAND_IN_MULTICA: multicaState,
    ...(withRootKey ? { MIRABASE_API_URL: api, MIRABASE_API_KEY: rootKey } : {}),
  }
  const result = spawnSync('bash', ['-c', `set -eo pipefail\n${code}`], { cwd: root, env, encoding: 'utf8', timeout: 60_000 })
  // Keys stay out of the test's own output, also when it fails.
  const clean = (text) => text.replaceAll(/\bmb_[\w-]+/gu, 'mb_…')
  return { status: result.status, output: result.stdout + result.stderr, printed: clean(result.stdout + result.stderr) }
}
const keyIn = (file) => /AGENT_KEY='?([^'\n]+)/u.exec(readFileSync(file, 'utf8'))[1]

async function rest(method, path, key = rootKey, body = undefined) {
  const response = await fetch(`${api}${path}`, {
    method, headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return { status: response.status, json: await response.json().catch(() => undefined) }
}

/** Every key of the engine, page by page. */
async function allKeys() {
  const keys = []
  for (let cursor = ''; cursor !== null;) {
    const page = (await rest('GET', `/v2/api-keys?limit=100${cursor && `&cursor=${cursor}`}`)).json
    keys.push(...page.data)
    cursor = page.next_cursor ?? null
  }
  return keys
}

/** An MCP client with nothing but the entry of the guide: its address and its headers. */
class Client {
  constructor(entry) { this.entry = entry; this.id = 0 }
  async request(method, params) {
    const response = await fetch(this.entry.url, {
      method: 'POST',
      headers: { ...this.entry.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, ...(params ? { params } : {}) }),
    })
    const text = await response.text()
    if (response.status !== 200) return { status: response.status }
    const data = response.headers.get('content-type').startsWith('text/event-stream') ? /^data: (.+)$/mu.exec(text)[1] : text
    return { status: 200, ...JSON.parse(data) }
  }
  async tool(name, args = {}) {
    const { result, error } = await this.request('tools/call', { name, arguments: args })
    assert.ok(result, `${name}: ${JSON.stringify(error)}`)
    const text = result.content[0].text
    let value
    try { value = JSON.parse(text) } catch { value = text }
    return { failed: result.isError === true, value, text }
  }
}

const people = {}
let spaceId

before(() => {
  mkdirSync(bin)
  for (const [name, source] of Object.entries(STAND_INS)) { writeFileSync(join(bin, name), source); chmodSync(join(bin, name), 0o755) }
  writeFileSync(multicaState, JSON.stringify({
    skills: [],
    agents: [
      { id: 'agt_frontend', name: 'Frontend', mcp_config: { mcpServers: { tracker: { type: 'http', url: 'https://tracker.example/mcp' } } } },
      { id: 'agt_reviewer', name: 'Reviewer', mcp_config: null },
      { id: 'agt_foreign', name: 'Foreign', mcp_config: null, mcp_config_redacted: true },
    ],
  }))
})

after(async () => {
  const keys = (await allKeys()).filter((key) => !key.revoked_at)
  for (const { principal } of Object.values(people)) {
    for (const key of keys.filter((item) => item.principal_id === principal)) await rest('DELETE', `/v2/api-keys/${key.id}`)
  }
  rmSync(home, { recursive: true, force: true })
})

test('step 1, with self-host.sh: a key for "frontend", and its display name set with the root key', async () => {
  const text = codeBlocksText('./scripts/self-host.sh agent --starter --name frontend --space ext:acme-web')
  const issued = shell(text.replace('ext:acme-web', space))
  assert.equal(issued.status, 0, issued.printed)
  const file = join(home, '.config/mirabase/agent-frontend.env')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  people.frontend = { key: keyIn(file) }
  assert.ok(!issued.output.includes(people.frontend.key), 'the key is not printed')
  const named = shell(guide('Multica', '"display_name": "Frontend"'))
  assert.equal(named.status, 0, named.printed)
  assert.equal(named.output, '', 'the command prints nothing')
  const me = (await rest('GET', '/v2/whoami', people.frontend.key)).json
  people.frontend.principal = me.principal.id
  assert.equal(me.principal.display_name, 'Frontend')
})

test('step 1, by hand: the commands of "Give the agent its own key" with a name and a display name', async () => {
  const issue = guide(KEY_STEPS, 'AGENT_ID=$(curl')
    .replace('"name": "coding-agent"', '"name": "reviewer"')
    .replace('{"kind": "agent", ', '{"kind": "agent", "display_name": "Reviewer", ')
  assert.ok(issue.includes('"name": "reviewer"') && issue.includes('"display_name": "Reviewer"'), 'the guide still has the two places to change')
  const code = [guide(KEY_STEPS, '"memory:candidate"]\''), `SPACE=${space}`, issue,
    guide('Keep, revoke and replace the key', 'agent.env').replaceAll('agent.env', 'agent-reviewer.env'),
    guide(KEY_STEPS, 'mira.whoami')].join('\n')
  const result = shell(code, { withRootKey: true })
  assert.equal(result.status, 0, result.printed)
  assert.deepEqual(JSON.parse(result.output.trim().split('\n').at(-1)).sort(), ['knowledge:read', 'knowledge:write', 'memory:candidate'])
  const file = join(home, '.config/mirabase/agent-reviewer.env')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  people.reviewer = { key: keyIn(file) }
  people.reviewer.principal = (await rest('GET', '/v2/whoami', people.reviewer.key)).json.principal.id
  assert.notEqual(people.reviewer.principal, people.frontend.principal)
  spaceId = (await rest('GET', `/v2/spaces/${space}`)).json.id
})

test('step 2, the pasted configuration: each agent connects as itself', async () => {
  for (const [name, displayName] of [['frontend', 'Frontend'], ['reviewer', 'Reviewer']]) {
    const entry = JSON.parse(guide('Multica', '"type": "http"')
      .replace('https://api.mirabase.io', api).replace("<the agent's key>", people[name].key))
    const client = new Client(entry)
    const { result } = await client.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'guide-check', version: '0' } })
    assert.equal(result.protocolVersion, '2025-11-25')
    const tools = (await client.request('tools/list')).result.tools.map((tool) => tool.name)
    assert.ok(tools.includes('mira.files.write') && tools.includes('mira.search'), tools.join(' '))
    const me = (await client.tool('mira.whoami')).value
    assert.equal(me.principal.display_name, displayName)
    assert.equal(me.key.name ?? me.key_name, name)
    people[name].client = client
  }
  const stranger = new Client({ url: `${api}/mcp`, headers: { Authorization: "Bearer <the agent's key>" } })
  assert.equal((await stranger.request('tools/list')).status, 401, 'the placeholder itself is refused')
})

test('step 2, the CLI: Mirabase is added to the servers an agent has, and no key is printed', () => {
  const command = guide('Multica', '--mcp-config-stdin').replaceAll('<multica-agent-id>', 'agt_frontend')
  const result = shell(command)
  assert.equal(result.status, 0, result.printed)
  assert.equal(result.output.trim(), 'Frontend  agt_frontend')
  const config = (id) => JSON.parse(readFileSync(multicaState, 'utf8')).agents.find((agent) => agent.id === id).mcp_config
  assert.deepEqual(config('agt_frontend').mcpServers, {
    tracker: { type: 'http', url: 'https://tracker.example/mcp' },
    mirabase: { type: 'http', url: `${api}/mcp`, headers: { Authorization: `Bearer ${people.frontend.key}` } },
  })
  const refused = shell(command.replaceAll('agt_frontend', 'agt_foreign'))
  assert.notEqual(refused.status, 0, 'a login that may not read the configuration must not replace it')
  assert.match(refused.output, /this login cannot read the MCP configuration/u)
  assert.equal(config('agt_foreign'), null)
})

test('step 3: the skills are imported and added by the ids the import prints', () => {
  const code = guide('Multica', 'multica skill import')
  const [loop, add] = [code.slice(0, code.indexOf('multica agent skills')), code.slice(code.indexOf('multica agent skills'))]
  const imported = shell(loop)
  assert.equal(imported.status, 0, imported.printed)
  const ids = imported.output.trim().split('\n').map((line) => line.split('  ')[1])
  assert.equal(ids.length, 5)
  assert.equal((add.match(/<id>/gu) ?? []).length, ids.length, 'one placeholder for each imported skill')
  const added = shell(add.replace('<multica-agent-id>', 'agt_frontend').replace(/<id>(?:,<id>)*/u, ids.join(',')))
  assert.equal(added.status, 0, added.printed)
})

test('each write carries the name of the agent that made it', async () => {
  // The two ways the guide gives. The feed starts at the cursor it is given; without one, at the present.
  const text = readFileSync(join(root, 'docs/mcp.md'), 'utf8')
  const documented = (path) => {
    assert.ok(text.includes(`\`GET ${path}\``), `docs/mcp.md still says GET ${path}`)
    return path.replace('{space_id}', spaceId)
  }
  const feed = (name) => documented('/v2/spaces/{space_id}/changes?actor_id=<principal id>').replace('<principal id>', people[name].principal)
  const names = { frontend: 'Frontend', reviewer: 'Reviewer' }
  const start = {}
  for (const name of Object.keys(names)) start[name] = (await rest('GET', feed(name), people.reviewer.key)).json.cursor
  for (const name of Object.keys(names)) {
    const written = await people[name].client.tool('mira.files.write', { path: `/notes/${name}.md`, content: `# ${name}\n\nWritten by ${name}.\n` })
    assert.equal(written.failed, false, written.text)
  }
  for (const [name, displayName] of Object.entries(names)) {
    const own = (await rest('GET', `${feed(name)}&cursor=${start[name]}`, people.reviewer.key)).json.data
    assert.deepEqual(own.map((change) => change.path), [`/notes/${name}.md`], `the feed of ${name} shows its writes alone`)
    assert.equal(own[0].actor_display_name, displayName)
    assert.equal(own[0].written_by.writer_name, name)
  }
  const activity = (await rest('GET', documented('/v2/spaces/{space_id}/activity'), people.reviewer.key)).json.data
  assert.deepEqual(Object.fromEntries(activity.map((item) => [item.display_name, item.files.map((file) => file.path)])),
    { Frontend: ['/notes/frontend.md'], Reviewer: ['/notes/reviewer.md'] })
})

test('a write based on an old version is refused and changes nothing', async () => {
  const path = '/shared/plan.md'
  const { frontend, reviewer } = people
  assert.equal((await frontend.client.tool('mira.files.write', { path, content: 'first\n' })).failed, false)
  const version = async (agent) => {
    const { value } = await agent.client.tool('mira.files.read', { path })
    assert.match(value.version_id, /^ver_/u)
    return value.version_id
  }
  const seen = await version(frontend)
  const update = await reviewer.client.tool('mira.files.write', { path, content: 'second, by the reviewer\n', if_match: await version(reviewer) })
  assert.equal(update.failed, false, update.text)
  const stale = await frontend.client.tool('mira.files.write', { path, content: 'third, from an old copy\n', if_match: seen })
  assert.equal(stale.failed, true, 'the old copy replaced the newer text')
  assert.match(stale.text, /precondition_failed/u)
  assert.equal((await frontend.client.tool('mira.files.read', { path })).value.text.trimEnd(), 'second, by the reviewer')
  const again = await frontend.client.tool('mira.files.write', { path, content: 'third, after reading again\n', if_match: await version(frontend) })
  assert.equal(again.failed, false, again.text)
})

test('one agent finds what the other saved', async () => {
  const { frontend, reviewer } = people
  const words = `quokka${run} release`
  assert.doesNotMatch((await reviewer.client.tool('mira.search', { query: words })).text, /ships on Thursday/u)
  const saved = await frontend.client.tool('mira.files.write', { path: '/decisions/release.md', content: `# Release\n\nThe ${words} ships on Thursday.\n` })
  assert.equal(saved.failed, false, saved.text)
  let hits = ''
  for (let attempt = 0; attempt < 20 && !hits.includes('/decisions/release.md'); attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 500))
    hits = (await reviewer.client.tool('mira.search', { query: words })).text
  }
  assert.match(hits, /ships on Thursday/u)
})

test('with one key for both, every write carries that one name', async () => {
  const shared = people.frontend.client.entry
  for (const name of ['one', 'two']) assert.equal((await new Client(shared).tool('mira.files.write', { path: `/one-key/${name}.md`, content: `${name}\n` })).failed, false)
  const activity = (await rest('GET', `/v2/spaces/${spaceId}/activity`, people.reviewer.key)).json.data
  const writers = activity.filter((item) => item.files.some((file) => file.path.startsWith('/one-key/')))
  assert.deepEqual(writers.map((item) => item.display_name), ['Frontend'])
  assert.equal(writers[0].files.filter((file) => file.path.startsWith('/one-key/')).length, 2)
})

test('the key list shows every live key; a revoked one stops at the next request, and the other agent goes on', async () => {
  const list = guide('Keep, revoke and replace the key', 'curl -fsS -X DELETE')
  const auth = 'AUTH="Authorization: Bearer $MIRABASE_API_KEY"\n'
  const [show, revoke] = list.split('\n')
  // A page holds 20 keys unless asked for more, in the order of their ids, so with many keys some fall off it.
  for (let extra = 0; extra < 21; extra += 1) {
    const issued = await rest('POST', '/v2/api-keys', rootKey, { actor_id: people.reviewer.principal, name: `extra-${extra}`, grant_capabilities: ['knowledge:read'] })
    assert.equal(issued.status, 201, JSON.stringify(issued.json?.error))
  }
  const shown = shell(auth + show, { withRootKey: true })
  assert.equal(shown.status, 0, shown.printed)
  assert.ok((await allKeys()).length <= 100, 'this engine has more than one page of keys: use a fresh one')
  const live = (await allKeys()).filter((key) => !key.revoked_at)
  assert.deepEqual(shown.output.trim().split('\n').map((line) => line.split('  ')[0]).sort(), live.map((key) => key.id).sort())
  const keyId = live.find((key) => key.principal_id === people.frontend.principal).id
  assert.match(shown.output, new RegExp(`${keyId}  frontend  `, 'u'))
  const revoked = shell(auth + revoke.replace('<key id>', keyId), { withRootKey: true })
  assert.equal(revoked.status, 0, revoked.printed)
  assert.ok(!shell(auth + show, { withRootKey: true }).output.includes(keyId), 'a revoked key is not listed')
  assert.equal((await people.frontend.client.request('tools/list')).status, 401)
  assert.equal((await people.reviewer.client.request('tools/list')).status, 200)
})

/** A command the guide gives in running text, between backquotes. */
function codeBlocksText(command) {
  assert.ok(readFileSync(join(root, 'docs/mcp.md'), 'utf8').includes(`\`${command}\``), `docs/mcp.md still says ${command}`)
  return command
}
