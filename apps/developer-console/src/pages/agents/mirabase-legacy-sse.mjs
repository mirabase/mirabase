#!/usr/bin/env node
// Mirabase legacy MCP HTTP+SSE → Streamable HTTP. Node.js 22+, no dependencies.
// Explicit start only: set MIRABASE_MCP_URL and run node this-file.mjs --start.
// Local clients must supply their own Bearer header on BOTH GET and POST.
import { realpathSync } from 'node:fs'
import { createServer } from 'node:http'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const CAP = 16 * 1024 * 1024
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const validID = x => typeof x === 'string' || Number.isSafeInteger(x)
const reply = x => Object.hasOwn(x, 'result') !== Object.hasOwn(x, 'error') &&
  (!('error' in x) || (record(x.error) && Number.isInteger(x.error.code) && typeof x.error.message === 'string'))
const digest = bearer => createHash('sha256').update(bearer).digest()

function destination() {
  const url = new URL(process.env.MIRABASE_MCP_URL)
  // Keep the wire spelling of Console's two scopes, including percent-encoded commas.
  const scope = /^\?toolsets=core(?:,|%2[Cc])memory(?:(?:,|%2[Cc])knowledge)?$/
  if (url.username || url.password || url.hash || (url.search && !scope.test(url.search)) ||
      !/^\/(?:[a-zA-Z0-9_-]+\/)*mcp(?:\/lean|\/full)?$/.test(url.pathname)) throw Error()
  if (url.protocol === 'http:' && url.hostname === 'localhost') url.hostname = '127.0.0.1'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' &&
      (url.hostname === '127.0.0.1' || url.hostname === '[::1]'))) throw Error()
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || process.env.NODE_USE_ENV_PROXY === '1' ||
      process.execArgv.includes('--use-env-proxy') || process.env.NODE_DEBUG) throw Error()
  return url
}

// Only a session fingerprint survives the initial GET. Remove the header from
// the incoming request object held by the long-lived SSE response as well.
function extractBearer(req) {
  const value = req.headers.authorization
  delete req.headers.authorization
  const seen = new Set()
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const k = req.rawHeaders[i].toLowerCase()
    if (k === 'authorization') req.rawHeaders[i + 1] = ''
    if (['authorization', 'origin', 'host', 'content-type'].includes(k) && seen.has(k)) return
    seen.add(k)
  }
  return /^Bearer ([a-zA-Z0-9._~+/-]+=*)$/i.exec(value ?? '')?.[1]
}

async function readJSON(body) {
  let size = 0
  const parts = []
  for await (const chunk of body) {
    size += chunk.length
    if (size > CAP) throw Error()
    parts.push(chunk)
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)))
}

// A remote POST may return JSON, or one or more events before the final reply.
// Bound total bytes, recognise CR/LF/CRLF and join multiple data fields.
async function* remoteMessages(res) {
  const type = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (!res.body) throw Error()
  if (type === 'application/json') {
    yield await readJSON(res.body)
    return
  }
  if (type !== 'text/event-stream') throw Error()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let text = '', size = 0, fields = [], afterCR = false
  for await (const chunk of res.body) {
    size += chunk.length
    if (size > CAP) throw Error()
    let next = decoder.decode(chunk, { stream: true })
    if (!next) continue
    if (afterCR && next.startsWith('\n')) next = next.slice(1)
    afterCR = next.endsWith('\r')
    const lines = next.split(/\r\n|\r|\n/)
    lines[0] = text + lines[0]
    text = lines.pop()
    for (const line of lines) {
      if (!line) {
        const data = fields.join('\n')
        fields = []
        if (data.trim()) yield JSON.parse(data)
      } else if (line === 'data' || line.startsWith('data:')) {
        fields.push(line.slice(line.startsWith('data: ') ? 6 : 5))
      }
    }
  }
}

function validFrame(msg) {
  if (!record(msg) || msg.jsonrpc !== '2.0' || ('id' in msg && !validID(msg.id))) return false
  if (!('method' in msg)) return 'id' in msg && reply(msg)
  if (typeof msg.method !== 'string' || 'error' in msg || 'result' in msg ||
      ('params' in msg && !record(msg.params))) return false
  return 'id' in msg
    ? /^(?:initialize|ping|tools\/(?:list|call)|prompts\/(?:list|get)|resources\/(?:list|read|templates\/list|subscribe|unsubscribe)|logging\/setLevel|completion\/complete|tasks\/(?:list|get|result|cancel))$/.test(msg.method)
    : /^notifications\/[a-zA-Z0-9_/-]+$/.test(msg.method)
}

function deliver(state, frame) {
  if (state.closed) return
  if (state.stream.writableLength > CAP) return state.stream.destroy()
  state.stream.write('event: message\ndata: ' + JSON.stringify(frame) + '\n\n')
}

async function relay(url, state, msg, bearer, task) {
  const init = msg.method === 'initialize'
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + bearer }
  if (!init && state.version) headers['MCP-Protocol-Version'] = state.version
  if (!init && state.session) headers['Mcp-Session-Id'] = state.session
  const res = await fetch(url, { method: 'POST', redirect: 'manual', headers,
    body: JSON.stringify(msg), signal: task.controller.signal })
  try {
    if (!task.request) return
    if (res.status >= 300 && res.status < 400) throw Error()
    if (res.status === 404 && state.session) {
      state.version = state.session = null
      throw Error()
    }
    for await (const frame of remoteMessages(res)) {
      if (!record(frame) || frame.jsonrpc !== '2.0' || JSON.stringify(frame).includes(bearer)) throw Error()
      if (typeof frame.method === 'string' && res.ok) {
        if ('id' in frame && !validID(frame.id)) throw Error()
        deliver(state, frame)
        continue
      }
      if (frame.id !== msg.id || !reply(frame)) throw Error()
      if (!res.ok && !('error' in frame) && !(res.status === 403 && frame.result?.isError === true)) throw Error()
      if (init && 'result' in frame) {
        const version = frame.result?.protocolVersion
        const id = res.headers.get('mcp-session-id')
        if (typeof version !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(version) ||
            (id !== null && !/^[\x21-\x7e]{1,4096}$/.test(id))) throw Error()
        state.version = version
        state.session = id
      }
      if (!task.cancelled) deliver(state, frame)
      return
    }
    throw Error()
  } catch {
    task.status = res.status
    throw Error()
  } finally {
    await res.body?.cancel().catch(() => {})
  }
}

async function forward(url, state, msg, bearer) {
  const request = typeof msg.method === 'string' && 'id' in msg
  const task = { request, controller: new AbortController(), cancelled: false }
  if (msg.method === 'notifications/cancelled') {
    const prior = state.calls.get(msg.params?.requestId)
    if (prior && !prior.initializing) {
      prior.cancelled = true
      prior.controller.abort()
    }
  }
  if (msg.method === 'initialize') task.initializing = state.initializing = true
  if (request) state.calls.set(msg.id, task)
  state.jobs.add(task)
  const deadline = setTimeout(() => task.controller.abort(), 120_000)
  try {
    await relay(url, state, msg, bearer, task)
  } catch {
    if (request && !task.cancelled) {
      const description = task.status >= 400 ? 'HTTP ' + task.status : 'Transport error'
      deliver(state, { jsonrpc: '2.0', id: msg.id,
        error: { code: -32000, message: description + '. Check the server and access before retrying.' } })
    }
  } finally {
    clearTimeout(deadline)
    if (request) state.calls.delete(msg.id)
    if (task.initializing) state.initializing = false
    state.jobs.delete(task)
  }
}

function listen(url) {
  let authority, origin, owner, active
  function open(res, fingerprint) {
    owner = fingerprint
    const path = '/messages?sessionId=' + randomUUID()
    const state = { stream: res, path, closed: false, calls: new Map(), jobs: new Set(), reading: 0 }
    active = state
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform',
      'Connection': 'keep-alive', 'X-Content-Type-Options': 'nosniff' })
    res.write('event: endpoint\ndata: ' + origin + path + '\n\n')
    const beat = setInterval(() => { if (!res.writableNeedDrain) res.write(': keep-alive\n\n') }, 15_000)
    res.on('close', () => {
      clearInterval(beat)
      state.closed = true
      if (active === state) active = undefined
      for (const job of state.jobs) job.controller.abort()
    })
  }
  async function route(req, res) {
    const reject = code => res.writeHead(code, { 'Cache-Control': 'no-store', Connection: 'close' }).end()
    const bearer = extractBearer(req)
    const h = req.headers
    if (req.socket.remoteAddress !== '127.0.0.1' || h.host !== authority ||
        (h.origin !== undefined && h.origin !== origin) || h['sec-fetch-site'] === 'cross-site' ||
        Object.keys(h).some(k => k === 'forwarded' || k.startsWith('x-forwarded-'))) return reject(403)
    if (!bearer) return reject(401)
    const fingerprint = digest(bearer)
    if (owner && !timingSafeEqual(owner, fingerprint)) return reject(403)
    if (req.method === 'GET' && req.url === '/sse') {
      if (h['transfer-encoding'] || Number(h['content-length'] ?? 0) !== 0) return reject(400)
      if (active) return reject(409)
      return open(res, fingerprint)
    }
    const state = active
    if (!state || req.method !== 'POST' || req.url !== state.path) return reject(404)
    if (!/^application\/json(?:\s*;\s*charset\s*=\s*"?utf-8"?)?$/i.test(h['content-type'] ?? '') || h['content-encoding']) return reject(415)
    if (Number(h['content-length']) > CAP) return reject(413)
    if (state.reading + state.jobs.size >= 16) return reject(429)
    let msg
    state.reading++
    try { msg = await readJSON(req) } catch { return reject(400) } finally { state.reading-- }
    if (state.closed) return reject(410)
    if (!validFrame(msg) || JSON.stringify(msg).includes(bearer)) return reject(400)
    if (msg.method === 'initialize' && (state.version || state.initializing) ||
        (msg.method && msg.method !== 'initialize' && msg.method !== 'ping' && !state.version) ||
        (msg.method && 'id' in msg && state.calls.has(msg.id))) return reject(409)
    res.writeHead(202, { 'Cache-Control': 'no-store' }).end()
    await forward(url, state, msg, bearer)
  }
  const server = createServer({ maxHeaderSize: 16384, headersTimeout: 10_000, requestTimeout: 30_000 }, (req, res) => {
    route(req, res).catch(() => res.destroy())
  })
  server.maxConnections = 32
  server.on('clientError', (_, socket) => socket.destroy())
  server.on('error', () => { process.stderr.write('Loopback listener unavailable.\n'); process.exitCode = 1 })
  server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
    authority = '127.0.0.1:' + server.address().port
    origin = 'http://' + authority
    process.stdout.write(origin + '/sse\n')
  })
}

// Compare real paths: Node resolves links (such as /tmp on macOS) for the module, not for argv.
function launched() {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
}

if (launched()) {
  if (Number(process.versions.node.split('.')[0]) < 22 || process.argv.length !== 3 || process.argv[2] !== '--start') {
    process.stderr.write('Use Node.js 22+ and launch explicitly with --start.\n')
    process.exitCode = 1
  } else {
    try { listen(destination()) } catch {
      process.stderr.write('Set a trusted MIRABASE_MCP_URL ending in /mcp, /mcp/full or /mcp/lean. Use HTTPS or loopback. Disable debug logging and environment proxies.\n')
      process.exitCode = 1
    }
  }
}
