#!/usr/bin/env node
// Checks the links between the files of this repository: every relative link in a tracked Markdown file, and every full
// address of a file on `main` (https://github.com/mirabase/mirabase/blob/main/..., raw.githubusercontent.com), written as
// a link or as plain text, leads to a tracked file or folder, and to a heading that exists. Code is skipped, and so are
// other kinds of files. It makes no requests. check.mjs checks the pages that are published on the site more closely; this
// check also covers the READMEs, .github, examples, packages and integrations.
//
//   node scripts/docs/check-links.mjs     # from the repository root
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { decodeLink, headingIds } from './check.mjs'

const LINKS = [
  /\]\(\s*(?:<([^>\n]+)>|([^)\s]+))/gu, // [text](target), ![image](target "title")
  /^ {0,3}\[(?!\^)[^\]\n]+\]:\s+(?:<([^>\n]+)>|(\S+))/gmu, // [name]: target, but not a footnote ([^1]: text)
  /\b(?:href|src|srcset|poster)="([^"\s]+)/gu, // HTML in Markdown
]
const ON_MAIN = /^https:\/\/(?:github\.com\/mirabase\/mirabase\/(?:blob|tree|raw|edit)|raw\.githubusercontent\.com\/mirabase\/mirabase)\/(?:refs\/heads\/)?main(?:\/|$)/u

const ADDRESS = /https:\/\/[^\s<>"\]]+/gu // an address without link syntax, which GitHub turns into a link too

/** Takes off what GitHub leaves out at the end of such an address: punctuation, and a `)` that was opened before it. */
function withoutTail(address) {
  let end = address
  for (;;) {
    const unopened = end.endsWith(')') && end.split(')').length > end.split('(').length
    if (!unopened && !/[?!.,:;*_~']$/u.test(end)) return end
    end = end.slice(0, -1)
  }
}

/** Blanks the code in Markdown text and keeps its line breaks, so that an example in a code block is not taken for a link. */
function withoutCode(text) {
  let fence = null
  const lines = text.split('\n').map((line) => {
    const mark = /^[\s>]*(`{3,}|~{3,})(.*)$/u.exec(line)
    if (fence !== null) {
      if (mark && mark[1].startsWith(fence) && mark[2].trim() === '') fence = null
      return ''
    }
    if (mark && !mark[2].includes('`')) { fence = mark[1]; return '' }
    return line
  })
  return lines.join('\n').replace(/(?<!`)(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/gu, '')
}

/**
 * The links of a Markdown text as `{ target, line }`, in the order of the file. Of the addresses that are written without
 * link syntax or as `<address>`, only those of a file on `main` are listed.
 */
export function markdownLinks(text) {
  const plain = withoutCode(text)
  const found = []
  let rest = plain
  for (const pattern of LINKS) {
    for (const match of plain.matchAll(pattern)) {
      const target = match[1] ?? match[2]
      const at = match.index + match[0].lastIndexOf(target)
      found.push({ target, at })
      rest = rest.slice(0, at) + ' '.repeat(target.length) + rest.slice(at + target.length)
    }
  }
  for (const match of rest.matchAll(ADDRESS)) {
    const target = withoutTail(match[0])
    if (ON_MAIN.test(target)) found.push({ target, at: match.index })
  }
  return found.sort((a, b) => a.at - b.at).map(({ target, at }) => ({ target, line: plain.slice(0, at).split('\n').length }))
}

/**
 * Checks the Markdown files among `files` (paths from the repository root, with `/`). `read` returns the text of one.
 * Returns `{ checked, errors }`: the number of links that point into the repository, and a message for each broken one.
 */
export function checkLinks(files, read) {
  const known = new Set(['.', ...files])
  for (const file of files) for (let folder = posix.dirname(file); folder !== '.'; folder = posix.dirname(folder)) known.add(folder)
  const ids = new Map()
  const idsOf = (file) => {
    if (!ids.has(file)) ids.set(file, headingIds(read(file)))
    return ids.get(file)
  }
  const errors = []
  let checked = 0
  for (const file of files) {
    if (!file.endsWith('.md')) continue
    for (const { target, line } of markdownLinks(read(file))) {
      const onMain = ON_MAIN.exec(target)
      if (!onMain && /^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(target)) continue
      checked += 1
      const [address, fragment] = (onMain ? `/${target.slice(onMain[0].length)}` : target).split('#', 2)
      const path = decodeLink(address.split('?', 1)[0])
      const base = path.startsWith('/') ? '.' : posix.dirname(file)
      const linked = path === '' ? file : posix.join(base, path).replace(/(?<=.)\/$/u, '')
      if (!known.has(linked)) errors.push(`${file}:${line}: links to ${target}, but the repository has no ${linked}`)
      else if (fragment && linked.endsWith('.md') && !idsOf(linked).has(decodeLink(fragment))) {
        errors.push(`${file}:${line}: links to ${target}, but ${linked} has no heading with that id`)
      }
    }
  }
  return { checked, errors }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const listed = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0')
  const files = listed.filter((file) => file !== '' && existsSync(file))
  const { checked, errors } = checkLinks(files, (file) => readFileSync(file, 'utf8'))
  for (const error of errors) console.error(error)
  if (errors.length > 0) process.exit(1)
  console.log(`${checked} links between files of this repository: all lead to a file and a heading that exist.`)
}
