#!/usr/bin/env node
// Compares two copies of the public API document and reports the changes that break an existing client, by the rules of
// docs/versioning.md ("What counts as a breaking change").
//
//   node scripts/quality/api-breaking-changes.mjs <base.yaml> <head.yaml> [--changelog CHANGELOG.md]
//
// Reported:
// - an operation (method and path) or a success status code is gone;
// - a request parameter, a request body or a request field is gone, became required, or is new and required;
// - a field of a success response is gone;
// - a type changed. Direction counts: a request may accept more types than before and a response may send fewer, so only
//   the opposite is reported. A media type that is gone, one of several shapes of an object that is gone, and free text
//   that became a fixed list in a request count as type changes;
// - an enum value is gone, in a request or in a success response;
// - the default of a parameter or request field changed.
//
// Not reported, because the document alone does not settle it or versioning.md allows it: new operations, optional
// request fields, response fields, enum values and error codes; error responses; response headers; the events of a
// stream (`x-mirabase-sse-events`); tighter limits (`maxLength`, `pattern`, `format`); a response field that became
// optional; a capability an operation needs; and a changed meaning. A reviewer still has to look for those.
//
// Exit code: 0 without findings, or when CHANGELOG.md lists breaking changes under "## [Unreleased]"; 1 with findings
// it does not list; 2 when the input cannot be read. The changelog check sees that the section has text, not that the
// text names each finding.
//
// `yaml` is a dependency of schema/ (`npm ci --prefix schema`), not of the workspace, so it is loaded only to read files.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const METHODS = ['get', 'put', 'post', 'patch', 'delete', 'head', 'options', 'trace']
const USAGE = 'usage: node scripts/quality/api-breaking-changes.mjs <base.yaml> <head.yaml> [--changelog CHANGELOG.md]'

/** Input this script cannot judge: it must stop with exit code 2, not pass. */
export class InputError extends Error {}

/** The keywords that describe a value, as opposed to a description or an example. */
const SHAPE = ['type', 'enum', 'const', 'properties', 'required', 'items', 'additionalProperties', 'unevaluatedProperties', 'anyOf', 'oneOf']
const ANYTHING = {}
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const show = (value) => JSON.stringify(value)
const typeOfValue = (value) => value === null ? 'null'
  : Array.isArray(value) ? 'array'
    : Number.isInteger(value) ? 'integer' : typeof value

/** Reads one document: `$ref`, and the plain alternatives a schema stands for. */
class Document {
  constructor(spec, name) {
    if (!isObject(spec) || !/^3\./u.test(String(spec.openapi)) || !isObject(spec.paths)) {
      throw new InputError(`${name} is not an OpenAPI 3 document`)
    }
    this.spec = spec
    this.name = name
    this.merged = new WeakMap()
  }

  /** Follows `$ref`, and an `allOf` around one schema that only adds a description. */
  resolve(node) {
    let name
    for (let depth = 0; isObject(node); depth += 1) {
      if (typeof node.$ref === 'string') {
        const target = node.$ref.startsWith('#/') && node.$ref.slice(2).split('/')
          .reduce((at, key) => at?.[key.replaceAll('~1', '/').replaceAll('~0', '~')], this.spec)
        if (!isObject(target) || depth > 50) throw new InputError(`${this.name}: cannot resolve $ref ${show(node.$ref)}`)
        name = node.$ref.slice(node.$ref.lastIndexOf('/') + 1)
        node = target
      } else if (node.allOf?.length === 1 && !SHAPE.some((key) => key in node)) node = node.allOf[0]
      else break
    }
    return { node, name }
  }

  /** The alternatives of the given schemas, `anyOf`, `oneOf` and `allOf` unfolded: `{ node, name, types }`, each once. */
  leaves(schemas, seen = new Set()) {
    return schemas.flatMap((schema) => {
      const resolved = this.resolve(schema)
      const { name } = resolved
      const node = resolved.node === true || resolved.node === undefined ? ANYTHING : resolved.node
      if (!isObject(node)) throw new InputError(`${this.name}: ${show(node)} is not a schema`)
      if (seen.has(node)) return []
      seen.add(node)
      const { allOf = [], anyOf, oneOf, ...own } = node
      const groups = [...allOf.map((part) => [part]), anyOf, oneOf].filter(Boolean)
      if (groups.length === 0) return [{ node, name, types: typesOf(node) }]
      if (groups.length === 1 && !SHAPE.some((key) => key in own)) return this.leaves(groups[0], seen)
      if (!this.merged.has(node)) {
        // Each way to take one alternative of every group, as one schema; kept, so that the same input is the same object.
        this.merged.set(node, groups.reduce((all, group) => all.flatMap((left) => this.leaves(group, new Set(seen))
          .map((right) => mergeSchemas(right.node, left))), [own]))
      }
      return this.merged.get(node).map((merged) => ({ node: merged, name: undefined, types: typesOf(merged) }))
    })
  }
}

function mergeSchemas(a, b) {
  const merged = { ...a, ...b }
  if (a.properties || b.properties) merged.properties = { ...a.properties, ...b.properties }
  if (a.required || b.required) merged.required = [...(a.required ?? []), ...(b.required ?? [])]
  return merged
}

function typesOf(node) {
  if (node.type !== undefined) return [node.type].flat()
  const values = valuesOf(node)
  if (values) return [...new Set(values.map(typeOfValue))]
  if (node.properties || node.required || mapValues(node)) return ['object']
  return node.items ? ['array'] : ['any']
}

const valuesOf = (node) => node.enum ?? ('const' in node ? [node.const] : undefined)

/** The schema of the values of an open object (a map), or undefined. */
function mapValues(node) {
  const values = node.additionalProperties ?? node.unevaluatedProperties
  if (values === undefined || values === false || (isObject(values) && same(values.not, {}))) return undefined
  return values === true ? {} : values
}

const accepts = (types, type) => types.includes('any') || types.includes(type) || (type === 'integer' && types.includes('number'))
const typesIn = (leaves) => [...new Set(leaves.flatMap((leaf) => leaf.types))].sort()

/** What tells one object of a union from another: its fields with a single possible value, such as `kind: "url"`. */
function tagOf(document, leaf) {
  return Object.entries(leaf.node.properties ?? {}).flatMap(([field, schema]) => {
    const values = valuesOf(document.resolve(schema).node ?? ANYTHING)
    return values?.length === 1 ? [`${field}: ${show(values[0])}`] : []
  }).sort().join(', ')
}

/**
 * Compares the two documents. `findings` maps each message to the operations it is about: a message starts with the
 * operation, or with the name of a schema, which many operations can share.
 */
class Comparison {
  constructor(base, head) {
    this.base = new Document(base, 'the base document')
    this.head = new Document(head, 'the new document')
    this.findings = new Map()
    this.ids = new WeakMap()
    this.nextId = 0
  }

  report(message) {
    if (!this.findings.has(message)) this.findings.set(message, new Set())
    this.findings.get(message).add(this.operation)
  }

  idOf(node) {
    if (!this.ids.has(node)) this.ids.set(node, this.nextId++)
    return this.ids.get(node)
  }

  run() {
    // `/entries/{id}` and `/entries/{entry_id}` are one path to a client.
    const byShape = (paths) => new Map(Object.entries(paths).map(([path, item]) => [path.replace(/\{[^}]*\}/gu, '{}'), { path, item }]))
    const newPaths = byShape(this.head.spec.paths)
    for (const [shape, before] of byShape(this.base.spec.paths)) {
      const after = newPaths.get(shape)
      const [beforeItem, afterItem] = [this.base.resolve(before.item).node, this.head.resolve(after?.item).node]
      for (const method of METHODS) {
        const operation = beforeItem?.[method]
        if (!operation) continue
        const address = `${method.toUpperCase()} ${before.path}`
        this.operation = operation.operationId ? `${operation.operationId} (${address})` : address
        this.done = new Set()
        const next = afterItem?.[method]
        if (!next) {
          this.report(`${this.operation}: operation removed`)
          continue
        }
        this.parameters({ path: before.path, item: beforeItem, operation }, { path: after.path, item: afterItem, operation: next })
        this.requestBody(operation, next)
        this.responses(operation, next)
      }
    }
    return [...this.findings].map(([message, operations]) => ({ message, operations: [...operations] }))
  }

  parameters(before, after) {
    const list = (document, { path, item, operation }) => {
      const inPath = [...path.matchAll(/\{([^}]*)\}/gu)].map((match) => match[1])
      return new Map([...(item.parameters ?? []), ...(operation.parameters ?? [])].map((entry) => {
        const parameter = document.resolve(entry).node
        if (parameter.in === 'path') return [`path ${inPath.indexOf(parameter.name)}`, parameter]
        return [`${parameter.in} ${parameter.in === 'header' ? parameter.name.toLowerCase() : parameter.name}`, parameter]
      }))
    }
    const label = (parameter, start = '') => `${this.operation}: ${start}${parameter.in} parameter \`${parameter.name}\``
    const schemaOf = (parameter) => parameter.schema ?? Object.values(parameter.content ?? {})[0]?.schema
    const old = list(this.base, before)
    const now = list(this.head, after)
    for (const [key, parameter] of old) {
      const next = now.get(key)
      if (!next) {
        this.report(`${label(parameter)} removed`)
        continue
      }
      if (next.required && !parameter.required) this.report(`${label(parameter)} became required`)
      this.compare([schemaOf(parameter)], [schemaOf(next)], 'request', label(parameter))
    }
    for (const [key, parameter] of now) {
      if (!old.has(key) && parameter.required) this.report(label(parameter, 'new required '))
    }
  }

  requestBody(before, after) {
    const old = this.base.resolve(before.requestBody).node
    const now = this.head.resolve(after.requestBody).node
    if (old && !now) this.report(`${this.operation}: request body removed`)
    else if (now?.required && !old) this.report(`${this.operation}: new required request body`)
    else if (old && now) {
      if (now.required && !old.required) this.report(`${this.operation}: request body became required`)
      this.content(old.content, now.content, 'request', `${this.operation}: request body`)
    }
  }

  responses(before, after) {
    for (const [status, response] of Object.entries(before.responses ?? {})) {
      if (!/^2/u.test(status)) continue
      const next = after.responses?.[status]
      if (!next) this.report(`${this.operation}: success status ${status} removed`)
      else {
        const [old, now] = [this.base.resolve(response).node, this.head.resolve(next).node]
        this.content(old.content, now.content, 'response', `${this.operation}: response ${status}`)
      }
    }
  }

  content(before, after, direction, label) {
    const byType = (content) => new Map(Object.entries(content ?? {})
      .map(([type, media]) => [type.split(';')[0].trim().toLowerCase(), media]))
    const now = byType(after)
    for (const [type, media] of byType(before)) {
      const next = now.get(type) ?? now.get('*/*')
      if (!next) this.report(`${label}: media type ${type} removed`)
      else if (media.schema && next.schema) this.compare([media.schema], [next.schema], direction, label)
    }
  }

  /** `before` and `after` are lists of schemas, each list one union. */
  compare(before, after, direction, label) {
    const nameOf = (document, schemas) => schemas.length === 1 ? document.resolve(schemas[0]).name : undefined
    // Below a named schema the label starts at its name, so one change is one line however many operations show it.
    const name = nameOf(this.base, before)
    if (name && name === nameOf(this.head, after)) label = name
    const old = this.base.leaves(before)
    const now = this.head.leaves(after)
    if (direction === 'request') this.defaults(before, after, label)

    const pair = [old, now].map((leaves) => leaves.map((leaf) => this.idOf(leaf.node)).join()).join('|') + direction
    // `done` ends a walk that comes back to the same place; a schema that contains itself keeps its name as the label.
    if (this.done.has(`${pair} ${label}`) || this.open?.has(pair)) return
    this.done.add(`${pair} ${label}`)
    const outer = this.open
    this.open = new Set(outer).add(pair)
    this.types(old, now, direction, label)
    this.values(old, now, direction, label)
    this.objects(old, now, direction, label)
    const items = (leaves) => leaves.filter((leaf) => leaf.types.includes('array')).map((leaf) => leaf.node.items ?? {})
    if (items(old).length > 0 && items(now).length > 0) this.compare(items(old), items(now), direction, `${label}[]`)
    this.open = outer
  }

  defaults(before, after, label) {
    const defaultOf = (document, schemas) => schemas.length === 1
      ? schemas[0]?.default ?? document.resolve(schemas[0]).node?.default : undefined
    const [old, now] = [defaultOf(this.base, before), defaultOf(this.head, after)]
    if (old !== undefined && !same(old, now)) {
      this.report(`${label}: default changed from ${show(old)} to ${now === undefined ? 'none' : show(now)}`)
    }
  }

  types(old, now, direction, label) {
    const [before, after] = [typesIn(old), typesIn(now)]
    const broken = direction === 'request'
      ? before.some((type) => !accepts(after, type))
      : after.some((type) => !accepts(before, type))
    if (broken) this.report(`${label}: ${direction} type changed from ${before.join(' or ')} to ${after.join(' or ')}`)
  }

  values(old, now, direction, label) {
    const listed = (leaves) => [...new Set(leaves.flatMap((leaf) => valuesOf(leaf.node) ?? []))]
    const free = (leaves, type) => leaves.some((leaf) => !valuesOf(leaf.node) && accepts(leaf.types, type))
    const kept = new Set(listed(now))
    for (const value of listed(old)) {
      const type = typeOfValue(value)
      if (kept.has(value) || !now.some((leaf) => accepts(leaf.types, type))) continue
      // Free text accepts every value; a response that no longer lists any value has not dropped this one.
      if (free(now, type) && (direction === 'request' || kept.size === 0)) continue
      this.report(`${label}: ${direction} enum value ${show(value)} removed`)
    }
    for (const type of direction === 'request' ? ['string', 'integer', 'number'] : []) {
      if (old.some((leaf) => leaf.types.includes(type) && !valuesOf(leaf.node)) && !free(now, type)
        && now.some((leaf) => accepts(leaf.types, type))) {
        this.report(`${label}: request type changed from any ${type} to one of ${[...kept].map(show).join(', ')}`)
      }
    }
  }

  objects(old, now, direction, label) {
    const only = (leaves) => leaves.filter((leaf) => leaf.types.includes('object'))
    const [before, rest] = [only(old), only(now)]
    if (before.length === 0 || rest.length === 0) return
    const union = before.length > 1
    const pairs = new Map()
    const match = (test) => {
      for (const leaf of before) {
        if (pairs.has(leaf)) continue
        const at = rest.findIndex((other) => test(leaf, other))
        if (at >= 0) pairs.set(leaf, rest.splice(at, 1)[0])
      }
    }
    match((a, b) => a.name !== undefined && a.name === b.name)
    match((a, b) => tagOf(this.base, a) !== '' && tagOf(this.base, a) === tagOf(this.head, b))
    if (rest.length === 1 && before.length - pairs.size === 1) match(() => true)
    match((a, b) => {
      const fields = Object.keys(a.node.properties ?? {})
      return fields.filter((field) => field in (b.node.properties ?? {})).length * 2 >= fields.length
    })
    for (const leaf of before) {
      const next = pairs.get(leaf)
      const which = leaf.name ?? (tagOf(this.base, leaf) || `an object with ${Object.keys(leaf.node.properties ?? {}).join(', ')}`)
      if (!next) this.report(`${label}: ${direction} type changed, ${which} is no longer one of its shapes`)
      else {
        const at = leaf.name !== undefined && leaf.name === next.name ? leaf.name : union ? `${label}(${which})` : label
        this.fields(leaf.node, next.node, direction, at)
      }
    }
  }

  fields(old, now, direction, label) {
    const [before, after] = [old.properties ?? {}, now.properties ?? {}]
    const isRequired = (node, field) => (node.required ?? []).includes(field)
    for (const [field, schema] of Object.entries(before)) {
      const at = `${label}.${field}`
      if (!Object.hasOwn(after, field)) {
        this.report(`${at}: ${direction} field removed`)
        continue
      }
      if (direction === 'request' && isRequired(now, field) && !isRequired(old, field)) this.report(`${at}: request field became required`)
      this.compare([schema], [after[field]], direction, at)
    }
    if (direction === 'request') {
      for (const field of now.required ?? []) {
        if (!Object.hasOwn(before, field)) this.report(`${label}.${field}: new required request field`)
      }
    }
    const [oldValues, newValues] = [mapValues(old), mapValues(now)]
    if (oldValues && newValues) this.compare([oldValues], [newValues], direction, `${label}.*`)
    else if (oldValues) this.report(`${label}.*: ${direction} fields with free names removed`)
  }
}

/** The breaking changes from `base` to `head`, two parsed documents: `[{ message, operations }]`. */
export function breakingChanges(base, head) {
  return new Comparison(base, head).run()
}

/** True when `## [Unreleased]` has a `### Breaking changes` section that says more than "None". */
export function listsBreakingChanges(changelog) {
  const section = (text, heading, end) => {
    const lines = text.split(/\r?\n/u)
    const start = lines.findIndex((line) => heading.test(line))
    if (start < 0) return ''
    const rest = lines.slice(start + 1)
    const stop = rest.findIndex((line) => end.test(line))
    return rest.slice(0, stop < 0 ? rest.length : stop).join('\n')
  }
  // Without HTML comments. One that is never closed hides the rest of the file, as it does when rendered.
  const visible = changelog.split('<!--').map((part, index) => index === 0 ? part : part.split('-->').slice(1).join('-->')).join('')
  const unreleased = section(visible, /^## \[Unreleased\]/iu, /^## /u)
  const text = section(unreleased, /^### Breaking changes\s*$/iu, /^#{1,3} /u).trim()
  return text !== '' && !/^(?:[-*]\s*)?none\.?$/iu.test(text)
}

function lineOf({ message, operations: [first, ...more] }) {
  if (message.startsWith(`${first}: `)) return message
  return `${message}, in ${first}${more.length > 0 ? ` and ${more.length} more operation${more.length > 1 ? 's' : ''}` : ''}`
}

/** The parser of schema/, or a message that says how to install it. */
function yamlParser() {
  try {
    return createRequire(new URL('../../schema/package.json', import.meta.url))('yaml').parse
  } catch {
    throw new InputError('the yaml package is missing: run `npm ci --prefix schema` first')
  }
}

/** The command: returns its exit code. The tests pass `parse`, because `yaml` is not installed where they run. */
export function main(args, { parse, log = console.log, error = console.error } = {}) {
  try {
    const files = [...args]
    const at = files.indexOf('--changelog')
    const changelog = at < 0 ? undefined : files.splice(at, 2)[1]
    if (files.length !== 2 || files.some((file) => file.startsWith('--')) || (at >= 0 && !changelog)) throw new InputError(USAGE)
    const read = (file) => {
      try {
        return readFileSync(file, 'utf8')
      } catch (cause) {
        throw new InputError(`cannot read ${file}: ${cause.message}`)
      }
    }
    const parser = parse ?? yamlParser()
    const [base, head] = files.map((file) => {
      const text = read(file)
      try {
        return parser(text)
      } catch (cause) {
        throw new InputError(`cannot parse ${file}: ${cause.message}`)
      }
    })
    const findings = breakingChanges(base, head)
    if (findings.length === 0) {
      log('No breaking change found in the public API.')
      return 0
    }
    const acknowledged = changelog !== undefined && listsBreakingChanges(read(changelog))
    log(`${findings.length} breaking change${findings.length > 1 ? 's' : ''} in the public API${acknowledged ? `, acknowledged in ${changelog}` : ''}:`)
    for (const finding of findings) log(`- ${lineOf(finding)}`)
    if (acknowledged) return 0
    error('Keep the old form working, or say what breaks and how to migrate in CHANGELOG.md, under "### Breaking changes" of "## [Unreleased]" (docs/versioning.md).')
    return 1
  } catch (cause) {
    // Anything unexpected is exit code 2 as well: 1 would say that a breaking change was found.
    error(cause instanceof InputError ? cause.message : cause)
    return 2
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
