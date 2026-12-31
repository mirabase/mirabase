// Keeps the examples that people copy to connect a client valid: docs/mcp.md, the short page of each client and the
// READMEs of integrations/mcp. They must parse, point at addresses the engine serves, send the header it reads, hold
// no key, and name tools, routes and installer flags that exist. Offline; the examples are run against an engine by
// scripts/quality/connection-guides.live.mjs.
//
//   node --test scripts/quality/connection-guides.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { codeBlocks } from '../docs/code-blocks.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const read = (path) => readFileSync(join(root, path), 'utf8')
const GUIDE = 'docs/mcp.md'
const HOSTS = 'integrations/mcp/hosts'
const pages = [
  GUIDE,
  ...readdirSync(join(root, 'docs/integrations')).filter((file) => file.endsWith('.md')).map((file) => `docs/integrations/${file}`),
  'integrations/mcp/README.md',
  ...readdirSync(join(root, HOSTS)).map((host) => `${HOSTS}/${host}/README.md`).filter((path) => existsSync(join(root, path))),
]
const blocks = pages.flatMap((page) => codeBlocks(read(page)).map((block) => ({ ...block, page, at: `${page}:${block.line}` })))
const inLanguage = (...languages) => blocks.filter((block) => languages.includes(block.language))
const shell = inLanguage('bash', 'sh')

/** Python's own TOML parser: Node has none, and this check should not need `pnpm install`. */
function parseToml(text, at) {
  const run = spawnSync('python3', ['-I', '-c', 'import json, sys, tomllib; print(json.dumps(tomllib.loads(sys.stdin.read())))'], { input: text, encoding: 'utf8' })
  assert.equal(run.status, 0, `${at} is not valid TOML (python3 3.11 or newer reads it): ${run.stderr ?? run.error}`)
  return JSON.parse(run.stdout)
}
const parseJson = (text, at) => {
  try { return JSON.parse(text) } catch (error) { throw new Error(`${at} is not valid JSON: ${error.message}`) }
}

/** The entries for one MCP server in a parsed example: objects with an address, or with a command to start. */
function serverEntries(value) {
  if (value === null || typeof value !== 'object') return []
  if (['url', 'httpUrl', 'serverUrl', 'command'].some((key) => typeof value[key] === 'string')) return [value]
  return Object.values(value).flatMap(serverEntries)
}
const addressOf = (entry) => entry.url ?? entry.httpUrl ?? entry.serverUrl ?? entry.args?.find((arg) => /^https?:/u.test(arg))

/** The paths and methods of the public API, from the specification: `/v2/spaces/{space_id}` → `get`, `put`, … */
const routes = new Map()
{
  let path
  for (const line of read('schema/tsp-output/developer/openapi.public.yaml').split('\n')) {
    if (/^\S/u.test(line)) path = undefined
    const name = /^ {2}(\/[^:]*):$/u.exec(line)?.[1]
    if (name) routes.set(path = name, new Set())
    const method = /^ {4}(get|put|post|patch|delete):$/u.exec(line)?.[1]
    if (path && method) routes.get(path).add(method.toUpperCase())
  }
}
const mcpPaths = [...routes.keys()].filter((path) => /^\/mcp(?:\/|$)/u.test(path))

test('the pages and the specification are read', () => {
  assert.ok(inLanguage('json').length >= 15, `${inLanguage('json').length} JSON examples found`)
  assert.ok(shell.length >= 30, `${shell.length} shell examples found`)
  assert.deepEqual(mcpPaths.sort(), ['/mcp', '/mcp/full', '/mcp/lean'])
})

test('every configuration example parses, and points a client at an address the engine serves with the header it reads', () => {
  const examples = [
    ...inLanguage('json', 'jsonc').map((block) => [block.at, parseJson(block.code, block.at)]),
    ...inLanguage('toml').map((block) => [block.at, parseToml(block.code, block.at)]),
  ]
  let withKey = 0
  for (const [at, example] of examples) {
    for (const entry of serverEntries(example)) {
      const address = new URL(addressOf(entry))
      assert.ok(['http://127.0.0.1:4010', 'https://api.mirabase.io'].includes(address.origin), `${at}: ${address.origin} is neither the starter nor Mirabase Cloud`)
      assert.ok(mcpPaths.includes(address.pathname), `${at}: the engine does not serve ${address.pathname}`)
      // mcp-remote takes the header as an argument and its value from `env`; Codex names the variable of the token.
      const viaCommand = entry.args?.[entry.args.indexOf('--header') + 1]
      const headers = entry.headers ?? (viaCommand ? { [viaCommand.split(':')[0]]: entry.env.AUTH_HEADER } : undefined)
      if (headers) {
        withKey += 1
        assert.deepEqual(Object.keys(headers), ['Authorization'], `${at}: the engine reads the key from Authorization`)
        assert.match(headers.Authorization, /^Bearer (?:\$\w+|\$\{(?:env:)?\w+\}|\{env:\w+\}|<the agent's key>)$/u, `${at}: the header is "Bearer " and a variable or a placeholder`)
      } else if (entry.bearer_token_env_var) withKey += 1
      else assert.equal(address.origin, 'https://api.mirabase.io', `${at}: a self-hosted engine has no sign-in, so its example needs the key`)
    }
  }
  assert.ok(withKey >= 10, `${withKey} examples with a key found`)
})

test('the examples of docs/mcp.md say the same as the configuration files integrations/mcp ships', () => {
  const guide = blocks.filter((block) => block.page === GUIDE)
  const one = (heading, language) => {
    const found = guide.filter((block) => block.heading === heading && block.language === language)
    assert.equal(found.length, 1, `${GUIDE}, "${heading}": one ${language} example`)
    return found[0]
  }
  // The shipped files name Mirabase Cloud; the guide's examples name the starter.
  const starter = (text) => text.replaceAll(/https:\/\/api\.mirabase\.io\/mcp(?:\/lean)?/gu, 'http://127.0.0.1:4010/mcp')
  const files = {
    Cursor: 'cursor/mcp.json',
    'Devin Desktop': 'windsurf/mcp_config.json',
    'Gemini CLI': 'gemini-cli/settings.json',
    Cline: 'cline/cline_mcp_settings.json',
  }
  for (const [heading, file] of Object.entries(files)) {
    const entry = JSON.parse(one(heading, 'json').code).mcpServers.mirabase
    const shipped = JSON.parse(starter(read(`${HOSTS}/${file}`))).mcpServers.mirabase
    for (const [key, value] of Object.entries(entry)) assert.deepEqual(value, shipped[key], `${heading}: "${key}" differs from ${HOSTS}/${file}`)
  }
  // Without `type`, Cline falls back to the SSE transport, which the engine does not serve.
  assert.equal(JSON.parse(one('Cline', 'json').code).mcpServers.mirabase.type, 'streamableHttp')
  assert.equal(one('goose', 'yaml').code.trim(), starter(read(`${HOSTS}/goose/config.yaml`)).trim())
})

test('the shell examples are valid bash and hold no key', () => {
  for (const block of shell) {
    // `<your project>` would be a redirection.
    const run = spawnSync('bash', ['-n'], { input: block.code.replaceAll(/<[\w][^<>\n]*>/gu, 'placeholder'), encoding: 'utf8' })
    assert.equal(run.status, 0, `${block.at}: ${run.stderr}`)
  }
  for (const block of blocks) assert.doesNotMatch(block.code, /\bmb_[A-Za-z0-9_]{6,}/u, `${block.at} holds what looks like a key`)
})

test('every address in a command is one the engine serves, and every API call is in the specification', () => {
  const matches = (path) => [...routes.keys()].find((route) => new RegExp(`^${route.replaceAll(/\{[^}]+\}/gu, '[^/]+')}$`, 'u').test(path))
  let calls = 0
  for (const block of shell) {
    for (const [, origin, path] of block.code.matchAll(/(https:\/\/api\.mirabase\.io|http:\/\/127\.0\.0\.1:4010|\$MIRABASE_API_URL)(\/mcp[\w/-]*)/gu)) {
      assert.ok(mcpPaths.includes(path), `${block.at}: ${origin}${path} is not served`)
    }
    for (const command of block.code.replaceAll('\\\n', ' ').split('\n')) {
      const url = /"\$MIRABASE_API_URL(\/v2\/[^"?]*)/u.exec(command)
      if (!url || !command.includes('curl ')) continue
      calls += 1
      const path = url[1].replaceAll(/<[^>]+>|\$\w+/gu, 'x')
      const method = /-X (\w+)/u.exec(command)?.[1] ?? 'GET'
      const route = matches(path)
      assert.ok(route && routes.get(route).has(method), `${block.at}: ${method} ${url[1]} is not in the specification`)
      assert.match(command, /-H "(?:\$AUTH|Authorization: Bearer \$\w+)"/u, `${block.at}: ${method} ${url[1]} sends no Authorization header`)
    }
  }
  assert.ok(calls >= 12, `${calls} API calls found`)
  // The calls a page names in running text, such as `GET /v2/spaces/{space_id}/activity`.
  let named = 0
  for (const page of pages) {
    for (const [call, method, path] of read(page).matchAll(/`(GET|PUT|POST|PATCH|DELETE) (\/v2\/[^`?\s]*)/gu)) {
      named += 1
      const route = matches(path.replaceAll(/<[^>]+>|\{[^}]+\}/gu, 'x'))
      assert.ok(route && routes.get(route).has(method), `${page}: ${call.slice(1)} is not in the specification`)
    }
  }
  assert.ok(named >= 10, `${named} API calls found in running text`)
})

test('every tool a page names exists, and docs/mcp.md lists every tool', () => {
  // The catalogue is generated from the engine's tool definitions and checked against them by the engine's tests.
  const names = [...read('schema/developer/mcp-tools.generated.tsp').matchAll(/^ {6}name: "(mira[._][\w.]+)",$/gmu)].map((match) => match[1])
  assert.ok(names.length >= 40, `${names.length} tools in the catalogue`)
  const tools = new Set(names)
  for (const page of pages) {
    const text = read(page)
    // Clients that allow no dots show `mira_files_read_<hash>` for `mira.files.read`; those are not tool names of ours.
    for (const [, name] of text.matchAll(/`(mira[._][a-z_.]*[a-z])`/gu)) assert.ok(tools.has(name), `${page} names the tool ${name}, which does not exist`)
  }
  const guide = read(GUIDE)
  const management = names.slice(names.lastIndexOf('mira_history') + 1)
  for (const name of names) {
    if (!management.includes(name)) assert.ok(guide.includes(`\`${name}\``), `${GUIDE} does not name the tool ${name}`)
  }
})

test('every flag and client in an installer command exists', () => {
  const source = read('integrations/mcp/src/cli.ts')
  const flags = new Set([...source.matchAll(/^const (?:VALUE_FLAGS|SWITCHES) = new Set\(\[(.+)\]\);$/gmu)].flatMap((match) => JSON.parse(`[${match[1]}]`)))
  assert.ok(flags.has('--hosts') && flags.has('--dry-run'), 'the flags are read from integrations/mcp/src/cli.ts')
  // Two names have no folder of host files: Antigravity is only written by the installer, and `generic` only prints.
  const extra = [
    ...(/^export const INSTALL_HOSTS = \[\.\.\.FILE_HOSTS, "antigravity"\]/mu.test(read('integrations/mcp/src/install.ts')) ? ['antigravity'] : []),
    ...(source.includes('names.includes("generic")') ? ['generic'] : []),
  ]
  let commands = 0
  for (const block of shell) {
    for (const command of block.code.replaceAll('\\\n', ' ').split('\n')) {
      if (!/npx @mirabase\/mcp |integrations\/mcp\/dist\/cli\.js /u.test(command)) continue
      commands += 1
      for (const [flag] of command.matchAll(/(?<=\s)--[\w-]+/gu)) assert.ok(flags.has(flag), `${block.at}: the installer has no ${flag}`)
      for (const [, hosts] of command.matchAll(/--hosts? ([\w,-]+)/gu)) {
        for (const host of hosts.split(',')) assert.ok(extra.includes(host) || existsSync(join(root, HOSTS, host)), `${block.at}: the installer does not know ${host}`)
      }
    }
  }
  assert.ok(commands >= 8, `${commands} installer commands found`)
})
