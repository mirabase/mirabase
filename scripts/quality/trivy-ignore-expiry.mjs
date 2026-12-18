#!/usr/bin/env node
// Checks the temporary exceptions to the image vulnerability gate: the Trivy ignore files in .github/trivy/ and the
// `trivy_ignorefile` matrix entries of the workflows that pass them to `trivy image --ignorefile`.
//
//   node scripts/quality/trivy-ignore-expiry.mjs
//
// Fails when
// - an entry has no `expired_at` (an exception without an end date never re-arms the gate), no `statement`, or no
//   `purls`, or a purl without an exact version (it would ignore the CVE in every revision of the package);
// - an entry's `expired_at` is today or earlier (UTC). Trivy stops applying an entry once `expired_at` has passed, so the
//   gate re-arms by itself; this check makes the stale file visible, so that it and its matrix entries are removed;
// - a workflow names an ignore file that does not exist (Trivy silently ignores a missing ignore file), an ignore file
//   is named by no workflow, or a `trivy_ignorefile` is set on a matrix entry that is not arm64.
//
// The ignore files use a small subset of YAML (Trivy's format, written by hand), so this reads them line by line rather
// than depend on a YAML parser.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/u

/** The `- id:` entries of an ignore file, each with its line number, `expired_at`, `statement` and `purls`. */
export function ignoreEntries(text) {
  const entries = []
  let current
  let inPurls = false
  text.split('\n').forEach((raw, index) => {
    const line = raw.replace(/\s+#.*$/u, '').trimEnd()
    if (line.trim() === '' || line.trim().startsWith('#')) return
    const id = /^\s*-\s+id:\s*(\S+)$/u.exec(line)
    if (id !== null) {
      current = { id: id[1], line: index + 1, purls: [] }
      entries.push(current)
      inPurls = false
      return
    }
    if (current === undefined) return
    const field = /^\s+([a-z_]+):\s*(.*)$/u.exec(line)
    if (field !== null) {
      inPurls = field[1] === 'purls'
      if (!inPurls) current[field[1]] = field[2].replace(/^["']|["']$/gu, '')
      return
    }
    const item = /^\s+-\s+(.+)$/u.exec(line)
    if (item !== null && inPurls) current.purls.push(item[1].replace(/^["']|["']$/gu, ''))
  })
  return entries
}

/** Returns one message per problem in an ignore file; `today` is a YYYY-MM-DD date in UTC. */
export function ignoreFileProblems(text, name, today) {
  const entries = ignoreEntries(text)
  if (entries.length === 0) return [`${name}: no entries; delete the file and its trivy_ignorefile matrix entries`]
  return entries.flatMap((entry) => {
    const at = `${name}:${entry.line}: ${entry.id}`
    const problems = []
    if (entry.expired_at === undefined) problems.push(`${at} has no expired_at; every exception needs an end date`)
    else if (!DATE.test(entry.expired_at)) problems.push(`${at}: expired_at ${entry.expired_at} is not YYYY-MM-DD`)
    else if (entry.expired_at <= today)
      problems.push(`${at} expired on ${entry.expired_at}; Trivy no longer applies it. Remove the entry (and the file and its trivy_ignorefile matrix entries once it is empty), or get a new approval and date`)
    if (!entry.statement) problems.push(`${at} has no statement saying why and who accepted it`)
    if (entry.purls.length === 0) problems.push(`${at} has no purls; it would ignore the CVE in every package`)
    for (const purl of entry.purls) {
      if (!/^pkg:[a-z]+\/[^@?]+@[^?]+/u.test(purl)) problems.push(`${at}: purl ${purl} has no exact version`)
    }
    return problems
  })
}

/**
 * Returns one message per problem in the workflows' `trivy_ignorefile` matrix entries. `workflows` maps a file name to
 * its text; `ignoreFiles` lists the repository-relative paths of the ignore files; `exists` tells whether a path exists.
 */
export function workflowProblems(workflows, ignoreFiles, exists) {
  const problems = []
  const named = new Set()
  for (const [name, text] of Object.entries(workflows)) {
    const lines = text.split('\n')
    lines.forEach((line, index) => {
      const match = /^\s*trivy_ignorefile:\s*(\S+)\s*$/u.exec(line)
      if (match === null) return
      const path = match[1].replace(/^["']|["']$/gu, '')
      named.add(path)
      const at = `${name}:${index + 1}`
      if (!exists(path)) problems.push(`${at}: trivy_ignorefile ${path} does not exist (Trivy would silently ignore it); remove the entry`)
      // The matrix entry this line belongs to starts at the nearest `- arch:` or `- platform:` above it.
      const start = lines.slice(0, index).findLastIndex((above) => /^\s*-\s+(arch|platform):/u.test(above))
      if (start < 0 || !/arm64\s*$/u.test(lines[start])) problems.push(`${at}: trivy_ignorefile is set on a matrix entry that is not arm64`)
    })
  }
  for (const file of ignoreFiles) {
    if (!named.has(file)) problems.push(`${file}: no workflow passes this ignore file; delete it`)
  }
  return problems
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const ignoreDir = join(root, '.github/trivy')
  const ignoreFiles = existsSync(ignoreDir)
    ? readdirSync(ignoreDir).filter((file) => /\.ya?ml$/u.test(file)).map((file) => `.github/trivy/${file}`)
    : []
  const workflowDir = join(root, '.github/workflows')
  const workflows = Object.fromEntries(
    readdirSync(workflowDir)
      .filter((file) => /\.ya?ml$/u.test(file))
      .map((file) => [relative(root, join(workflowDir, file)), readFileSync(join(workflowDir, file), 'utf8')]),
  )
  const today = new Date().toISOString().slice(0, 10)
  const problems = [
    ...ignoreFiles.flatMap((file) => ignoreFileProblems(readFileSync(join(root, file), 'utf8'), file, today)),
    ...workflowProblems(workflows, ignoreFiles, (path) => existsSync(join(root, path))),
  ]
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem)
    process.exit(1)
  }
  const count = ignoreFiles.reduce((sum, file) => sum + ignoreEntries(readFileSync(join(root, file), 'utf8')).length, 0)
  console.log(`trivy ignore files: ${ignoreFiles.length} file(s), ${count} entr${count === 1 ? 'y' : 'ies'}, none expired`)
}
