// Reads the fenced code blocks of a Markdown page, also those indented under a list item.

/**
 * The fenced blocks of `markdown`, in order: `{ language, code, line, heading }`. `line` is the line of the opening
 * fence, `heading` the text of the heading above it. The indentation of the fence is taken off the code.
 */
export function codeBlocks(markdown) {
  const blocks = []
  let heading = ''
  let open = null
  for (const [index, line] of markdown.split('\n').entries()) {
    const fence = /^(\s*)(`{3,}|~{3,})\s*([\w-]*)/u.exec(line)
    if (open) {
      if (fence && fence[3] === '' && fence[2].startsWith(open.fence)) {
        blocks.push({ language: open.language, code: open.lines.join('\n'), line: open.line, heading })
        open = null
      } else open.lines.push(line.startsWith(open.indent) ? line.slice(open.indent.length) : line.trimStart())
      continue
    }
    if (fence) open = { indent: fence[1], fence: fence[2], language: fence[3], line: index + 1, lines: [] }
    else heading = /^#{1,6}\s+(.+?)\s*$/u.exec(line)?.[1] ?? heading
  }
  if (open) throw new Error(`the code block that starts on line ${open.line} is not closed`)
  return blocks
}

/** The one block under `heading` whose code contains `text`. Throws when there is none or more than one. */
export function blockWith(blocks, heading, text) {
  const found = blocks.filter((block) => block.heading === heading && block.code.includes(text))
  if (found.length !== 1) throw new Error(`"${heading}": ${found.length} code blocks contain ${JSON.stringify(text)}, expected one`)
  return found[0]
}
