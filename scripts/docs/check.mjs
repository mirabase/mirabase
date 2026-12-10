#!/usr/bin/env node
// Checks the documentation pages that are also published on mirabase.io (those with `site:` in their front matter):
// each parses in the page format, has a Chinese version with the same structure, and links only to files and
// headings that exist. Run it after editing a page under docs/:
//
//   node scripts/docs/check.mjs            # from the repository root
//   node scripts/docs/check.mjs --list     # also print the pages and their addresses on the site
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { githubSlug, inheritHeadingIds, LANGUAGE_FOLDERS, pageLinks, pageShape, parseDocsSource, splitFrontMatter } from './docs-source.mjs'

const SITE_DOCS = /^https:\/\/mirabase\.io(?:\/zh)?\/developers(?:\/|$)/u

/** The ids GitHub gives the headings of any Markdown file, explicit `<a id>` anchors included. */
function headingIds(text) {
  const ids = new Set()
  const seen = new Map()
  let fence = null
  for (const line of text.split('\n')) {
    const mark = /^(`{3,}|~{3,})/u.exec(line)
    if (mark) { fence = fence === null ? mark[1] : line.trim() === fence ? null : fence; continue }
    if (fence !== null) continue
    for (const anchor of line.matchAll(/<a (?:id|name)="([^"]+)">/gu)) ids.add(anchor[1])
    const heading = /^#{1,6}\s+(.+?)\s*$/u.exec(line)
    if (!heading) continue
    const slug = githubSlug(heading[1])
    const count = seen.get(slug) ?? 0
    seen.set(slug, count + 1)
    ids.add(count === 0 ? slug : `${slug}-${count}`)
  }
  return ids
}

/**
 * Checks every published page under `docsDir`. Returns `{ pages, errors }`: `pages` lists
 * `{ site, file, languages: { en, zh } }` with the parsed pages, `errors` is a list of messages (empty when all is well).
 * `alsoIn` lists other copies of the repository root where a linked file may live instead (the repository this one
 * is exported from keeps some pages elsewhere).
 */
export function checkDocs(docsDir, { alsoIn = [] } = {}) {
  const errors = []
  const pages = []
  const root = dirname(docsDir)
  const name = (path) => relative(root, path)
  const read = (path) => readFileSync(path, 'utf8')
  const parse = (path) => {
    try { return parseDocsSource(read(path), name(path)) } catch (error) { errors.push(error.message); return null }
  }
  const ids = new Map()
  const idsOf = (path) => {
    if (!ids.has(path)) ids.set(path, headingIds(read(path)))
    return ids.get(path)
  }

  const sites = new Map()
  for (const file of readdirSync(docsDir).filter((entry) => entry.endsWith('.md')).sort()) {
    const path = join(docsDir, file)
    let published
    try { published = splitFrontMatter(read(path), name(path)).data.site !== undefined } catch (error) { errors.push(error.message); continue }
    if (!published) continue
    const languages = {}
    for (const [language, folder] of Object.entries(LANGUAGE_FOLDERS)) {
      const source = join(docsDir, folder, file)
      if (!existsSync(source)) { errors.push(`${name(source)}: missing; every page published on the site has a ${language} version`); continue }
      const page = parse(source)
      if (!page) continue
      if (page.site === undefined) { errors.push(`${name(source)}: the front matter needs the same \`site\` as ${name(path)}`); continue }
      languages[language] = { path: source, page }
    }
    const english = languages.en?.page
    if (!english) continue
    if (sites.has(english.site)) errors.push(`${name(path)}: \`site: ${english.site}\` is already taken by ${sites.get(english.site)}`)
    sites.set(english.site, name(path))
    for (const [language, version] of Object.entries(languages)) {
      if (language === 'en') continue
      if (version.page.site !== english.site) errors.push(`${name(version.path)}: \`site\` is ${version.page.site}, the English page says ${english.site}`)
      const [expected, actual] = [pageShape(english.blocks), pageShape(version.page.blocks)]
      const at = expected.findIndex((shape, index) => shape !== actual[index])
      if (at !== -1 || actual.length !== expected.length) {
        const index = at === -1 ? Math.min(expected.length, actual.length) : at
        errors.push(`${name(version.path)}: block ${index + 1} differs from the English page: expected ${expected[index] ?? 'the end of the page'}, found ${actual[index] ?? 'the end of the page'}`)
        continue
      }
      for (const heading of inheritHeadingIds(version.page.blocks, english.blocks)) {
        errors.push(`${name(version.path)}: the heading "${heading.text}" has the id ${heading.id}, the English page has ${heading.expected} there`)
      }
    }
    pages.push({ site: english.site, file, languages })
  }

  for (const { languages } of pages) {
    for (const { path, page } of Object.values(languages)) {
      for (const target of pageLinks(page.blocks)) {
        if (/^(?:https?|mailto):/u.test(target)) {
          if (/^https?:\/\/(?:[a-z0-9-]+\.)*mirabase\.dev(?:[/:]|$)/u.test(target)) errors.push(`${name(path)}: ${target} uses a retired address; write mirabase.io`)
          continue
        }
        if (SITE_DOCS.test(target)) continue
        const [file, fragment] = target.split('#', 2)
        const here = file === '' ? path : resolve(dirname(path), file)
        const linked = [here, ...alsoIn.map((other) => join(other, relative(root, here)))].find((candidate) => existsSync(candidate)) ?? here
        if (!existsSync(linked)) { errors.push(`${name(path)}: links to ${target}, which does not exist`); continue }
        if (fragment !== undefined && linked.endsWith('.md') && !idsOf(linked).has(fragment)) errors.push(`${name(path)}: links to ${target}, but ${name(linked)} has no heading with that id`)
      }
    }
  }
  return { pages, errors }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const docsDir = resolve(process.argv.find((argument, index) => index > 1 && !argument.startsWith('--')) ?? 'docs')
  const { pages, errors } = checkDocs(docsDir)
  if (process.argv.includes('--list')) for (const page of pages) console.log(`${page.site}\tdocs/${page.file}`)
  for (const error of errors) console.error(error)
  if (errors.length > 0) process.exit(1)
  console.log(`${pages.length} published page${pages.length === 1 ? '' : 's'}: format, languages and links are in order.`)
}
