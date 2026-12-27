const INTERNAL_LINK_HEAD = /\]\([ \t]*<?mirabase-citation:/iuy
const INTERNAL_LINK_URI_END = /[\s)>]/gu
const INTERNAL_LINK_CLOSE = />?[ \t]*\)/uy
const INTERNAL_URI = /<?mirabase-citation:[^\s<>)]*>?/giu
const REFERENCE_HEADING = /^ {0,3}(?:#{1,6}[ \t]+)?(?:引用|来源)(?:[ \t]*[0-9一二三四五六七八九十]+)?[ \t]*[:：]?[ \t]*/gmu
const REFERENCE_TITLE = /^(?:引用|来源)(?:[ \t]*[0-9一二三四五六七八九十]+)?(?:[ \t]*[:：]|[ \t]*$)/u

/**
 * Finds where the internal link whose text closes at `stop` ends, or -1. Links that never close share the end of their
 * URI, so that end and what follows it are looked up once and kept: calls must come with a growing `stop`.
 */
function internalLinkEnds(text: string): (stop: number) => number {
  let uriEnd = -1, linkEnd = -1
  return (stop) => {
    INTERNAL_LINK_HEAD.lastIndex = stop
    if (!INTERNAL_LINK_HEAD.test(text)) return -1
    const uri = INTERNAL_LINK_HEAD.lastIndex
    if (uri > uriEnd) {
      INTERNAL_LINK_URI_END.lastIndex = uri
      uriEnd = INTERNAL_LINK_URI_END.exec(text)?.index ?? text.length
      INTERNAL_LINK_CLOSE.lastIndex = uriEnd
      linkEnd = INTERNAL_LINK_CLOSE.test(text) ? INTERNAL_LINK_CLOSE.lastIndex : -1
    }
    return uriEnd > uri ? linkEnd : -1
  }
}

/**
 * Removes internal links shaped `[text](mirabase-citation:…)`. A single regex for the whole link is quadratic on a line
 * with unclosed `[`; this scan reads each character once.
 */
function removeInternalLinks(text: string, onFound: () => void): string {
  const linkEndFrom = internalLinkEnds(text)
  let output = "", cursor = 0
  for (let open = text.indexOf("["); open >= 0;) {
    let stop = open + 1
    while (stop < text.length && text[stop] !== "]" && text[stop] !== "\r" && text[stop] !== "\n") stop += 1
    if (stop >= text.length) break
    if (text[stop] === "]") {
      const end = linkEndFrom(stop)
      if (end >= 0) {
        output += text.slice(cursor, open)
        cursor = end
        onFound()
        open = text.indexOf("[", cursor)
        continue
      }
    }
    open = text.indexOf("[", stop + 1)
  }
  return output + text.slice(cursor)
}

/**
 * Whether the text consists only of internal citation links. Text that also holds content of its own or ordinary
 * external links still counts as evidence.
 */
export function isCitationReferenceText(text: string): boolean {
  if (/^ {0,3}(?:`{3,}|~{3,})/mu.test(text)) return false
  let found = false
  const withoutLinks = removeInternalLinks(text, () => { found = true })
    .replace(INTERNAL_URI, () => { found = true; return "" })
  const remainder = withoutLinks.replace(REFERENCE_HEADING, "")
  return found && /^[\s\p{P}\p{S}\p{N}]*$/u.test(remainder)
}

type Section = { readonly start: number; end: number; readonly level: number; readonly title: string }
type Range = { readonly start: number; readonly end: number }

/**
 * Ranges of the citation sections to exclude. Only real headings outside fences count. No chunk may span a removed
 * range, or source offsets would be wrong.
 */
export function citationSectionRanges(content: string, headings: ReadonlySet<number>): readonly Range[] {
  const sections: Section[] = []
  const stack: Section[] = []
  for (const start of headings) {
    const line = content.slice(start).split(/\r\n|\r|\n/, 1)[0] ?? ""
    // Only the opening is matched by regex: `[ \t]+(.*)$` backtracks quadratically on a long whitespace line containing
    // `\u2028`.
    const opening = /^(#{1,6})[ \t]+/u.exec(line)
    if (opening === null) continue
    const title = line.slice(opening[0].length)
    if (/[\u2028\u2029]/u.test(title)) continue
    const heading = [opening[0], opening[1], title] as const
    const level = heading[1]?.length ?? 0
    while ((stack.at(-1)?.level ?? 0) >= level) {
      const previous = stack.pop()
      if (previous !== undefined) previous.end = start
    }
    const section = { start, end: content.length, level, title: heading[2] ?? "" }
    stack.push(section)
    sections.push(section)
  }
  const omitted: Range[] = []
  for (const section of sections) {
    if (!REFERENCE_TITLE.test(section.title) || !isCitationReferenceText(content.slice(section.start, section.end))) continue
    const previous = omitted.at(-1)
    if (previous !== undefined && section.start < previous.end) continue
    omitted.push({ start: section.start, end: section.end })
  }
  return omitted
}
