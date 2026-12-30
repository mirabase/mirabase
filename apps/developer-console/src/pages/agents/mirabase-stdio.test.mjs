// Run with: node --test mirabase-stdio.test.mjs. Only synthetic data and loopback.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const script = fileURLToPath(new URL('mirabase-stdio.mjs', import.meta.url))
const credential = 'fixture-' + randomUUID()
const identity = 's-' + randomUUID()
const version = '2025-11-25'
const init = { jsonrpc: '2.0', id: 0, method: 'initialize', params: {
  protocolVersion: '2025-06-18', clientInfo: { name: 'fixture', version: '1' }, capabilities: {},
}}
const ready = { jsonrpc: '2.0', method: 'notifications/initialized' }
const call = (id, name) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } })
const reply = (id, result) => ({ jsonrpc: '2.0', id, result })
const listing = { jsonrpc: '2.0', id: '列表', method: 'tools/list', params: {} }
const context = { protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } }

function launch(env, args = []) {
  const child = spawn(process.execPath, [script, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  let out = '', err = ''
  child.stdout.setEncoding('utf8').on('data', line => { out += line })
  child.stderr.setEncoding('utf8').on('data', line => { err += line })
  child.stdin.on('error', () => {})
  const timer = setTimeout(() => child.kill(), 10_000)
  const done = once(child, 'close').then(([code, signal]) => {
    clearTimeout(timer)
    assert.equal(signal, null)
    assert.ok(!out.includes(credential) && !err.includes(credential), 'Credential exposed')
    assert.ok(!out.includes(identity) && !err.includes(identity), 'Session ID exposed')
    const messages = out.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    return { code, err, messages }
  })
  const send = (...messages) => child.stdin.write(messages.map(m => typeof m === 'string' ? m : JSON.stringify(m)).join('\r\n') + '\r\n')
  return { child, done, send, text: () => out }
}
async function run(env, messages = [], args = []) {
  const p = launch(env, args)
  if (messages.length) p.send(...messages)
  p.child.stdin.end()
  return p.done
}
async function fixture(t, respond, session = true) {
  const seen = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const msg = JSON.parse(body)
    const headers = req.headers
    seen.push({
      method: req.method, path: req.url, msg,
      auth: headers.authorization === 'Bearer ' + credential,
      accept: headers.accept, session: headers['mcp-session-id'] === identity,
      version: headers['mcp-protocol-version'],
    })
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8',
        ...(session ? { 'mcp-session-id': identity } : {}), 'mcp-protocol-version': version })
      res.end('event: message\ndata: ' + JSON.stringify(reply(msg.id, context)) + '\n\n')
    } else if (!msg.method || msg.method.startsWith('notifications/')) {
      res.writeHead(202).end()
    } else {
      await respond(msg, res)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const url = 'http://127.0.0.1:' + server.address().port + '/mcp'
  return { seen, url, env: { MIRABASE_AGENT_AUTH: credential, MIRABASE_MCP_URL: url } }
}
function json(res, body, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

test('handshake, negotiated version, session, initialized, list, parallel tool calls, SSE and typed IDs', async t => {
  const { seen, env } = await fixture(t, async (msg, res) => {
    if (msg.method === 'tools/list') return json(res, reply(msg.id, { tools: [{ name: 'fixture.read' }] }))
    if (msg.id === '1') return json(res, reply(msg.id, { content: [{ type: 'text', text: 'fast' }] }))
    await sleep(40)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const content = Buffer.from(': heartbeat\r\nid: 8\r\ndata:\r\n\r\nevent: message\r\ndata: {"jsonrpc":"2.0",\r\ndata: "method":"notifications/progress","params":{"progressToken":1,"progress":1}}\r\n\r\ndata: ' +
      JSON.stringify(reply(msg.id, { content: [{ type: 'text', text: '跨行\n🙂' }] })) + '\r\n\r\n')
    for (const byte of content) { res.write(Buffer.from([byte])); if (byte >= 0xe0 || byte === 13) await sleep(1) }
    // Keep the stream open. The adapter must stop at the matching reply.
  })
  const { code, messages, err } = await run(env, [init, ready, listing, call(1, 'fixture.read'), call('1', 'fixture.read')])
  assert.equal(code, 0)
  assert.equal(err, '')
  assert.equal(messages.length, 5)
  assert.deepEqual(messages[0], reply(0, context))
  assert.equal(messages.find(m => m.id === '列表').result.tools[0].name, 'fixture.read')
  assert.equal(messages.find(m => m.id === 1).result.content[0].text, '跨行\n🙂')
  assert.equal(messages.find(m => m.id === '1').result.content[0].text, 'fast')
  assert.equal(messages.filter(m => m.method === 'notifications/progress').length, 1)
  assert.ok(messages.findIndex(m => m.id === '1') < messages.findIndex(m => m.id === 1))
  assert.equal(seen.length, 5)
  assert.equal(seen[0].version, undefined)
  assert.equal(seen[0].session, false)
  assert.equal(seen[1].msg.method, 'notifications/initialized')
  assert.ok(seen.slice(1).every(m => m.session && m.version === version))
  assert.ok(seen.every(m => m.auth && m.method === 'POST' && m.path === '/mcp' && m.accept === 'application/json, text/event-stream'))
})

test('no redirects, no replay, RPC errors and 403 tool results retained, secrets and malformed responses withheld', async t => {
  let followed = false
  const { env, seen, url } = await fixture(t, (msg, res) => {
    const id = msg.id
    if (msg.method === 'redirected') followed = true
    switch (id) {
      case 1: return res.writeHead(307, { location: url + '/redirected' }).end()
      case 2: return json(res, { jsonrpc: '2.0', id, error: { code: -32601, message: 'unknown tool' } })
      case 3: return json(res, reply(id, { isError: true, content: [{ type: 'text', text: 'insufficient_scope' }] }), 403)
      case 4: return json(res, { message: credential }, 401)
      case 5: return json(res, reply(id, { text: credential }))
      case 6: return json(res, reply(987, {}))
      case 7: return res.writeHead(200, { 'content-type': 'text/event-stream' }).end(': disconnected\n\n')
      case 8: return res.writeHead(500, { 'content-type': 'text/plain' }).end(credential)
      case 9: return res.writeHead(202).end()
    }
  }, false)
  const { code, messages, err } = await run(env, [init, ready, ...Array.from({ length: 9 }, (_, i) => call(i + 1, 'fixture.read'))])
  assert.equal(code, 0)
  assert.equal(err, '')
  assert.equal(messages.length, 10)
  const get = id => messages.find(m => m.id === id)
  assert.match(get(1).error.message, /Redirect refused/)
  assert.equal(get(2).error.code, -32601)
  assert.equal(get(3).result.isError, true)
  assert.match(get(4).error.message, /401/)
  for (const id of [5, 6, 7, 8, 9]) assert.equal(get(id).error.code, -32000)
  assert.equal(seen.length, 11)
  assert.ok(seen.every(m => !m.session && m.path === '/mcp'))
  assert.equal(followed, false)
})
test('server requests and client responses on a still-open POST, then cancellation', async t => {
  let stream
  const { env, seen } = await fixture(t, (msg, res) => {
    stream = res
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (msg.id === 6) res.write('data: {"jsonrpc":"2.0","id":"p","method":"ping"}\n\n')
    else res.write(': waiting\n\n')
  })
  const p = launch(env)
  t.after(() => p.child.kill())
  async function until(fn) {
    for (let i = 0; i < 250; i++) { if (fn()) return; await sleep(10) }
    assert.fail('Timed out waiting for exchange')
  }
  p.send(init, ready, call(6, 'fixture.read'))
  await until(() => p.text().includes('"method":"ping"'))
  p.send(reply('p', {}))
  await until(() => seen.some(m => m.msg.id === 'p'))
  stream.end('data: ' + JSON.stringify(reply(6, {})) + '\n\n')
  await until(() => p.text().includes('"id":6'))
  p.send(call(7, 'fixture.read'))
  await until(() => seen.some(m => m.msg.id === 7))
  p.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } })
  p.child.stdin.end()
  const { messages, code, err } = await p.done
  assert.equal(code, 0)
  assert.equal(err, '')
  assert.deepEqual(messages.map(m => m.id), [0, 'p', 6])
  assert.ok(seen.some(m => m.msg.method === 'notifications/cancelled'))
})
test('missing URL, missing key, argv, bad schemes, URL credentials and disabled TLS fail before connecting', async t => {
  const { env, seen } = await fixture(t, (_, res) => res.end())
  const setUrl = MIRABASE_MCP_URL => ({ ...env, MIRABASE_MCP_URL })
  for (const [cfg, args] of [
    [{ MIRABASE_AGENT_AUTH: credential }], [{ MIRABASE_MCP_URL: env.MIRABASE_MCP_URL }],
    [env, ['unexpected']], [setUrl('http://example.invalid/mcp')], [setUrl('file:///mcp')],
    [setUrl(env.MIRABASE_MCP_URL.replace('://', '://user@'))], [setUrl(env.MIRABASE_MCP_URL + '?key=forbidden')],
    [{ ...env, NODE_TLS_REJECT_UNAUTHORIZED: '0' }], [{ ...env, MIRABASE_AGENT_AUTH: 'invalid\nvalue' }],
  ]) {
    const result = await run(cfg, [init], args)
    assert.equal(result.code, 1)
    assert.equal(result.messages.length, 0)
    assert.match(result.err, /Mirabase stdio:/)
  }
  assert.equal(seen.length, 0)
})
test('malformed stdio, uninitialized call, invalid ID and credential echoed from client stay local', async t => {
  const { env, seen } = await fixture(t, (_, res) => res.end())
  const { code, messages } = await run(env, ['{', '[]', listing, call(null, 'read'), call(5, credential)])
  assert.equal(code, 0)
  assert.deepEqual(messages.map(m => m.error.code), [-32700, -32600, -32002, -32600, -32600])
  assert.equal(seen.length, 0)
})
test('expired sessions have no automatic retry and require a new initialization', async t => {
  const { env, seen } = await fixture(t, (msg, res) => {
    if (msg.id === 9) return res.writeHead(404).end()
    return json(res, reply(msg.id, { tools: [] }))
  })
  const p = launch(env)
  t.after(() => p.child.kill())
  p.send(init, ready, call(9, 'fixture.write'))
  for (let i = 0; i < 200 && !p.text().includes('"id":9'); i++) await sleep(10)
  assert.ok(p.text().includes('"id":9'))
  p.send(listing, { ...init, id: 10 }, ready, { ...listing, id: 11 })
  p.child.stdin.end()
  const { code, messages, err } = await p.done
  assert.equal(code, 0)
  assert.equal(err, '')
  assert.deepEqual(messages.map(m => m.id), [0, 9, '列表', 10, 11])
  assert.match(messages[1].error.message, /Session expired/)
  assert.equal(messages[2].error.code, -32002)
  assert.equal(seen.filter(m => m.msg.method === 'tools/call').length, 1)
  assert.ok(seen.filter(m => m.msg.method === 'initialize').every(m => !m.session && m.version === undefined))
  assert.equal(seen.at(-1).version, version)
  assert.equal(seen.at(-1).session, true)
})
