#!/usr/bin/env node
// Mirabase stdio → Streamable HTTP. Node.js 22+, no npm dependencies.
// Configure command "node" with this file's absolute path as its only argument.
// Inherit MIRABASE_AGENT_AUTH from a trusted launcher. Never put a key in argv.
// Set MIRABASE_MCP_URL to the full, trusted endpoint. No fallback to Cloud.
import { once } from 'node:events'
import { stdin, stdout, stderr } from 'node:process'

const endpoint = process.env.MIRABASE_MCP_URL
const token = process.env.MIRABASE_AGENT_AUTH
const limit = 32 * 1024 * 1024
const timeout = 120_000
const active = new Map()
const pending = new Set()
let session, protocol

function stop(message) {
  stderr.write('Mirabase stdio: ' + message + '\n')
  process.exit(1)
}
if (Number(process.versions.node.split('.')[0]) < 22) stop('Node.js 22 or newer is required.')
if (process.argv.length !== 2) stop('No arguments accepted. Use the launcher environment.')
if (!token || !/^[a-zA-Z0-9._~+/-]+=*$/.test(token)) stop('Provide MIRABASE_AGENT_AUTH in the launcher environment.')
if (!endpoint) stop('Provide MIRABASE_MCP_URL in the launcher environment.')
let url
try { url = new URL(endpoint) } catch { stop('Invalid MIRABASE_MCP_URL.') }
if (url.username || url.password || url.hash || [...url.searchParams.keys()].some(k => k !== 'toolsets')) {
  stop('No credentials, fragments or query parameters other than toolsets are allowed in MIRABASE_MCP_URL.')
}
if (url.protocol === 'http:' && url.hostname === 'localhost') url.hostname = '127.0.0.1'
if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (/^127\.\d+\.\d+\.\d+$/.test(url.hostname) || url.hostname === '[::1]'))) {
  stop('Use HTTPS, or HTTP on loopback only.')
}
if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') stop('TLS certificate checks must be enabled.')
if (process.env.NODE_USE_ENV_PROXY === '1' && url.protocol === 'http:') stop('Disable environment proxying for loopback HTTP.')
stdout.on('error', () => process.exit(1))

// Only our own fixed messages are safe to log. Never expose HTTP bodies, URLs,
// headers, tool arguments or native exceptions in a transport diagnostic.
class TransportError extends Error {}
function failure(message) { throw new TransportError(message) }
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const validId = id => typeof id === 'string' || Number.isSafeInteger(id)
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } })
async function emit(value) {
  const line = JSON.stringify(value)
  if (line.includes(token)) failure('Refused a message containing the credential.')
  if (!stdout.write(line + '\n')) await once(stdout, 'drain')
}

// UTF-8 can split across network chunks. Handle CR, LF and CRLF, including
// boundaries between chunks. Every stdio message and every SSE line is bounded.
async function* lines(stream) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let rest = '', afterCR = false
  for await (const bytes of stream) {
    let part = decoder.decode(bytes, { stream: true })
    if (!part) continue
    if (afterCR && part[0] === '\n') part = part.slice(1)
    afterCR = part.endsWith('\r')
    const chunks = part.split(/\r\n|\r|\n/)
    chunks[0] = rest + chunks[0]
    rest = chunks.pop()
    for (const chunk of chunks) {
      if (chunk.length > limit) failure('Message too large.')
      yield chunk
    }
    if (rest.length > limit) failure('Message too large.')
  }
  rest += decoder.decode()
  if (rest) yield rest
}

async function* events(stream) {
  let data = [], size = 0
  for await (const line of lines(stream)) {
    if (line === '') {
      const text = data.join('\n')
      data = []
      size = 0
      if (text.trim()) yield JSON.parse(text)
    } else if (line === 'data' || line.startsWith('data:')) {
      const field = line.slice(line.startsWith('data: ') ? 6 : 5)
      size += field.length + 1
      if (size > limit) failure('Event too large.')
      data.push(field)
    }
    // Ignore SSE comments, retry and event IDs. Never replay a tool call.
  }
}
async function* messages(response) {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (!response.body) failure('Missing response body.')
  if (type === 'text/event-stream') {
    yield* events(response.body)
  } else if (type === 'application/json') {
    const chunks = []
    let size = 0
    for await (const bytes of response.body) {
      size += bytes.length
      if (size > limit) failure('Response too large.')
      chunks.push(bytes)
    }
    yield JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } else failure('Expected a JSON or SSE response.')
}
function httpError(status) {
  if (status === 401) return 'HTTP 401. Check the API key in the launcher environment.'
  if (status === 403) return 'HTTP 403. Check the key permissions and Space.'
  if (status === 404 && session) return 'HTTP 404. Reconnect the client to start a new session.'
  if (status >= 300 && status < 400) return 'Redirect refused. Set the final trusted MCP URL.'
  return 'HTTP ' + status + '. Check the MCP endpoint and permissions.'
}
function isReply(value) {
  return Object.hasOwn(value, 'result') !== Object.hasOwn(value, 'error') &&
    (!('error' in value) || (object(value.error) && Number.isInteger(value.error.code) && typeof value.error.message === 'string'))
}

async function post(msg, task) {
  const init = msg.method === 'initialize'
  const headers = {
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    authorization: 'Bearer ' + token,
  }
  if (!init && protocol) headers['MCP-Protocol-Version'] = protocol
  if (!init && session) headers['Mcp-Session-Id'] = session
  const response = await fetch(url, {
    method: 'POST', redirect: 'manual', headers,
    body: JSON.stringify(msg), signal: task.abort.signal,
  })
  const status = response.status
  if (!task.request) {
    await response.body?.cancel()
    if (!response.ok) failure(httpError(status))
    return // Accepted notifications and client responses produce no stdout.
  }
  if (status >= 300 && status < 400 || status === 404 && session) {
    await response.body?.cancel()
    if (status === 404 && session) {
      session = protocol = undefined
      failure('Session expired. Reconnect before retrying any operation.')
    }
    failure(httpError(status))
  }
  try {
    for await (const value of messages(response)) {
      if (!object(value) || value.jsonrpc !== '2.0') failure('Invalid MCP response.')
      if (typeof value.method === 'string' && response.ok) {
        if ('id' in value && !validId(value.id)) failure('Invalid server request ID.')
        await emit(value) // e.g. notifications/progress or a server ping
        continue
      }
      if (value.id !== msg.id || !isReply(value)) failure('Invalid or mismatched JSON-RPC response.')
      // Mirabase can return a valid insufficient_scope tool result with HTTP 403.
      if (!response.ok && !('error' in value) && !(status === 403 && value.result?.isError === true)) failure(httpError(status))
      if (init && 'result' in value) {
        const version = value.result?.protocolVersion
        const id = response.headers.get('mcp-session-id')
        if (typeof version !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(version) ||
            (id !== null && !/^[\x21-\x7e]{1,4096}$/.test(id))) failure('Invalid MCP handshake.')
        protocol = version
        session = id
      }
      await emit(value)
      return // A streaming server need not close immediately after its answer.
    }
  } catch (error) {
    if (!response.ok) failure(httpError(status))
    throw error
  } finally {
    await response.body?.cancel().catch(() => {})
  }
  failure('Stream ended before its reply. No request was replayed.')
}

async function handle(msg) {
  const method = typeof msg.method === 'string'
  const hasId = Object.hasOwn(msg, 'id')
  const request = method && hasId
  if (msg.jsonrpc !== '2.0' || hasId && !validId(msg.id) || !method && (!hasId || !isReply(msg))) {
    return emit(rpcError(null, -32600, 'Invalid Request'))
  }
  if (request && active.has(msg.id)) return emit(rpcError(null, -32600, 'Duplicate in-flight ID.'))
  if (msg.method === 'notifications/cancelled') {
    const prior = active.get(msg.params?.requestId)
    if (prior && prior.method !== 'initialize') {
      prior.cancelled = true
      prior.abort.abort()
    }
  }
  if (!protocol && method && msg.method !== 'initialize' && msg.method !== 'ping') {
    if (request) await emit(rpcError(msg.id, -32002, 'Initialize the connection first.'))
    return
  }
  if (msg.method === 'initialize') {
    if (!request) return
    session = protocol = undefined
  }
  const task = { request, method: msg.method, abort: new AbortController(), cancelled: false }
  if (request) active.set(msg.id, task)
  const timer = setTimeout(() => task.abort.abort(), timeout)
  try {
    await post(msg, task)
  } catch (error) {
    const text = error instanceof TransportError ? error.message : task.abort.signal.aborted
      ? 'MCP request timed out. Check the result before retrying.'
      : 'MCP transport failed. Check the endpoint and connection before retrying.'
    if (!task.cancelled) {
      if (request) await emit(rpcError(msg.id, -32000, text))
      else stderr.write('Mirabase stdio: ' + text + '\n')
    }
  } finally {
    clearTimeout(timer)
    if (request) active.delete(msg.id)
  }
}

async function run() {
  let ready = Promise.resolve()
  for await (const line of lines(stdin)) {
    if (!line.trim()) continue
    let msg
    try { msg = JSON.parse(line) } catch {
      await emit(rpcError(null, -32700, 'Parse error'))
      continue
    }
    if (!object(msg) || JSON.stringify(msg).includes(token)) {
      await emit(rpcError(null, -32600, 'Invalid Request'))
      continue
    }
    if (pending.size >= 64) await Promise.race(pending)
    // Serialize handshake messages only. Calls can overlap, client responses to
    // server requests pass through immediately, and cancellation can overtake calls.
    const work = (typeof msg.method === 'string' ? ready : Promise.resolve()).then(() => handle(msg))
    if (msg.method === 'initialize' || msg.method === 'notifications/initialized') ready = work
    pending.add(work)
    work.then(() => pending.delete(work), () => stop('Cannot deliver JSON-RPC message.'))
  }
  // A pipe may close right after the last command. Drain replies without
  // keeping a terminated client alive indefinitely. Mirabase has no DELETE session.
  const deadline = setTimeout(() => process.exit(0), 5000)
  await Promise.all(pending)
  clearTimeout(deadline)
}
run().catch(() => stop('Invalid input stream or transport shutdown.'))
