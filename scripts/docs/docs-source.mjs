// The source format of the documentation pages that are also published on mirabase.io.
//
// A page is a Markdown file under docs/ whose front matter names its address on the site (`site: quickstart`). GitHub
// shows the file as it is; the site reads it through this parser at a pinned release and draws the same blocks with
// its own components. The format is a strict subset of GitHub Markdown plus a few HTML comments, so a page reads
// correctly in both places. Anything outside the subset is an error here instead of a surprise on the site.
// docs/contributing-docs.md describes the format for writers.
//
// This file has no dependencies and is copied next to the snapshot the site keeps, so the site always parses a page
// with the parser of the release the page came from.

/** How Mirabase runs: the two sides of a `<!-- switch:… -->` block, in the order they are written. */
export const DEPLOYMENTS = ['hosted', 'self-hosted']

/** The folder of each language's pages, relative to docs/. English is the folder itself. */
export const LANGUAGE_FOLDERS = { en: '', zh: 'zh-CN' }

export class DocsSourceError extends Error {
  constructor(file, line, message) {
    super(`${file}:${line}: ${message}`)
    this.file = file
    this.line = line
  }
}

const FENCE = /^(`{3,})\s*([^\s`]*)\s*(.*)$/u
const COMMENT = /^<!--\s*(.*?)\s*-->$/u
const ANCHOR = /^<a id="([a-z0-9][a-z0-9-]*)"><\/a>$/u
const HEADING = /^(#{1,6})\s+(.+?)\s*$/u
const LIST_ITEM = /^(-|\d+\.)\s+(.*)$/u
const ALERT = /^>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/u
const TABLE_RULE = /^\|(?:\s*:?-{3,}:?\s*\|)+$/u
const CJK = /[　-〿㐀-鿿＀-￯]/u

/** The tab a fenced block gets on the site when its fence gives no `title`. */
const LANGUAGE_TITLES = { ts: 'TypeScript', typescript: 'TypeScript', js: 'JavaScript', javascript: 'JavaScript', python: 'Python', py: 'Python' }

/** The id GitHub gives a heading: lower case, punctuation dropped, spaces as hyphens. Inline markup is not part of it. */
export function githubSlug(text) {
  return text
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M} _-]/gu, '')
    .replace(/ /gu, '-')
}

/** `key: value` lines between two `---` lines at the top of the file. Values are one line; quotes are optional. */
export function splitFrontMatter(text, file = 'page.md') {
  const lines = text.replace(/\r\n/gu, '\n').split('\n')
  if (lines[0] !== '---') return { data: {}, body: lines, offset: 0 }
  const end = lines.indexOf('---', 1)
  if (end === -1) throw new DocsSourceError(file, 1, 'the front matter is not closed with ---')
  const data = {}
  for (let index = 1; index < end; index += 1) {
    const line = lines[index]
    if (line.trim() === '') continue
    const match = /^([a-z][a-z0-9_-]*):\s*(.*)$/u.exec(line)
    if (!match) throw new DocsSourceError(file, index + 1, 'front matter lines are `key: value`')
    const raw = match[2].trim()
    data[match[1]] = /^".*"$/u.test(raw) ? JSON.parse(raw) : raw
  }
  return { data, body: lines.slice(end + 1), offset: end + 1 }
}

/** Soft-wrapped lines of one paragraph. Chinese text is joined without a space. */
function joinLines(lines) {
  return lines.reduce((text, line) => {
    if (text === '') return line
    return CJK.test(text.at(-1)) || CJK.test(line[0]) ? `${text}${line}` : `${text} ${line}`
  }, '')
}

function tableCells(line) {
  const cells = []
  let cell = ''
  const inner = line.trim().replace(/^\|/u, '').replace(/\|$/u, '')
  for (let index = 0; index < inner.length; index += 1) {
    if (inner[index] === '\\' && inner[index + 1] === '|') { cell += '|'; index += 1 } else if (inner[index] === '|') { cells.push(cell.trim()); cell = '' } else cell += inner[index]
  }
  cells.push(cell.trim())
  return cells
}

/** `label; nowrap=0,2; break=1; anchors=a,b` after `table:`: the label first, then options. */
function commentOptions(text) {
  const [label, ...rest] = text.split(';').map((part) => part.trim())
  const options = {}
  for (const part of rest) {
    const [key, value = ''] = part.split('=').map((piece) => piece.trim())
    options[key] = value.split(',').map((piece) => piece.trim()).filter((piece) => piece !== '')
  }
  return { label, options }
}

/**
 * The flow chart of a `<!-- diagram: … -->` block: lanes side by side, each read top to bottom. It is the one shape of
 * Mermaid the site draws: `flowchart TB` with one `subgraph` per lane, nodes as `id["label"]` (`:::code` marks a
 * command, an address or a variable), and every node of a row linked to every node of the next row.
 */
function parseDiagram(code, fail) {
  const lanes = []
  let lane = null
  let nodes = new Map()
  let order = []
  let edges = []
  const text = (value) => value.replace(/#quot;/gu, '"')
  const close = () => {
    // Rows follow from the links: a node's row is one below the lowest node that leads to it.
    const depth = new Map(order.map((id) => [id, 0]))
    for (let pass = 0; pass < order.length; pass += 1) for (const [from, to] of edges) depth.set(to, Math.max(depth.get(to), depth.get(from) + 1))
    const rows = []
    for (const id of order) (rows[depth.get(id)] ??= []).push(nodes.get(id))
    lanes.push({ id: lane.id, title: lane.title, tone: lanes.length === 0 ? 'primary' : 'secondary', rows: rows.filter(Boolean) })
  }
  for (const raw of code.split('\n')) {
    const line = raw.trim()
    if (line === '' || line === 'flowchart TB' || line === 'direction TB' || line.startsWith('classDef ') || line.startsWith('%%')) continue
    const subgraph = /^subgraph ([A-Za-z0-9_]+)\["(.*)"\]$/u.exec(line)
    const node = /^([A-Za-z0-9_]+)\["(.*)"\](:::code)?$/u.exec(line)
    const edge = /^([A-Za-z0-9_]+) --> ([A-Za-z0-9_]+)$/u.exec(line)
    if (subgraph) {
      if (lane) fail('a diagram lane cannot hold another lane')
      lane = { id: subgraph[1].replace(/_/gu, '-'), title: text(subgraph[2]) }
      nodes = new Map(); order = []; edges = []
    } else if (line === 'end') {
      if (!lane) fail('`end` without a lane')
      close()
      lane = null
    } else if (node && lane) {
      nodes.set(node[1], node[3] ? { label: text(node[2]), code: true } : { label: text(node[2]) })
      order.push(node[1])
    } else if (edge && lane) {
      if (!nodes.has(edge[1]) || !nodes.has(edge[2])) fail(`the link ${line} names a step outside its lane`)
      edges.push([edge[1], edge[2]])
    } else fail(`a diagram line the site cannot draw: ${line}`)
  }
  if (lane) fail('a diagram lane is not closed with `end`')
  if (lanes.length === 0) fail('a diagram needs at least one lane')
  return lanes
}

/** The same lanes as Mermaid source, in the form `parseDiagram` reads. */
export function diagramSource(lanes) {
  const id = (value) => value.replace(/-/gu, '_')
  const text = (value) => value.replace(/"/gu, '#quot;')
  const lines = ['flowchart TB']
  for (const lane of lanes) {
    lines.push(`  subgraph ${id(lane.id)}["${text(lane.title)}"]`, '    direction TB')
    const ids = lane.rows.map((row, rowIndex) => row.map((node, index) => {
      const nodeId = `${id(lane.id)}_${rowIndex}${row.length > 1 ? `_${index}` : ''}`
      lines.push(`    ${nodeId}["${text(node.label)}"]${node.code ? ':::code' : ''}`)
      return nodeId
    }))
    ids.forEach((row, rowIndex) => {
      for (const from of row) for (const to of ids[rowIndex + 1] ?? []) lines.push(`    ${from} --> ${to}`)
    })
    lines.push('  end')
  }
  lines.push('  classDef code font-family:monospace')
  return lines.join('\n')
}

function checkInline(text, fail) {
  if (/!\[[^\]]*\]\(/u.test(text.replace(/`[^`]*`/gu, ''))) fail('images are not part of the page format yet')
  if (/<(?!https?:)[a-zA-Z/][^>]*>/u.test(text.replace(/`[^`]*`/gu, ''))) fail('inline HTML is not part of the page format')
}

/**
 * Parses one page. Returns `{ site, title, description, blocks }`; `site` is undefined for a file that is not
 * published on the site (it is then not parsed further by the callers).
 */
export function parseDocsSource(text, file = 'page.md') {
  const { data, body, offset } = splitFrontMatter(text, file)
  const lines = body
  let index = 0
  const at = () => offset + index + 1
  const fail = (message, line = at()) => { throw new DocsSourceError(file, line, message) }
  const skipBlank = () => { while (index < lines.length && lines[index].trim() === '') index += 1 }

  let title
  let pending = null // an <a id>, or a `code:` / `table:` / `diagram:` comment waiting for its block

  const takePending = (kind) => {
    if (pending?.kind !== kind) return null
    const value = pending
    pending = null
    return value
  }
  const noPending = () => { if (pending) fail(`\`${pending.source}\` must be followed by its block`, pending.line) }

  function fence() {
    const open = FENCE.exec(lines[index])
    const start = at()
    const code = []
    index += 1
    while (index < lines.length && !(lines[index].startsWith(open[1]) && lines[index].trim() === open[1])) { code.push(lines[index]); index += 1 }
    if (index >= lines.length) fail('the code fence is not closed', start)
    index += 1
    const titled = /title="([^"]+)"/u.exec(open[3])
    return { language: open[2], title: titled?.[1], code: code.join('\n') }
  }
  const sample = (block) => ({ lang: block.title ?? LANGUAGE_TITLES[block.language] ?? (block.language || 'text'), code: block.code })

  function blocksUntil(stop, inSwitch) {
    const blocks = []
    for (;;) {
      skipBlank()
      if (index >= lines.length) { noPending(); return { blocks, stopped: null } }
      const line = lines[index]
      const comment = COMMENT.exec(line.trim())
      if (comment && stop(comment[1])) { noPending(); return { blocks, stopped: comment[1] } }

      if (ANCHOR.test(line.trim())) {
        noPending()
        pending = { kind: 'anchor', id: ANCHOR.exec(line.trim())[1], line: at(), source: line.trim() }
        index += 1
        continue
      }
      if (comment) {
        const [name, ...rest] = comment[1].split(':')
        const value = rest.join(':').trim()
        if (name === 'code' || name === 'table' || name === 'diagram') {
          noPending()
          pending = { kind: name, ...commentOptions(value), line: at(), source: line.trim() }
          index += 1
          continue
        }
        noPending()
        if (name === 'site' && /^[a-z][a-z0-9-]*$/u.test(value)) { blocks.push({ kind: 'slot', name: value }); index += 1; continue }
        if (name === 'switch') {
          if (inSwitch) fail('a switch cannot hold another switch')
          if (value !== DEPLOYMENTS[0]) fail(`a switch starts with <!-- switch:${DEPLOYMENTS[0]} -->`)
          const start = at()
          const variants = {}
          let current = value
          for (;;) {
            index += 1
            const part = blocksUntil((text) => text === '/switch' || text.startsWith('switch:'), true)
            if (part.stopped === null) fail('the switch is not closed with <!-- /switch -->', start)
            const [label, ...content] = part.blocks
            if (label?.kind !== 'p' || !/^\*\*[^*]+\*\*$/u.test(label.text)) fail(`the ${current} side of a switch starts with its name in bold, on a line of its own`, start)
            if (content.length === 0) fail(`the ${current} side of the switch is empty`, start)
            variants[current] = { label: label.text.slice(2, -2), blocks: content }
            if (part.stopped === '/switch') break
            current = part.stopped.slice('switch:'.length).trim()
            if (current !== DEPLOYMENTS[1] || variants[current]) fail(`after ${DEPLOYMENTS[0]}, a switch has one <!-- switch:${DEPLOYMENTS[1]} --> side`)
          }
          index += 1
          if (!variants[DEPLOYMENTS[1]]) fail(`the switch has no <!-- switch:${DEPLOYMENTS[1]} --> side`, start)
          blocks.push({ kind: 'switch', variants: DEPLOYMENTS.map((id) => ({ id, ...variants[id] })) })
          continue
        }
        fail(`an HTML comment the page format does not know: ${line.trim()}`)
      }

      const heading = HEADING.exec(line)
      if (heading) {
        const level = heading[1].length
        const anchor = takePending('anchor')
        noPending()
        if (level === 1) {
          if (title !== undefined || blocks.length > 0 || inSwitch) fail('a page has one # title, before everything else')
          title = heading[2]
        } else if (level === 2) {
          if (inSwitch) fail('a switch cannot hold a ## heading: the outline must be the same on both sides')
          blocks.push({ kind: 'h2', id: anchor?.id ?? githubSlug(heading[2]), text: heading[2], ...(anchor ? { anchor: true } : {}) })
        } else if (level === 3) {
          blocks.push({ kind: 'h3', text: heading[2], id: anchor?.id ?? githubSlug(heading[2]), ...(anchor ? { anchor: true } : {}) })
        } else fail('headings go down to ### only')
        index += 1
        continue
      }
      if (pending?.kind === 'anchor') fail('<a id> must be followed by a heading', pending.line)

      if (FENCE.test(line)) {
        const first = fence()
        const diagram = takePending('diagram')
        if (first.language === 'mermaid') {
          if (!diagram) fail('a mermaid block needs <!-- diagram: its label --> on the line before it', at() - 1)
          blocks.push({ kind: 'diagram', label: diagram.label, lanes: parseDiagram(first.code, (message) => fail(message, diagram.line)) })
          continue
        }
        if (diagram) fail('<!-- diagram: … --> must be followed by a mermaid block', diagram.line)
        const group = takePending('code')
        noPending()
        const samples = [sample(first)]
        if (group) {
          // Under `<!-- code: label -->`, the fences that follow one another are one example in several languages.
          for (;;) {
            const mark = index
            skipBlank()
            if (index < lines.length && FENCE.test(lines[index]) && !/^`{3,}\s*mermaid\b/u.test(lines[index])) samples.push(sample(fence()))
            else { index = mark; break }
          }
        }
        blocks.push({ kind: 'code', label: group?.label ?? samples[0].lang, samples })
        continue
      }

      if (line.trimStart().startsWith('|')) {
        const options = takePending('table')
        noPending()
        const start = at()
        const rows = []
        while (index < lines.length && lines[index].trimStart().startsWith('|')) { rows.push(lines[index].trim()); index += 1 }
        if (rows.length < 2 || !TABLE_RULE.test(rows[1].replace(/\s/gu, ''))) fail('a table needs a header row and a |---| row', start)
        const head = tableCells(rows[0])
        const body = rows.slice(2).map(tableCells)
        for (const row of body) if (row.length !== head.length) fail(`a table row has ${row.length} cells, the header has ${head.length}`, start)
        for (const cell of [...head, ...body.flat()]) checkInline(cell, (message) => fail(message, start))
        const numbers = (list) => list?.map(Number)
        const table = { kind: 'table', label: options?.label ?? head.join(', '), head, rows: body }
        if (options?.options.nowrap) table.nowrap = numbers(options.options.nowrap)
        if (options?.options.break) table.breakCode = numbers(options.options.break)
        if (options?.options.anchors) {
          if (options.options.anchors.length !== body.length) fail('a table with anchors needs one per row', start)
          table.anchors = options.options.anchors
        }
        blocks.push(table)
        continue
      }
      noPending()

      if (line.startsWith('>')) {
        const start = at()
        const alert = ALERT.exec(line)
        if (!alert) fail('a quote is a note: start it with > [!NOTE] or > [!WARNING]')
        index += 1
        const text = []
        while (index < lines.length && lines[index].startsWith('>')) { text.push(lines[index].replace(/^>\s?/u, '')); index += 1 }
        if (text.length === 0 || text.some((item) => item.trim() === '')) fail('a note is one paragraph', start)
        checkInline(joinLines(text), (message) => fail(message, start))
        blocks.push({ kind: 'note', tone: alert[1] === 'WARNING' || alert[1] === 'CAUTION' ? 'warning' : 'info', text: joinLines(text) })
        continue
      }

      const item = LIST_ITEM.exec(line)
      if (item) {
        const start = at()
        const ordered = item[1] !== '-'
        const items = []
        while (index < lines.length) {
          const next = LIST_ITEM.exec(lines[index])
          if (next) {
            if ((next[1] !== '-') !== ordered) fail('a list is all bullets or all numbers')
            items.push([next[2]])
          } else if (/^\s{2,}(-|\d+\.)\s/u.test(lines[index])) fail('nested lists are not part of the page format')
          else if (/^\s{2,}\S/u.test(lines[index])) items.at(-1).push(lines[index].trim())
          else break
          index += 1
        }
        const texts = items.map(joinLines)
        for (const text of texts) checkInline(text, (message) => fail(message, start))
        blocks.push({ kind: ordered ? 'ol' : 'ul', items: texts })
        continue
      }

      if (line.trimStart().startsWith('<')) fail('HTML is not part of the page format')
      const start = at()
      const text = []
      while (index < lines.length && lines[index].trim() !== '' && !FENCE.test(lines[index]) && !HEADING.test(lines[index]) && !LIST_ITEM.test(lines[index])
        && !lines[index].startsWith('>') && !lines[index].trimStart().startsWith('|') && !lines[index].trimStart().startsWith('<')) {
        text.push(lines[index].trim())
        index += 1
      }
      checkInline(joinLines(text), (message) => fail(message, start))
      blocks.push({ kind: 'p', text: joinLines(text) })
    }
  }

  if (data.site === undefined) return { site: undefined, title: undefined, description: undefined, blocks: [] }
  if (!/^[a-z][a-z0-9-]*$/u.test(data.site)) throw new DocsSourceError(file, 1, '`site` is the page\'s address on the site: lower-case letters, digits and hyphens')
  const { blocks, stopped } = blocksUntil((text) => text === '/switch' || text.startsWith('switch:self'), false)
  if (stopped !== null) fail(`\`<!-- ${stopped} -->\` without an open switch`)
  if (title === undefined) throw new DocsSourceError(file, offset + 1, 'the page has no # title')
  if (typeof data.description !== 'string' || data.description === '') throw new DocsSourceError(file, 1, 'the front matter needs a `description`')
  const ids = new Set()
  const visit = (list) => {
    for (const block of list) {
      if (block.kind === 'switch') for (const variant of block.variants) visit(variant.blocks)
      if (block.kind !== 'h2' && block.kind !== 'h3') continue
      if (block.id === '') throw new DocsSourceError(file, 1, `the heading "${block.text}" needs <a id="…"></a> on the line before it`)
      if (block.kind === 'h2' && ids.has(block.id)) throw new DocsSourceError(file, 1, `two headings share the id ${block.id}`)
      ids.add(block.id)
    }
  }
  visit(blocks)
  return { site: data.site, title, description: data.description, blocks }
}

/** The headings of a page in reading order, those inside switches included. */
export function pageHeadings(blocks) {
  return blocks.flatMap((block) => {
    if (block.kind === 'h2' || block.kind === 'h3') return [block]
    return block.kind === 'switch' ? block.variants.flatMap((variant) => pageHeadings(variant.blocks)) : []
  })
}

/**
 * A translated page takes its heading ids from the English page, heading by heading, so an address such as
 * `quickstart#search` is the same in every language. The two pages must have the same shape (`pageShape`). A translated
 * heading with its own `<a id>` must name the English id; returns the headings where it does not.
 */
export function inheritHeadingIds(translated, english) {
  const source = pageHeadings(english)
  const mismatched = []
  pageHeadings(translated).forEach((heading, index) => {
    const id = source[index]?.id
    if (id === undefined) return
    if (heading.anchor && heading.id !== id) mismatched.push({ text: heading.text, id: heading.id, expected: id })
    heading.id = id
  })
  return mismatched
}

/** What two language versions of a page must share: the blocks in order, their tabs and table sizes. */
export function pageShape(blocks) {
  return blocks.map((block) => {
    switch (block.kind) {
      case 'code': return `code[${block.samples.map((item) => item.lang).join(',')}]`
      case 'table': return `table[${block.head.length}x${block.rows.length}]`
      case 'ul': case 'ol': return `${block.kind}[${block.items.length}]`
      case 'slot': return `slot:${block.name}`
      case 'diagram': return `diagram[${block.lanes.map((lane) => lane.rows.map((row) => row.length).join('.')).join('|')}]`
      case 'switch': return `switch(${block.variants.map((variant) => pageShape(variant.blocks).join(' ')).join(' / ')})`
      default: return block.kind
    }
  })
}

/** Every link target in a page's text, with the block it is in. */
export function pageLinks(blocks) {
  const links = []
  const scan = (text) => { for (const match of text.replace(/`[^`]*`/gu, '').matchAll(/\[([^\]]+)\]\(([^)\s]+)\)/gu)) links.push(match[2]) }
  const visit = (list) => {
    for (const block of list) {
      if (block.kind === 'p' || block.kind === 'note') scan(block.text)
      else if (block.kind === 'ul' || block.kind === 'ol') block.items.forEach(scan)
      else if (block.kind === 'table') [...block.head, ...block.rows.flat()].forEach(scan)
      else if (block.kind === 'switch') for (const variant of block.variants) visit(variant.blocks)
    }
  }
  visit(blocks)
  return links
}
