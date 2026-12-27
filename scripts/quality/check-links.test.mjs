// node --test scripts/quality/*.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkLinks, markdownLinks } from '../docs/check-links.mjs'
import { checkDocs } from '../docs/check.mjs'

const check = (contents) => checkLinks(Object.keys(contents), (file) => contents[file])

test('links to files, folders and headings that exist pass', () => {
  const { checked, errors } = check({
    'README.md': [
      '[guide](docs/guide.md#set-up) [docs](docs/) [here](#top) <a id="top"></a>',
      '<a href="docs/i18n/README.de.md"><img src="docs/logo.png"></a> ![logo](docs/logo.png "Logo")',
      '[root](/docs/guide.md) [spaces](<docs/a b.md>) [encoded](docs/a%20b.md)',
      '[main](https://github.com/mirabase/mirabase/blob/main/docs/guide.md#set-up) [named]',
      '',
      '[named]: docs/guide.md',
    ].join('\n'),
    'docs/guide.md': '## Set up\n[back](../README.md)',
    'docs/a b.md': '',
    'docs/logo.png': '',
    'docs/i18n/README.de.md': '[English](../../README.md)',
  })
  assert.deepEqual(errors, [])
  assert.equal(checked, 13)
})

test('a file that moved is found in a relative link, in HTML and in a linked address on main', () => {
  const { errors } = check({
    'README.md': '[a](GOVERNANCE.md)\n<a href="README.de.md">Deutsch</a>\n\n'
      + '[this](https://github.com/mirabase/mirabase/blob/main/GOVERNANCE.md) and '
      + '[this](https://raw.githubusercontent.com/mirabase/mirabase/main/ROADMAP.md) are links',
    '.github/GOVERNANCE.md': '[b](CONTRIBUTING.md)',
    'CONTRIBUTING.md': '',
  })
  assert.deepEqual(errors, [
    'README.md:1: links to GOVERNANCE.md, but the repository has no GOVERNANCE.md',
    'README.md:2: links to README.de.md, but the repository has no README.de.md',
    'README.md:4: links to https://github.com/mirabase/mirabase/blob/main/GOVERNANCE.md, but the repository has no GOVERNANCE.md',
    'README.md:4: links to https://raw.githubusercontent.com/mirabase/mirabase/main/ROADMAP.md, but the repository has no ROADMAP.md',
    '.github/GOVERNANCE.md:1: links to CONTRIBUTING.md, but the repository has no .github/CONTRIBUTING.md',
  ])
})

test('an address on main without link syntax is checked too, without the punctuation after it', () => {
  const blob = 'https://github.com/mirabase/mirabase/blob/main'
  const { checked, errors } = check({
    'README.md': [
      `See ${blob}/docs/guide.md. (Or ${blob}/docs/guide.md#set-up), <${blob}/docs/guide.md> and **${blob}/docs/a_(b).md**`,
      `[${blob}/docs/guide.md](docs/guide.md)和${blob}/GOVERNANCE.md`,
      `<${blob}/ROADMAP.md>`,
      '[raw](https://raw.githubusercontent.com/mirabase/mirabase/refs/heads/main/ROADMAP.md)',
      `\`${blob}/gone.md\` https://example.com/?from=${blob}/gone.md https://github.com/mirabase/mirabase/blob/v0.11.8/gone.md`,
    ].join('\n'),
    'docs/guide.md': '## Set up',
    'docs/a_(b).md': '',
  })
  assert.deepEqual(errors, [
    `README.md:2: links to ${blob}/GOVERNANCE.md, but the repository has no GOVERNANCE.md`,
    `README.md:3: links to ${blob}/ROADMAP.md, but the repository has no ROADMAP.md`,
    'README.md:4: links to https://raw.githubusercontent.com/mirabase/mirabase/refs/heads/main/ROADMAP.md, but the repository has no ROADMAP.md',
  ])
  assert.equal(checked, 9)
})

test('a heading id may be percent-encoded, as a browser copies it', () => {
  const { errors } = check({ 'a.md': `## 基准评测\n[x](#${encodeURI('基准评测')}) [y](#基准评测) [z](#${encodeURI('没有')}) [w](#100%)` })
  assert.deepEqual(errors, [
    `a.md:2: links to #${encodeURI('没有')}, but a.md has no heading with that id`,
    'a.md:2: links to #100%, but a.md has no heading with that id',
  ])
})

test('check.mjs accepts a percent-encoded heading id on a published page too', () => {
  const root = mkdtempSync(join(tmpdir(), 'check-docs-'))
  try {
    const page = (target) => `---\nsite: sample\ndescription: "A sample."\n---\n\n# Sample\n\nSee [x](${target}).\n`
    mkdirSync(join(root, 'docs/zh-CN'), { recursive: true })
    writeFileSync(join(root, 'docs/zh-CN/notes.md'), '## 安装\n')
    writeFileSync(join(root, 'docs/sample.md'), page('zh-CN/notes.md#安装'))
    writeFileSync(join(root, 'docs/zh-CN/sample.md'), page(`notes.md#${encodeURI('安装')}`))
    assert.deepEqual(checkDocs(join(root, 'docs')).errors, [])
    writeFileSync(join(root, 'docs/zh-CN/sample.md'), page(`notes.md#${encodeURI('卸载')}`))
    assert.equal(checkDocs(join(root, 'docs')).errors.length, 1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a footnote is not a link, but a link inside it is', () => {
  assert.deepEqual(check({ 'a.md': 'Text[^1]\n\n[^1]: See the [changelog](gone.md).' }), {
    checked: 1,
    errors: ['a.md:3: links to gone.md, but the repository has no gone.md'],
  })
})

test('a heading that does not exist is reported, and a link out of the repository too', () => {
  assert.deepEqual(check({ 'a.md': '[x](b.md#gone) [y](../other/c.md)', 'b.md': '# Here' }).errors, [
    'a.md:1: links to b.md#gone, but b.md has no heading with that id',
    'a.md:1: links to ../other/c.md, but the repository has no ../other/c.md',
  ])
})

test('other sites, release tags and code are left alone', () => {
  const text = '[a](https://example.com/x.md) [b](https://github.com/mirabase/mirabase/blob/v0.11.8/ROADMAP.md) [c](mailto:a@example.com)\n'
    + '`[d](gone.md)` ``[e](gone.md) ` ``\n```md\n[f](gone.md)\n```\n  ~~~~\n[g](gone.md)\n~~~\n~~~~\n[`h`](here.md)'
  assert.deepEqual(markdownLinks(text).map((link) => link.target).slice(3), ['here.md'])
  assert.deepEqual(check({ 'a.md': text, 'here.md': '' }), { checked: 1, errors: [] })
})
