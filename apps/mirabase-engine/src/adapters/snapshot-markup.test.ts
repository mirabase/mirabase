import { Parser } from "htmlparser2"
import { describe, expect, test } from "vitest"

import { hardenSnapshotMarkup, localizeSnapshot } from "./snapshot.js"

/** What an HTML parser finds in `html`: every element with its attributes, and the text. */
function parsed(html: string): { readonly elements: readonly (readonly [string, Readonly<Record<string, string>>])[]; readonly text: string } {
  const elements: [string, Record<string, string>][] = []
  let text = ""
  const parser = new Parser({
    onopentag: (name, attributes) => { elements.push([name, attributes]) },
    ontext: (part) => { text += part },
  })
  parser.end(html)
  return { elements, text }
}

/** The script entry points a parser still finds: elements that load or run code, event handlers, script addresses. */
function active(html: string): readonly string[] {
  return parsed(html).elements.flatMap(([name, attributes]) => [
    ...(/^(?:script|iframe|frame|frameset|object|embed|applet|base|link)$/.test(name) ? [name] : []),
    ...(name === "meta" && attributes["http-equiv"] !== undefined ? [name] : []),
    ...Object.entries(attributes)
      .filter(([attribute, value]) => attribute.startsWith("on") || (/^(?:href|src|xlink:href)$/.test(attribute) && /^\s*javascript:/i.test(value)))
      .map(([attribute]) => `${name} ${attribute}`),
  ])
}

const PAGE = "https://example.test/page"
const failedDownload = { downloadImage: () => Promise.resolve(undefined), storeBlob: () => Promise.resolve("unused") }

async function saved(body: string, deps: Parameters<typeof localizeSnapshot>[2] = failedDownload): Promise<string> {
  return (await localizeSnapshot(`<html><head></head><body>${body}</body></html>`, PAGE, deps)).html
}

const image = (html: string): Readonly<Record<string, string>> | undefined => parsed(html).elements.find(([name]) => name === "img")?.[1]

describe("image addresses in a saved page", () => {
  test.each(["$&", "$`", "$'", "$1", "$$", "$<x>"])("an address with %s is kept as it is", async (pattern) => {
    const address = `https://cdn.example.test/a.png?price=5${encodeURI(pattern).replace(/%60/g, "`")}`
    const html = await saved(`<img alt="A" src="${address}"><p>after</p>`)
    expect(image(html)).toEqual({ alt: "A", src: new URL(address).toString() })
    expect(parsed(html).text).toContain("after")
  })

  test("an address cannot add an attribute: replacement patterns, a quote in it, a quote in the downloaded type", async () => {
    const pages = [
      await saved('<img alt="A" src="https://cdn.example.test/a.png?5$&/onerror=run()//">'),
      await saved('<img alt="A" data-src="https://cdn.example.test/a.png?5$&/onerror=run()//">'),
      await saved(`<img alt="A" src='/v1/blobs/x" onerror="run()'>`),
      await saved(`<img alt="A" src='x:a" onerror="run()'>`),
      await saved(`<a href=' x:a" onclick="run()'>A</a>`),
      await saved('<img alt="A" src="https://cdn.example.test/a.png">', {
        downloadImage: () => Promise.resolve({ bytes: new Uint8Array([1]), mime: 'image/png" onerror="run()' }),
        storeBlob: (_bytes, mime) => Promise.resolve(`data:${mime};base64,AQ==`),
      }),
    ]
    for (const html of pages) expect(active(html), html).toEqual([])
  })
})

describe("script entry points in a saved page", () => {
  test.each([
    ["a slash before the attribute", "<svg/onload=run()>"],
    ["a slash before the attribute of an image", "<img/onerror=run() src=x>"],
    ["no space after a quoted value", '<img src="x"onerror=run()>'],
    ["no space after a single-quoted value", "<img src='x'onerror='run()'class=a>"],
    ["`>` inside an earlier value", '<img alt="a > b" onerror="run()" src="x">'],
    ["`>` inside an earlier single-quoted value", "<a title='a > b' onclick='run()' href='x'>a</a>"],
    ["a tag inside an attribute name", "<a <img/onerror=run() src=x>"],
    ["a tag that starts inside a tag name", "<a<img onerror=run() src=x>"],
    ["an unclosed quote before it", '<a title="open><img src=x onerror=run()>'],
    ["an attribute name with a quote", "<img x'y=1 alt='>' onerror=run() src=x>"],
    ["a script address after a value that looks like one", '<a title="src=" href="javascript:run()">a</a>'],
    ["a script address after `>` in a value", '<a title="a > b" href="javascript:run()">a</a>'],
    ["an element name left by removing another", "<scr<script>ipt>run()</scr</script>ipt>"],
    ["a tag left by removing another", "<<script>img src=x onerror=run()>"],
    ["a script tag left by removing another", "<<script>script src=//example.test/x.js>"],
    ["a quote that a comment leaves open", '<!-- <a title=" --><img src=x onerror=run()>'],
    ["a comment that raw text ends", "<style><!--</style><img src=x onerror=run()><!-- -->"],
    ["raw text that ends inside a value", '<style><a title="</style><img src=x onerror=run()>"></style>'],
    ["style in a drawing, which is not raw text", "<svg><style><img src=x onerror=run()></style></svg>"],
    ["a refresh written with a reference", '<meta http-equiv="&#114;efresh" content="0;url=https://example.test/x">'],
  ])("%s", async (_name, markup) => {
    expect(active(hardenSnapshotMarkup(markup))).toEqual([])
    expect(active(await saved(markup))).toEqual([])
  })
})

describe("what the page shows is kept", () => {
  test("markup without a script entry point is unchanged", () => {
    const page = [
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>5 < 6 & more</title>',
      "<style>@media (width < 600px) { a > b { color: red } } p { background: url(\"data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg'><path d='M0'/></svg>\") }</style></head>",
      "<body><!-- it's <b>a</b> note --><p>I <3 this: a < b, on = off, onclick = \"x\"</p>",
      `<img src='a.png' alt="it's"/><br/><a href=x/ title=one>link</a><input disabled value=">">`.replace('">"', '"&gt;"'),
      "<pre>&lt;img onerror=\"run()\"&gt;</pre></body></html>",
    ].join("\n")
    expect(hardenSnapshotMarkup(page)).toBe(page)
  })

  test("only the attribute is removed, and the ones around it keep their values", () => {
    expect(hardenSnapshotMarkup('<img src="a.png" onerror="run()" alt="A">')).toBe('<img src="a.png" alt="A">')
    expect(hardenSnapshotMarkup('<svg onload="run()"class="y"></svg>')).toBe('<svg class="y"></svg>')
    expect(parsed(hardenSnapshotMarkup('<a href=x onclick="run()"/title=one>a</a><img src=x onerror="run()"/>')).elements)
      .toEqual([["a", { href: "x", title: "one" }], ["img", { src: "x" }]])
    expect(parsed(hardenSnapshotMarkup('<p title="a > b < c" onclick="run()">text</p>')).elements).toEqual([["p", { title: "a > b < c" }]])
  })

  test("text after a quote that is never closed, or left open in a comment, stays readable", () => {
    expect(parsed(hardenSnapshotMarkup('<p>one</p><a title="open>two</a><p>three</p>')).text).toContain("three")
    expect(parsed(hardenSnapshotMarkup('<!-- <a title="open> --><p>shown</p><p title="x">too</p>')).text).toBe("showntoo")
  })

  test("a `<` in a title, a text field or a style sheet does not take in the page after it", () => {
    const rest = '<p title="x">one</p><p>two</p>'
    const page = parsed(hardenSnapshotMarkup(`<title>if a<b then "c</title>${rest}`))
    expect(page.text).toBe('if a<b then "conetwo')
    expect(page.elements).toEqual([["title", {}], ["p", { title: "x" }], ["p", {}]])
    expect(hardenSnapshotMarkup(`<textarea>a<b "c</textarea>${rest}`)).toBe(`<textarea>a&lt;b "c</textarea>${rest}`)
    // White space around `<` changes nothing in a style sheet; `&lt;` would break the rule.
    expect(hardenSnapshotMarkup(`<style>@media (400px<width) { .a { color: red } }</style>${rest}`))
      .toBe(`<style>@media (400px< width) { .a { color: red } }</style>${rest}`)
    expect(hardenSnapshotMarkup(`<style>/* it's <a href="x */</style>${rest}`)).toBe(`<style>/* it's < a href="x */</style>${rest}`)
  })

  test("a page cut off in the middle of a tag is unchanged", () => {
    for (const page of ['<p>text</p><img src="a', "<p>text</p><", "<p>text</p><!-- open", "a < b"]) expect(hardenSnapshotMarkup(page)).toBe(page)
  })
})

test("an element is removed with its content up to the nearest closing tag, and an unclosed one loses its tag", () => {
  expect(hardenSnapshotMarkup("<p>a</p><SCRIPT src=x>1<script>2</script >b<iframe>c</iframe><p>d</p>")).toBe("<p>a</p>b<p>d</p>")
  expect(hardenSnapshotMarkup("<p>a</p><script>1</script>b<script>c")).toBe("<p>a</p>bc")
})

test("cleaning is linear on tags, quotes and comments that never end", () => {
  const started = performance.now()
  for (const part of ["<a ", "<a", "<a x=\"", "<a/b=", "<a x='\"", "<!--", "<!-- <a ", "<", "</", "<a =", "<a x=\"1\"", "<!x ", "<script>", "<iframe ", "<style>"]) {
    hardenSnapshotMarkup(`${part.repeat(200_000)}x=">`)
    hardenSnapshotMarkup(`${part.repeat(200_000)}>`)
  }
  expect(performance.now() - started).toBeLessThan(5_000)
})
