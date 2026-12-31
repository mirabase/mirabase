// node --test scripts/quality/*.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { breakingChanges, listsBreakingChanges, main } from './api-breaking-changes.mjs'

const json = (schema) => ({ content: { 'application/json': { schema } } })
const object = (properties, required = []) => ({ type: 'object', properties, required })
const text = { type: 'string' }
const oneOfTexts = (...values) => ({ type: 'string', enum: values })
const ref = (name) => ({ $ref: `#/components/schemas/${name}` })

/** A document with one operation, `write` (PUT /notes/{id}), unless `paths` says otherwise. */
function api({ parameters = [], request, requestBody, response = object({ id: text }), responses, schemas = {}, paths }) {
  const body = requestBody ?? (request && { required: true, ...json(request) })
  const write = { operationId: 'write', parameters, responses: responses ?? { 200: json(response) } }
  if (body) write.requestBody = body
  return { openapi: '3.1.0', paths: paths ?? { '/notes/{id}': { put: write } }, components: { schemas } }
}

const found = (before, after) => breakingChanges(api(before), api(after)).map(({ message }) => message)
const WRITE = 'write (PUT /notes/{id})'
const query = (name, schema = text, required = false) => ({ in: 'query', name, required, schema })

/** `[what, before, after, expected messages]`; the same change the other way round is checked where it says so. */
const breaking = [
  ['an operation is removed',
    { paths: { '/a': { get: { operationId: 'a', responses: {} }, post: { responses: {} } }, '/b': { get: { responses: {} } } } },
    { paths: { '/a': {} } },
    ['a (GET /a): operation removed', 'POST /a: operation removed', 'GET /b: operation removed']],
  ['a request parameter is removed', { parameters: [query('q')] }, {}, [`${WRITE}: query parameter \`q\` removed`]],
  ['a request field is removed', { request: object({ title: text, tag: text }) }, { request: object({ title: text }) },
    [`${WRITE}: request body.tag: request field removed`]],
  ['the request body is removed', { request: object({ title: text }) }, {}, [`${WRITE}: request body removed`]],
  ['a parameter becomes required', { parameters: [query('q')] }, { parameters: [query('q', text, true)] },
    [`${WRITE}: query parameter \`q\` became required`]],
  ['a request field becomes required', { request: object({ title: text }) }, { request: object({ title: text }, ['title']) },
    [`${WRITE}: request body.title: request field became required`]],
  ['the request body becomes required', { requestBody: json(object({})) }, { requestBody: { required: true, ...json(object({})) } },
    [`${WRITE}: request body became required`]],
  ['a new parameter is required', {}, { parameters: [query('q', text, true)] }, [`${WRITE}: new required query parameter \`q\``]],
  ['a new request field is required', { request: object({}) }, { request: object({ title: text }, ['title']) },
    [`${WRITE}: request body.title: new required request field`]],
  ['a new request body is required', {}, { request: object({}) }, [`${WRITE}: new required request body`]],
  ['a response field is removed', { response: object({ id: text, size: text }) }, { response: object({ id: text }) },
    [`${WRITE}: response 200.size: response field removed`]],
  ['the type of a request field changes', { request: object({ size: { type: 'integer' } }) }, { request: object({ size: text }) },
    [`${WRITE}: request body.size: request type changed from integer to string`]],
  ['the type of a response field changes', { response: object({ size: { type: 'integer' } }) }, { response: object({ size: text }) },
    [`${WRITE}: response 200.size: response type changed from integer to string`]],
  ['the type of a parameter changes', { parameters: [query('n', { type: 'number' })] }, { parameters: [query('n', { type: 'integer' })] },
    [`${WRITE}: query parameter \`n\`: request type changed from number to integer`]],
  ['a response field can be null now', { response: object({ size: text }) }, { response: object({ size: { anyOf: [text, { type: 'null' }] } }) },
    [`${WRITE}: response 200.size: response type changed from string to null or string`]],
  ['a request field no longer takes null', { request: object({ size: { type: ['string', 'null'] } }) }, { request: object({ size: text }) },
    [`${WRITE}: request body.size: request type changed from null or string to string`]],
  ['the items of a list change', { response: { type: 'array', items: text } }, { response: { type: 'array', items: { type: 'integer' } } },
    [`${WRITE}: response 200[]: response type changed from string to integer`]],
  ['free text of a request becomes a list of values', { request: object({ kind: text }) }, { request: object({ kind: oneOfTexts('a') }) },
    [`${WRITE}: request body.kind: request type changed from any string to one of "a"`]],
  ['an enum value is removed from a response field', { response: object({ kind: oneOfTexts('a', 'b') }) }, { response: object({ kind: oneOfTexts('a') }) },
    [`${WRITE}: response 200.kind: response enum value "b" removed`]],
  ['an enum value is removed from a request field', { request: object({ kind: oneOfTexts('a', 'b') }) }, { request: object({ kind: oneOfTexts('a') }) },
    [`${WRITE}: request body.kind: request enum value "b" removed`]],
  ['an enum value is removed from an open response enum', { response: { anyOf: [oneOfTexts('a', 'b'), text] } }, { response: { anyOf: [oneOfTexts('a'), text] } },
    [`${WRITE}: response 200: response enum value "b" removed`]],
  ['a success status is removed', { responses: { 200: {}, 201: {} } }, { responses: { 201: {} } }, [`${WRITE}: success status 200 removed`]],
  ['a media type is removed', { responses: { 200: { content: { 'text/csv; charset=utf-8': {}, 'text/plain': {} } } } },
    { responses: { 200: { content: { 'text/csv': {} } } } }, [`${WRITE}: response 200: media type text/plain removed`]],
  ['a default changes', { parameters: [query('n', { type: 'integer', default: 20 })] }, { parameters: [query('n', { type: 'integer', default: 50 })] },
    [`${WRITE}: query parameter \`n\`: default changed from 20 to 50`]],
  ['the values of a map change', { response: { type: 'object', additionalProperties: text } }, { response: { type: 'object', additionalProperties: { type: 'boolean' } } },
    [`${WRITE}: response 200.*: response type changed from string to boolean`]],
]
for (const [what, before, after, expected] of breaking) {
  test(`breaking: ${what}`, () => assert.deepEqual(found(before, after), expected))
}

const compatible = [
  ['a new operation', { paths: { '/a': { get: { responses: {} } } } },
    { paths: { '/a': { get: { responses: {} }, post: { responses: {} } }, '/b': { get: { responses: {} } } } }],
  ['a new optional request field', { request: object({}) }, { request: object({ title: text }) }],
  ['a new optional parameter', {}, { parameters: [query('q')] }],
  ['a new optional request body', {}, { requestBody: json(object({})) }],
  ['a new response field, required or not', { response: object({ id: text }) }, { response: object({ id: text, size: text, at: text }, ['size']) }],
  ['a new enum value', { request: object({ kind: oneOfTexts('a') }), response: object({ kind: oneOfTexts('a') }) },
    { request: object({ kind: oneOfTexts('a', 'b') }), response: object({ kind: oneOfTexts('a', 'b') }) }],
  ['new error and success statuses, and an error status that is gone', { responses: { 200: {}, 402: {} } }, { responses: { 200: {}, 202: {}, 409: {} } }],
  ['a request that takes more types and a response that sends fewer',
    { request: object({ n: { type: 'integer' } }), response: object({ n: { type: ['string', 'null'] } }) },
    { request: object({ n: { type: ['number', 'null'] } }), response: object({ n: text }) }],
  ['a request list of values that becomes free text', { request: object({ kind: oneOfTexts('a') }) }, { request: object({ kind: text }) }],
  ['a required field that becomes optional in a request', { request: object({ a: text }, ['a']) }, { request: object({ a: text }) }],
  ['another name for a path parameter', { paths: { '/a/{id}': { get: { parameters: [{ in: 'path', name: 'id', required: true, schema: text }], responses: {} } } } },
    { paths: { '/a/{note_id}': { get: { parameters: [{ in: 'path', name: 'note_id', required: true, schema: text }], responses: {} } } } }],
  ['another name for a schema, and the two ways to write a described reference',
    { response: object({ a: { allOf: [ref('Old')], description: 'x' } }), schemas: { Old: object({ b: text }) } },
    { response: object({ a: { ...ref('New'), description: 'y' } }), schemas: { New: object({ b: text, c: text }) } }],
  ['a header in another case', { parameters: [{ in: 'header', name: 'If-Match', schema: text }] }, { parameters: [{ in: 'header', name: 'if-match', schema: text }] }],
]
for (const [what, before, after] of compatible) {
  test(`not breaking: ${what}`, () => assert.deepEqual(found(before, after), []))
}

test('a change in a shared schema is one finding with every operation, in the direction it is used', () => {
  const paths = Object.fromEntries(['a', 'b', 'c'].map((id) => [`/${id}`, { get: { operationId: id, responses: { 200: json(ref('Note')) } } }]))
  const before = api({ paths, schemas: { Note: object({ id: text, parent: ref('Note'), children: { type: 'array', items: ref('Note') }, size: text }) } })
  const after = structuredClone(before)
  delete after.components.schemas.Note.properties.size
  after.components.schemas.Note.required = ['id']
  assert.deepEqual(breakingChanges(before, after), [
    { message: 'Note.size: response field removed', operations: ['a (GET /a)', 'b (GET /b)', 'c (GET /c)'] },
  ])
})

test('schemas that contain each other under different names end', () => {
  const one = (name, inner) => ({ response: ref(name), schemas: { [name]: object({ next: inner }) } })
  assert.deepEqual(found(one('A', object({ next: ref('A') })), one('B', ref('B'))), [])
})

test('each shape of a union is compared with its own successor', () => {
  const shape = (kind, extra = {}) => object({ kind: oneOfTexts(kind), ...extra }, ['kind'])
  const union = (...shapes) => ({ request: { oneOf: shapes } })
  const before = union(shape('url', { url: text }), shape('text', { text }))
  assert.deepEqual(found(before, union(shape('chat'), shape('text', { text }), shape('url', { url: text, title: text }))), [])
  assert.deepEqual(found(before, union(shape('text', { text }), shape('url'))),
    [`${WRITE}: request body(kind: "url").url: request field removed`])
  assert.deepEqual(found(before, union(shape('text', { text }))),
    [`${WRITE}: request body: request type changed, kind: "url" is no longer one of its shapes`])
})

test('allOf is one object', () => {
  const both = (...fields) => ({ response: { allOf: [ref('Base'), object(Object.fromEntries(fields.map((field) => [field, text])))] }, schemas: { Base: object({ id: text }) } })
  assert.deepEqual(found(both('a', 'b'), both('a')), [`${WRITE}: response 200.b: response field removed`])
  assert.deepEqual(found(both('a'), { response: object({ id: text, a: text }) }), [])
})

test('the changelog lists breaking changes only with text under Unreleased', () => {
  const template = '<!--\n## [Unreleased]\n### Breaking changes\nText\n-->\n'
  const unreleased = (body) => `# Changelog\n\n${template}## [Unreleased]\n\n${body}\n\n## [0.2.0] - 2026-01-01\n\n### Breaking changes\n\n- Old.\n`
  assert.equal(listsBreakingChanges(unreleased('### Breaking changes\n\n- `size` is gone.\n\n### Added')), true)
  for (const body of ['', '### Added\n\n- New.', '### Breaking changes\n\nNone', '### Breaking changes\n\n- None.', '### Breaking changes\n\n### Added\n\n- New.']) {
    assert.equal(listsBreakingChanges(unreleased(body)), false, body)
  }
  assert.equal(listsBreakingChanges('# Changelog\n'), false)
  // Comments do not count, closed or not.
  assert.equal(listsBreakingChanges(unreleased('### Breaking changes\n\n<!-- `size` is gone. -->\n\n### Added')), false)
  assert.equal(listsBreakingChanges(unreleased('### Breaking changes\n\n<!-- for example: -->\n- `size` is gone.')), true)
  assert.equal(listsBreakingChanges(unreleased('### Breaking changes\n\n<!-- `size` is gone.')), false)
})

/** Runs the command on files with these contents; `args` maps file names to paths. */
function command(t, files, args, parse = JSON.parse) {
  const folder = mkdtempSync(join(tmpdir(), 'api-breaking-'))
  t.after(() => rmSync(folder, { recursive: true }))
  for (const [name, content] of Object.entries(files)) writeFileSync(join(folder, name), content)
  const out = []
  const code = main(args.map((arg) => arg.startsWith('--') ? arg : join(folder, arg)), { parse, log: (line) => out.push(line), error: (line) => out.push(String(line)) })
  return { code, out: out.join('\n') }
}
const files = {
  base: JSON.stringify(api({ response: object({ id: text, size: text }) })),
  head: JSON.stringify(api({})),
  'listed.md': '## [Unreleased]\n\n### Breaking changes\n\n- `size` is gone.\n',
  'none.md': '## [Unreleased]\n\n### Breaking changes\n\nNone\n',
  broken: '{',
  other: '{"swagger":"2.0"}',
  dangling: JSON.stringify(api({ response: ref('Missing') })),
}

test('exit 0 without findings, 1 with findings, 0 when the changelog lists them', (t) => {
  assert.deepEqual(command(t, files, ['head', 'base']), { code: 0, out: 'No breaking change found in the public API.' })
  const line = `- ${WRITE}: response 200.size: response field removed`
  for (const args of [['base', 'head'], ['base', 'head', '--changelog', 'none.md']]) {
    const { code, out } = command(t, files, args)
    assert.equal(code, 1)
    assert.ok(out.includes(line) && out.includes('### Breaking changes'), out)
  }
  const { code, out } = command(t, files, ['base', 'head', '--changelog', 'listed.md'])
  assert.equal(code, 0)
  assert.ok(out.includes(line) && out.includes('acknowledged'), out)
})

test('exit 2 with a message when the input cannot be judged', (t) => {
  for (const [args, message] of [
    [['base'], /^usage: /u],
    [['base', 'head', '--other'], /^usage: /u],
    [['base', 'head', '--changelog'], /^usage: /u],
    [['base', 'missing'], /cannot read .*missing/u],
    [['base', 'head', '--changelog', 'missing.md'], /cannot read .*missing\.md/u],
    [['base', 'broken'], /cannot parse .*broken/u],
    [['other', 'head'], /the base document is not an OpenAPI 3 document/u],
    [['base', 'dangling'], /the new document: cannot resolve \$ref ".*Missing"/u],
  ]) {
    const { code, out } = command(t, files, args)
    assert.equal(code, 2, args.join(' '))
    assert.match(out, message)
  }
  assert.equal(command(t, files, ['base', 'head'], () => ({ openapi: '3.1.0', paths: { '/a': { get: { parameters: 1 } } } })).code, 2)
})

// `yaml` belongs to schema/ and is installed by the workflow of this check (api-compat.yml), not by the lint job.
let yaml = true
try {
  createRequire(new URL('../../schema/package.json', import.meta.url)).resolve('yaml')
} catch {
  yaml = false
}
test('the command reads the API document of this repository', { skip: !yaml && 'schema/node_modules is not installed' }, () => {
  const script = fileURLToPath(new URL('api-breaking-changes.mjs', import.meta.url))
  const document = fileURLToPath(new URL('../../schema/tsp-output/developer/openapi.public.yaml', import.meta.url))
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, document, document], { encoding: 'utf8' })
  assert.deepEqual({ status, stdout, stderr }, { status: 0, stdout: 'No breaking change found in the public API.\n', stderr: '' })
})
