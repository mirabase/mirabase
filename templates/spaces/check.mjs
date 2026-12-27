#!/usr/bin/env node
// Checks the Space templates in this folder: the manifest, the files, the links, that no key or private address is in
// them, and that every sample answer stands in the file it names. No dependencies and no network. From the root of the
// repository:
//
//   node templates/spaces/check.mjs                # every template, and the lists in README.md and README.zh-CN.md
//   node templates/spaces/check.mjs my-template    # one template (a name, or the path of a folder anywhere)
//   node templates/spaces/check.mjs --write        # rewrite the two lists from the manifests, then check everything
//
// README.md in this folder describes the format. Folders that start with `_` are checked but not listed.
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const SPACES_DIR = dirname(fileURLToPath(import.meta.url))

export const LIMITS = {
  files: 200,
  fileBytes: 1024 * 1024,
  totalBytes: 2 * 1024 * 1024,
  recordingBytes: 2 * 1024 * 1024,
}
const CLIENTS = ['claude-code', 'codex', 'cursor']
const ACCESS = ['read', 'review', 'write']
const NAME = /^[a-z0-9][a-z0-9-]{1,23}$/u
const TEXT_FILE = /\.(?:md|markdown|txt|csv|tsv|json|jsonl|yaml|yml|html|canvas|base|tape)$/iu
// Files that coding agents load on their own when they work in this repository, wherever they lie.
const AGENT_FILES = /^(?:agents|claude|gemini)(?:\.local)?\.md$/iu
// Folder names the repository's .gitignore leaves out, so a template would lose them on commit.
const IGNORED_FOLDERS = new Set(['node_modules', 'build', 'dist', 'coverage', 'backup', 'release'])

const SECRETS = [
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/u],
  ['a Mirabase key', /\bmb_(?:live|test)_[A-Za-z0-9_-]{20,}/u],
  ['an AWS key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u],
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/u],
  ['a model provider key', /\bsk-[A-Za-z0-9_-]{20,}/u],
  ['a Slack token', /\bxox[abeprs]-[A-Za-z0-9-]{10,}/u],
  ['a Google key', /\bAIza[0-9A-Za-z_-]{35}/u],
  ['a signed token (JWT)', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./u],
  ['a password in an address', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/iu],
]
const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/gu
const EXAMPLE_DOMAIN = /(?:^|\.)(?:example\.(?:com|org|net)|example|test|invalid)$/iu
const HOME_PATH = /(?:\/Users\/|\/home\/|C:\\Users\\)[A-Za-z0-9._-]+/u
// Text a person does not see and a model does: bidirectional controls, zero-width characters, tag characters. The
// zero-width joiner is allowed between emoji parts only.
const HIDDEN = /[\u{202A}-\u{202E}\u{2066}-\u{2069}\u{200B}\u{200E}\u{200F}\u{2060}\u{FEFF}\u{E0000}-\u{E007F}]|(?<!\p{Extended_Pictographic}\u{FE0F}?)\u{200D}/u
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F]/u

/** Runs of white space count as one space, as in the installer. */
const flat = (text) => text.replace(/\s+/gu, ' ').trim()
const isText = (value) => typeof value === 'string' && value.trim() !== ''
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isWebAddress = (value) => {
  try { return typeof value === 'string' && new URL(value).protocol === 'https:' } catch { return false }
}

/** The names of the MCP tools the engine offers, from the generated part of the API schema. */
export function toolNames(root = resolve(SPACES_DIR, '../..')) {
  const text = readFileSync(join(root, 'schema/developer/mcp-tools.generated.tsp'), 'utf8')
  return new Set(text.match(/\bmira(?:\.[a-z_]+)+/gu))
}

/** Every file and folder below `dir` as paths with `/`, without following links. */
function walk(dir, at = '') {
  return readdirSync(join(dir, at), { withFileTypes: true }).flatMap((entry) => {
    const path = at === '' ? entry.name : `${at}/${entry.name}`
    return entry.isDirectory() ? [{ path, entry }, ...walk(dir, path)] : [{ path, entry }]
  })
}

/** Markdown without code, where a link is an example and not a link. */
function withoutCode(text) {
  let fence = null
  return text.split('\n').map((line) => {
    const mark = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1]
    if (fence !== null) { if (mark?.startsWith(fence)) fence = null; return '' }
    if (mark) { fence = mark; return '' }
    return line.replace(/(`+)(?!`).*?(?<!`)\1(?!`)/gu, '')
  }).join('\n')
}

/** The targets of a Markdown file's links that are not addresses: `{ wiki, target }`. */
export function localLinks(text) {
  const body = withoutCode(text)
  const links = []
  for (const [, angle, plain] of body.matchAll(/\]\(\s*(?:<([^>\n]*)>|([^)\s]*))[^)\n]*\)/gu)) links.push({ wiki: false, target: angle ?? plain })
  for (const [, angle, plain] of body.matchAll(/^ {0,3}\[[^\]\n]+\]:\s*(?:<([^>\n]*)>|(\S+))/gmu)) links.push({ wiki: false, target: angle ?? plain })
  for (const [, target] of body.matchAll(/\[\[([^\]\n]+)\]\]/gu)) links.push({ wiki: true, target: target.split(/\\?\|/u)[0] })
  return links.filter(({ wiki, target }) => wiki || !(/^[a-z][a-z0-9+.-]*:/iu.test(target) || target.startsWith('//') || target.startsWith('#')))
}

/** Whether an Obsidian link finds a file: by its path from the top, or by its name in any folder, `.md` left out. */
function wikiResolves(target, files) {
  const wanted = target.split('#')[0].split('^')[0].trim().replace(/^\//u, '').toLowerCase()
  if (wanted === '') return true
  return files.some((path) => {
    const lower = path.toLowerCase()
    return [wanted, `${wanted}.md`].some((name) => lower === name || lower.endsWith(`/${name}`))
  })
}

/** Checks one template. Returns `{ manifest, errors }`; `manifest` is null when it cannot be read. */
export function checkTemplate(dir, { tools = toolNames() } = {}) {
  const errors = []
  const folder = basename(resolve(dir))
  const fail = (where, message) => errors.push(`${folder}/${where}: ${message}`)

  let manifest
  try { manifest = JSON.parse(readFileSync(join(dir, 'template.json'), 'utf8')) } catch (error) {
    fail('template.json', `cannot be read: ${error.message}`)
    return { manifest: null, errors }
  }
  if (!isObject(manifest)) { fail('template.json', 'must be a JSON object'); return { manifest: null, errors } }
  checkManifest(manifest, folder, (message) => fail('template.json', message))

  // Everything in the folder: names, kinds, sizes.
  const all = walk(dir)
  const files = []
  const empty = []
  let total = 0
  for (const { path, entry } of all) {
    const name = posix.basename(path)
    if (entry.isSymbolicLink()) { fail(path, 'is a link; only plain files are installed'); continue }
    if (name === '.DS_Store') continue
    if (name.startsWith('.')) fail(path, 'starts with a dot; the installer leaves such files out')
    if (/[\u0000-\u001F\u007F\\]/u.test(path) || path !== path.trim()) fail(JSON.stringify(path), 'has a name with a control character, a backslash or a space at its end')
    if (AGENT_FILES.test(name)) fail(path, 'coding agents that work in this repository would read it as their own instructions; use another name')
    if (entry.isDirectory()) {
      if (IGNORED_FOLDERS.has(name.toLowerCase())) fail(path, 'is a folder name that .gitignore leaves out')
      continue
    }
    if (!entry.isFile()) { fail(path, 'is not a plain file'); continue }
    const size = lstatSync(join(dir, path)).size
    const list = path.startsWith('files/') ? files : path.startsWith('empty/') ? empty : null
    if (list) {
      list.push(path.slice(path.indexOf('/') + 1))
      total += size
      if (size === 0) fail(path, 'is empty')
      if (size > LIMITS.fileBytes) fail(path, `is larger than ${LIMITS.fileBytes / 1024} KiB`)
    }
    if (TEXT_FILE.test(name)) checkText(readFileSync(join(dir, path), 'utf8'), (message) => fail(path, message))
  }
  if (files.length === 0) fail('files', 'holds no file')
  if (existsSync(join(dir, 'empty')) && empty.length === 0) fail('empty', 'holds no file')
  if (files.length + empty.length > LIMITS.files) fail('files', `holds ${files.length + empty.length} files${empty.length > 0 ? ' together with empty/' : ''}; the limit is ${LIMITS.files}`)
  if (total > LIMITS.totalBytes) fail('files', `holds ${(total / 1024 / 1024).toFixed(1)} MiB${empty.length > 0 ? ' together with empty/' : ''}; the limit is ${LIMITS.totalBytes / 1024 / 1024} MiB`)
  // Links stay inside the folder they are in, because only that folder reaches the Space.
  for (const [top, inside] of [['files', files], ['empty', empty]]) {
    const lower = new Map()
    for (const path of inside) {
      const twin = lower.get(path.toLowerCase())
      if (twin) fail(`${top}/${path}`, `differs from ${twin} only in upper and lower case`)
      lower.set(path.toLowerCase(), path)
    }
    for (const path of inside.filter((file) => /\.(?:md|markdown)$/iu.test(file))) {
      for (const { wiki, target } of localLinks(readFileSync(join(dir, top, path), 'utf8'))) {
        if (wiki) {
          if (!wikiResolves(target, inside)) fail(`${top}/${path}`, `links to [[${target}]], which is not in ${top}/`)
          continue
        }
        const at = decoded(target)
        const to = (at.startsWith('/') ? posix.normalize(at.slice(1)) : posix.join(posix.dirname(path), at)).replace(/\/$/u, '')
        if (to.startsWith('..')) fail(`${top}/${path}`, `links to ${target}, outside ${top}/`)
        else if (!inside.includes(to) && !inside.some((file) => file.startsWith(`${to}/`))) fail(`${top}/${path}`, `links to ${target}, which is not in ${top}/`)
      }
    }
  }

  // Each sample answer stands in the file the question names.
  for (const [index, question] of (Array.isArray(manifest.questions) ? manifest.questions : []).entries()) {
    if (!isText(question?.file) || !isText(question?.answer)) continue
    const where = `questions[${index}]`
    if (!files.includes(question.file.slice(1))) fail('template.json', `${where}.file names ${question.file}, which is not in files/`)
    else if (!flat(readFileSync(join(dir, 'files', question.file.slice(1)), 'utf8')).includes(flat(question.answer))) {
      fail('template.json', `${where}.answer does not stand in ${question.file} word for word`)
    }
    for (const path of Array.isArray(question.also) ? question.also : []) {
      if (typeof path === 'string' && !files.includes(path.slice(1))) fail('template.json', `${where}.also names ${path}, which is not in files/`)
    }
  }

  // The instructions name the Space and only tools that exist.
  for (const agent of Array.isArray(manifest.agents) ? manifest.agents : []) {
    if (!isText(agent?.instructions) || !isInside(agent.instructions)) continue
    const path = join(dir, agent.instructions)
    if (!existsSync(path) || !statSync(path).isFile()) { fail('template.json', `the agent ${agent.name} names ${agent.instructions}, which does not exist`); continue }
    const text = readFileSync(path, 'utf8')
    if (!text.includes('{{space}}')) fail(agent.instructions, 'does not contain {{space}}, which the installer replaces with the Space')
    for (const [other] of text.matchAll(/\{\{(?!space\}\})[^}\n]*\}\}/gu)) fail(agent.instructions, `contains ${other}; only {{space}} is replaced`)
    for (const name of new Set(text.match(/\bmira(?:\.[a-z_]+)+/gu) ?? [])) if (!tools.has(name)) fail(agent.instructions, `names the tool ${name}, which does not exist`)
  }

  // The page of the template.
  for (const page of ['README.md', 'README.zh-CN.md']) {
    const path = join(dir, page)
    if (!existsSync(path)) { if (page === 'README.md') fail(page, 'is missing'); continue }
    const text = readFileSync(path, 'utf8')
    if (!text.includes(`install.sh ${folder}`)) fail(page, `does not show the command that installs it (templates/spaces/install.sh ${folder} ...)`)
    for (const { wiki, target } of localLinks(text)) {
      if (!wiki && !existsSync(resolve(dir, decoded(target)))) fail(page, `links to ${target}, which does not exist`)
    }
  }
  if (isText(manifest.recording) && isInside(manifest.recording)) {
    const path = join(dir, manifest.recording)
    if (!existsSync(path)) fail('template.json', `recording names ${manifest.recording}, which does not exist`)
    else if (statSync(path).size > LIMITS.recordingBytes) fail(manifest.recording, `is larger than ${LIMITS.recordingBytes / 1024 / 1024} MiB`)
  }
  return { manifest, errors }
}

const decoded = (target) => { const path = target.split(/[?#]/u)[0]; try { return decodeURIComponent(path) } catch { return path } }
const isInside = (path) => !path.startsWith('/') && !path.includes('\\') && !posix.normalize(path).startsWith('..')

function checkManifest(manifest, folder, fail) {
  const known = (value, where, fields) => { for (const key of Object.keys(value)) if (!fields.includes(key)) fail(`${where}${key} is not a field of the format`) }
  const language = (value, where) => { if (typeof value !== 'string' || !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u.test(value)) fail(`${where} must be a language tag such as en or zh-CN`) }
  const text = (value, where, max) => {
    if (!isText(value)) fail(`${where} is missing`)
    else if (value.length > max || CONTROL.test(value) || /[\n\t]/u.test(value)) fail(`${where} must be one line of at most ${max} characters`)
  }
  known(manifest, '', ['format', 'name', 'title', 'summary', 'language', 'author', 'translations', 'agents', 'questions', 'recording'])
  if (manifest.format !== 1) fail('format must be 1')
  // A folder that is not listed starts with `_`; its name in the manifest has none.
  if (typeof manifest.name !== 'string' || !NAME.test(manifest.name)) fail('name must be 2 to 24 small letters, digits and hyphens')
  else if (manifest.name !== folder.replace(/^_/u, '')) fail(`name must be the name of the folder, ${folder}`)
  text(manifest.title, 'title', 60)
  text(manifest.summary, 'summary', 160)
  language(manifest.language, 'language')
  if (!isObject(manifest.author)) fail('author is missing')
  else {
    known(manifest.author, 'author.', ['name', 'url'])
    text(manifest.author.name, 'author.name', 60)
    if (!isWebAddress(manifest.author.url)) fail('author.url must be an https address')
  }
  if (manifest.translations !== undefined) {
    if (!isObject(manifest.translations)) fail('translations must be an object')
    else for (const [language, words] of Object.entries(manifest.translations)) {
      if (!isObject(words)) { fail(`translations.${language} must be an object`); continue }
      known(words, `translations.${language}.`, ['title', 'summary'])
      text(words.title, `translations.${language}.title`, 60)
      text(words.summary, `translations.${language}.summary`, 160)
    }
  }
  if (!Array.isArray(manifest.agents) || manifest.agents.length === 0) fail('agents must name at least one agent')
  else {
    const seen = new Set()
    for (const [index, agent] of manifest.agents.entries()) {
      const where = `agents[${index}]`
      if (!isObject(agent)) { fail(`${where} must be an object`); continue }
      known(agent, `${where}.`, ['name', 'clients', 'access', 'instructions', 'prompt'])
      if (typeof agent.name !== 'string' || !NAME.test(agent.name)) fail(`${where}.name must be 2 to 24 small letters, digits and hyphens`)
      if (seen.has(agent.name)) fail(`${where}.name is used twice`)
      seen.add(agent.name)
      if (!Array.isArray(agent.clients) || agent.clients.length === 0 || agent.clients.some((client) => !CLIENTS.includes(client))) fail(`${where}.clients must list some of ${CLIENTS.join(', ')}`)
      if (!ACCESS.includes(agent.access)) fail(`${where}.access must be one of ${ACCESS.join(', ')}`)
      if (!isText(agent.instructions) || !isInside(agent.instructions) || !agent.instructions.endsWith('.md')) fail(`${where}.instructions must name a .md file in the template's folder`)
      text(agent.prompt, `${where}.prompt`, 300)
    }
  }
  if (!Array.isArray(manifest.questions) || manifest.questions.length === 0) fail('questions must hold at least one question')
  else for (const [index, question] of manifest.questions.entries()) {
    const where = `questions[${index}]`
    if (!isObject(question)) { fail(`${where} must be an object`); continue }
    known(question, `${where}.`, ['ask', 'language', 'file', 'also', 'answer'])
    if (question.language !== undefined) language(question.language, `${where}.language`)
    if (question.also !== undefined && (!Array.isArray(question.also) || question.also.length === 0 || question.also.some((path) => !isText(path) || !path.startsWith('/') || path === question.file))) fail(`${where}.also must list other files of the Space, each path starting with /`)
    text(question.ask, `${where}.ask`, 200)
    if (!isText(question.file) || !question.file.startsWith('/')) fail(`${where}.file must be the file's path in the Space, starting with /`)
    text(question.answer, `${where}.answer`, 300)
    if (isText(question.answer) && question.answer.trim().length < 12) fail(`${where}.answer is too short to show that the right passage was found`)
  }
  if (manifest.recording !== undefined && (!isText(manifest.recording) || !isInside(manifest.recording) || !/\.(?:gif|png|webp)$/u.test(manifest.recording))) fail('recording must name a .gif, .png or .webp file in the folder')
}

/** What no text of a template may hold: keys, private addresses, and text that people cannot see. */
function checkText(text, fail) {
  for (const [index, line] of text.split('\n').entries()) {
    const at = `line ${index + 1}`
    // The match is not printed: a log is no place for a key.
    for (const [what, pattern] of SECRETS) if (pattern.test(line)) fail(`${at} looks like ${what}`)
    for (const [address, domain] of line.matchAll(EMAIL)) if (!EXAMPLE_DOMAIN.test(domain)) fail(`${at} has the e-mail address ${address}; use one at example.com`)
    if (HOME_PATH.test(line)) fail(`${at} has the path of someone's home folder`)
    if (HIDDEN.test(line)) fail(`${at} has characters that people cannot see`)
    if (CONTROL.test(line)) fail(`${at} has a control character or a Windows line ending`)
  }
  if (/<!--/u.test(text)) fail('has an HTML comment: people do not see it on the page, and an agent reads it')
}

// ---- the lists in the two READMEs --------------------------------------------------------------------------------------

const PAGES = {
  'README.md': { language: 'en', head: '| Template | What it is for | By |' },
  'README.zh-CN.md': { language: 'zh-CN', head: '| 模板 | 用途 | 作者 |' },
}
const START = '<!-- templates: written by node templates/spaces/check.mjs --write -->'
const END = '<!-- /templates -->'
const cell = (text) => text.replaceAll('|', '\\|')

export function templateFolders(dir = SPACES_DIR) {
  return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
}

function list(manifests, { language, head }) {
  const rows = manifests.map((manifest) => {
    const words = manifest.language === language ? manifest : manifest.translations?.[language] ?? manifest
    return `| [${cell(words.title)}](${manifest.name}/) | ${cell(words.summary)} | [${cell(manifest.author.name)}](${manifest.author.url}) |`
  })
  return [START, '', ...(rows.length === 0 ? [] : [head, '|---|---|---|', ...rows, '']), END].join('\n')
}

/** Checks every template of `dir` and the lists; with `write`, brings the lists up to date first. */
export function checkAll(dir = SPACES_DIR, { write = false, tools = toolNames() } = {}) {
  const errors = []
  const manifests = []
  for (const folder of templateFolders(dir)) {
    const result = checkTemplate(join(dir, folder), { tools })
    errors.push(...result.errors)
    if (result.errors.length === 0 && !folder.startsWith('_')) manifests.push(result.manifest)
  }
  // A template with errors would come out of the lists; its own errors are what to repair first.
  if (errors.length === 0) for (const [page, language] of Object.entries(PAGES)) {
    const path = join(dir, page)
    const text = readFileSync(path, 'utf8')
    for (const { target } of localLinks(text)) if (!existsSync(resolve(dir, decoded(target)))) errors.push(`${page}: links to ${target}, which does not exist`)
    const from = text.indexOf(START)
    const to = text.indexOf(END)
    if (from < 0 || to < from) { errors.push(`${page}: the lines "${START}" and "${END}" are missing`); continue }
    const next = text.slice(0, from) + list(manifests, language) + text.slice(to + END.length)
    if (next === text) continue
    if (write) writeFileSync(path, next)
    else errors.push(`${page}: the list of templates is not current; run node templates/spaces/check.mjs --write`)
  }
  return { count: templateFolders(dir).length, errors }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const names = args.filter((arg) => arg !== '--write')
  const unknown = names.find((name) => name.startsWith('-'))
  if (unknown || (names.length > 0 && args.includes('--write'))) {
    console.error('usage: node templates/spaces/check.mjs [template ...] | --write')
    process.exit(2)
  }
  const result = names.length === 0
    ? checkAll(SPACES_DIR, { write: args.includes('--write') })
    : { count: names.length, errors: names.flatMap((name) => checkTemplate(name.includes('/') || name.includes(sep) ? resolve(name) : join(SPACES_DIR, name)).errors) }
  for (const error of result.errors) console.error(error)
  if (result.errors.length > 0) process.exit(1)
  console.log(`${result.count} ${result.count === 1 ? 'template' : 'templates'} checked: ${names.length === 0 ? relative(process.cwd(), SPACES_DIR) || '.' : names.join(', ')}`)
}
