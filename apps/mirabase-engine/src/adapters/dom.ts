import { PermanentProcessingError } from "@mirabase/document-parsing"
import { Parser } from "htmlparser2"
import { DOMParser, parseHTML as linkedomParseHTML } from "linkedom"

/**
 * The only place that builds a DOM from document markup (HTML pages, e-book chapters, Office and XMind XML parts). Every
 * other module goes through `parseHtml` / `parseXml` here; `adapters/extraction-isolation.test.ts` fails on a direct
 * `linkedom` import anywhere else.
 *
 * Why: building the tree is superlinear in the nesting depth. `linkedom` keeps the nodes in one linked list and its parser,
 * `htmlparser2`, keeps the open elements in an array it `unshift`s, so every element opened inside n others costs O(n).
 * Measured on: 256 KiB of `<div>` with no closers took 2.7 s to parse as HTML, a
 * 2 MiB worksheet of `<a>` took 81 s through the table path, and Readability on 8 KiB of nested `<div>` took 32 s. Real
 * documents nest a few dozen levels deep: OOXML parts under 20, web pages under 100 even with framework wrappers.
 *
 * So before the tree is built, `markupShape` reads the same markup with the same tokenizer and options `linkedom` uses
 * (`htmlparser2.Parser`, `decodeEntities`, `xmlMode` for XML, attribute names as written), counting what `linkedom` would
 * build: it nests one level on every open tag and returns to the parent on every close tag, implied or not. That makes the
 * count exact, not an estimate. It stops at the first limit it passes, so its own cost stays linear: the tokenizer's
 * open-element array never grows beyond the depth limit.
 *
 * Passing a limit throws `MarkupTooComplexError`, a permanent `unsupported_input` failure. Callers that have a cheaper
 * way to read the same text (the plain-text fallback for HTML) catch it; the rest let it fail the file.
 *
 * This is the first guard. The second is that every parser of uploaded or fetched bytes runs in an isolated worker with a
 * wall-clock and memory budget (`extraction.ts`), so a shape nobody thought of costs one failed file, not a stalled process.
 */
export const MARKUP_LIMITS = {
  html: { depth: 256, elements: 1_000_000, attributes: 1_024 },
  xml: { depth: 256, elements: 4_000_000, attributes: 1_024 },
} as const

export type MarkupKind = keyof typeof MARKUP_LIMITS
export type MarkupLimit = "depth" | "elements" | "attributes"

export class MarkupTooComplexError extends PermanentProcessingError {
  readonly limit: MarkupLimit
  constructor(kind: MarkupKind, limit: MarkupLimit) {
    const bound = MARKUP_LIMITS[kind][limit]
    const what = limit === "depth"
      ? `nests elements more than ${String(bound)} levels deep`
      : limit === "elements" ? `has more than ${String(bound)} elements` : `has an element with more than ${String(bound)} attributes`
    super(`unsupported_input: the ${kind === "html" ? "HTML" : "XML"} markup ${what}, which no real document needs`)
    this.limit = limit
  }
}

/** What `linkedom` would build from `markup`: the deepest nesting and the element count, up to the limits. */
export type MarkupShape = { readonly depth: number; readonly elements: number }

/** Throws `MarkupTooComplexError` at the first limit `markup` passes; otherwise returns its shape. Linear in `markup`. */
export function markupShape(markup: string, kind: MarkupKind): MarkupShape {
  const limits = MARKUP_LIMITS[kind]
  let depth = 0
  let deepest = 0
  let elements = 0
  let attributes = 0
  const parser = new Parser({
    onopentagname() {
      attributes = 0
      depth += 1
      elements += 1
      if (depth > limits.depth) throw new MarkupTooComplexError(kind, "depth")
      if (elements > limits.elements) throw new MarkupTooComplexError(kind, "elements")
      if (depth > deepest) deepest = depth
    },
    onattribute() {
      attributes += 1
      if (attributes > limits.attributes) throw new MarkupTooComplexError(kind, "attributes")
    },
    onclosetag() {
      depth -= 1
    },
  }, { lowerCaseAttributeNames: false, decodeEntities: true, xmlMode: kind === "xml" })
  parser.write(markup)
  parser.end()
  return { depth: deepest, elements }
}

/** `linkedom`'s `parseHTML`, after `markupShape` has passed. */
export function parseHtml(html: string): ReturnType<typeof linkedomParseHTML> {
  markupShape(html, "html")
  return linkedomParseHTML(html)
}

type Page = ReturnType<typeof linkedomParseHTML>
type PageNode = Page["document"]["childNodes"][number]

/** The tags that only frame a page. A browser ignores a second one and reads its content where it stands. */
const FRAME_TAGS = new Set(["HTML", "HEAD", "BODY"])
/** What a <head> holds. None of it is text of the page, so it may also stand outside the <body>. */
const HEAD_TAGS = new Set(["TITLE", "META", "LINK", "BASE", "STYLE", "SCRIPT", "NOSCRIPT", "TEMPLATE"])

const tagOf = (node: PageNode): string | undefined => node.nodeType === 1 ? (node as Element).tagName.toUpperCase() : undefined

/** An element or text that a browser puts into the <body>. */
function isBodyContent(node: PageNode): boolean {
  const tag = tagOf(node)
  return tag === undefined ? node.nodeType === 3 && (node.textContent ?? "").trim() !== "" : !HEAD_TAGS.has(tag)
}

/** Whether the markup has <html>, an optional <head> and one <body> in order, and nothing to read outside the <body>. */
function isFramed(document: Page["document"]): boolean {
  const contentOf = (parent: Page["document"] | Element): readonly PageNode[] => [...parent.childNodes].filter(isBodyContent)
  const root = document.documentElement
  if (root === null || contentOf(document).length !== 1 || tagOf(root) !== "HTML") return false
  const inside = contentOf(root)
  const head = inside.length === 2 && tagOf(inside[0]!) === "HEAD" ? inside[0] as Element : undefined
  return inside.length === (head === undefined ? 1 : 2) && tagOf(inside.at(-1)!) === "BODY" && (head === undefined || contentOf(head).length === 0)
}

/**
 * `parseHtml` with the <html>, <head> and <body> that a browser adds. HTML may leave these tags out, and mail and
 * generated files often do. `linkedom` builds only the tags the markup has, so text could stand outside the <body>, or
 * inside a <head> that was never closed, where no reader of the page looks for it.
 *
 * A page that has them in order is returned as parsed. Otherwise everything is moved into one <body> in the order of the
 * markup, except what belongs into the <head>. Where a framing tag stood between two texts, a line break takes its place.
 * A <noframes> note is removed from every page: no browser shows it.
 */
export function parsePage(html: string): Page {
  const page = parseHtml(html)
  const { document } = page
  for (const note of document.querySelectorAll("noframes")) note.remove()
  if (isFramed(document)) return page

  const frames = new Map<string, Element>()
  const nodes: { readonly node: PageNode; readonly inHead: boolean }[] = []
  const collect = (parent: Page["document"] | Element, inHead: boolean): void => {
    for (const node of parent.childNodes) {
      const tag = tagOf(node)
      if (tag === undefined || !FRAME_TAGS.has(tag)) {
        if (node.nodeType !== document.DOCUMENT_TYPE_NODE) nodes.push({ node, inHead })
        continue
      }
      if (!frames.has(tag)) frames.set(tag, node as Element)
      nodes.push({ node: document.createTextNode("\n"), inHead })
      collect(node as Element, tag === "HEAD")
      nodes.push({ node: document.createTextNode("\n"), inHead })
    }
  }
  collect(document, false)

  // The tokenizer ends a DOCTYPE at the first ">". What follows of an internal DTD subset, up to "]>", is not text.
  if (document.doctype !== null) {
    const first = nodes.findIndex(({ node }) => node.nodeType === 1)
    const subset = nodes.slice(0, Math.max(first, 0)).findLastIndex(({ node }) => /\]\s*>\s*$/u.test(node.textContent ?? ""))
    nodes.splice(0, subset + 1)
  }

  const [root, head, body] = ["html", "head", "body"].map((name) => frames.get(name.toUpperCase()) ?? document.createElement(name)) as [Element, Element, Element]
  for (const node of [...document.childNodes]) if (node.nodeType !== document.DOCUMENT_TYPE_NODE) node.remove()
  for (const frame of [root, head, body]) frame.replaceChildren()
  document.append(root)
  root.append(head, body)
  let started = false
  for (const { node, inHead } of nodes) {
    const content = isBodyContent(node)
    started ||= content
    const tag = tagOf(node)
    const target = !content && tag !== undefined && (inHead || !started) ? head : body
    target.append(node)
  }
  return page
}

/** An XML document from `linkedom`'s `DOMParser`, after `markupShape` has passed. DTDs and entities are the caller's to refuse. */
export function parseXml(xml: string): ReturnType<DOMParser["parseFromString"]> {
  markupShape(xml, "xml")
  return new DOMParser().parseFromString(xml, "text/xml")
}
