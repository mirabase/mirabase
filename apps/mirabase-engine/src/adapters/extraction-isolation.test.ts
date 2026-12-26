import { execFile } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { constants, deflateRawSync, deflateSync } from "node:zlib"

import { runInTenantScope } from "@mirabase/database"
import { PermanentProcessingError } from "@mirabase/document-parsing"
import { zipSync } from "fflate"
import { afterAll, afterEach, describe, expect, test, vi } from "vitest"

import { runWithFields } from "../observability/context.js"
import { captureLogs } from "../observability/logger.js"
import { MARKUP_LIMITS, MarkupTooComplexError, markupShape, parseHtml } from "./dom.js"
import { extractArticle } from "./extract-article.js"
import { ExtractionBusyError, ExtractionMemoryError, ExtractionPool, ExtractionTimeoutError, SMALL_INPUT_BYTES, extractionBudgetMs, extractionBufferBudgetBytes, heapCeilingMb, type WorkerFactory } from "./extraction-pool.js"
import { configureExtraction, extractionLimitsFromEnv, extractionPool, isolatedArticle, isolatedPdfTextExtractor, isolatedTextFile, runExtraction } from "./extraction.js"
import { classifyFile, parseHtmlFile, parseOfficeFile, parseOfficeFileIsolated } from "./parsers.js"
import { fileParserRegistry } from "./registry/file-parsers.js"
import { forgetLoadedPluginsForTest, loadProviderPlugins, registerProviderPlugin } from "./registry/plugins.js"
import { isMainThread, threadId, Worker } from "node:worker_threads"

// All code that parses untrusted bytes runs in an isolated thread with time and memory limits (`extraction.ts`), and
// nesting is measured before a DOM is built (`dom.ts`). These tests pin three things: pathological inputs finish in
// milliseconds; a timeout, out-of-memory or cancel in the pool drops only that job and leaves the main event loop
// unaffected; and nothing in the pipeline calls a parser without isolation.

const encoder = new TextEncoder()
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
const nested = (kib: number, unit = "<a>"): string => unit.repeat(Math.floor(kib * 1024 / unit.length))
const workbook = (sheet: string): Uint8Array => zipSync({
  "[Content_Types].xml": encoder.encode("<Types/>"),
  "xl/workbook.xml": encoder.encode('<workbook><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>'),
  "xl/_rels/workbook.xml.rels": encoder.encode('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
  "xl/worksheets/sheet1.xml": encoder.encode(sheet),
}, { level: 9 })

type PdfStream = { readonly dictionary: string; readonly data: Uint8Array }
/** A one-page PDF with this content stream and, optionally, one image. */
function pdfFile(content: PdfStream, image?: PdfStream): Buffer {
  const parts: Buffer[] = [Buffer.from("%PDF-1.7\n")]
  const offsets: number[] = []
  let length = 9
  const add = (...chunks: (string | Uint8Array)[]): void => {
    for (const chunk of chunks) {
      parts.push(Buffer.from(chunk as string))
      length += parts.at(-1)?.length ?? 0
    }
  }
  const object = (...body: (string | Uint8Array)[]): void => {
    offsets.push(length)
    add(`${String(offsets.length)} 0 obj\n`, ...body, "\nendobj\n")
  }
  const stream = ({ dictionary, data }: PdfStream): void => { object(`<<${dictionary}/Length ${String(data.length)}>>stream\n`, data, "\nendstream") }
  object("<</Type/Catalog/Pages 2 0 R>>")
  object("<</Type/Pages/Kids[3 0 R]/Count 1>>")
  object(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 5 0 R/Resources<</Font<</F 4 0 R>>${image === undefined ? "" : "/XObject<</I 6 0 R>>"}>>>>`)
  object("<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>")
  stream(content)
  if (image !== undefined) stream(image)
  const xref = length
  add(`xref\n0 ${String(offsets.length + 1)}\n0000000000 65535 f \n`, ...offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`),
    `trailer<</Size ${String(offsets.length + 1)}/Root 1 0 R>>\nstartxref\n${String(xref)}\n%%EOF`)
  return Buffer.concat(parts)
}
const PDF_TEXT = "BT /F 12 Tf 40 700 Td (quarterly report) Tj ET"

/** Runs `work` while sampling the main thread's event loop every 5 ms; returns the result and the worst gap seen. */
async function withLoopLag<T>(work: () => Promise<T>): Promise<{ readonly value: T | undefined; readonly error: unknown; readonly lagMs: number; readonly elapsedMs: number }> {
  let last = performance.now()
  let worst = 0
  const timer = setInterval(() => {
    const now = performance.now()
    worst = Math.max(worst, now - last - 5)
    last = now
  }, 5)
  const started = performance.now()
  try {
    const value = await work()
    return { value, error: undefined, lagMs: worst, elapsedMs: performance.now() - started }
  } catch (error) {
    return { value: undefined, error, lagMs: worst, elapsedMs: performance.now() - started }
  } finally {
    clearInterval(timer)
  }
}

afterAll(async () => { await configureExtraction(undefined) })

describe("pathological nesting inputs", () => {
  test("2 MiB of nested <a> in a worksheet (a 2.7 KB upload) is rejected at once as unsupported_input", async () => {
    const poisoned = workbook(`<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>x</t></is></c></row></sheetData>${nested(2048)}`)
    expect(poisoned.byteLength).toBeLessThan(4096)
    for (const parse of [parseOfficeFile, parseOfficeFileIsolated]) {
      const started = performance.now()
      await expect(parse({ filename: "a.xlsx", mime: XLSX, bytes: poisoned })).rejects.toThrow(/^unsupported_input: .*more than 256 levels deep/u)
      expect(performance.now() - started).toBeLessThan(2_000)
    }
  })

  test("2 MiB of nested <sheets> in workbook.xml is rejected at once too", async () => {
    const poisoned = zipSync({
      "[Content_Types].xml": encoder.encode("<Types/>"),
      "xl/workbook.xml": encoder.encode(`<workbook>${nested(2048, "<sheets>")}`),
      "xl/_rels/workbook.xml.rels": encoder.encode("<Relationships/>"),
      "xl/worksheets/sheet1.xml": encoder.encode("<worksheet><sheetData/></worksheet>"),
    }, { level: 9 })
    const started = performance.now()
    await expect(parseOfficeFileIsolated({ filename: "a.xlsx", mime: XLSX, bytes: poisoned })).rejects.toBeInstanceOf(PermanentProcessingError)
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  test("8 KiB of nested <div> skips Readability, and the HTML file falls back to linear tag stripping with its text intact", async () => {
    for (const kib of [2, 4, 8, 64]) {
      const html = `<html><head><title>t</title></head><body>${nested(kib, "<div>")}hello</body></html>`
      let started = performance.now()
      expect(extractArticle(html, "https://example.com/")).toBeUndefined()
      expect(performance.now() - started).toBeLessThan(500)
      started = performance.now()
      const file = { filename: "a.html", mime: "text/html", bytes: encoder.encode(html) }
      const document = parseHtmlFile(file)
      expect(document.content).toBe("hello")
      expect(document.meta?.["extractor"]).toBe("html-text")
      expect(await isolatedTextFile(file)).toEqual(document)
      expect(performance.now() - started).toBeLessThan(1_000)
    }
  })

  test("normal pages and spreadsheets give identical results through the isolated thread and in-thread", async () => {
    const page = `<html><head><title>Hello</title></head><body><article>${"<p>Some sentence here, with commas, and more words to read.</p>".repeat(30)}</article></body></html>`
    expect(await isolatedArticle(page, "https://e.com/a")).toEqual(extractArticle(page, "https://e.com/a"))
    const sheet = workbook('<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>name</t></is></c><c r="B1" t="inlineStr"><is><t>n</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>a</t></is></c><c r="B2"><v>3</v></c></row></sheetData></worksheet>')
    const file = { filename: "a.xlsx", mime: XLSX, bytes: sheet }
    expect(await parseOfficeFileIsolated(file)).toEqual(await parseOfficeFile(file))
  })
})

describe("dom.ts: measures the shape linkedom would build before building it", () => {
  test("depth, element count and attribute count each have a limit, and markup over a limit builds no DOM", () => {
    expect(markupShape("<a><b/><c><d></d></c></a>", "xml")).toEqual({ depth: 3, elements: 4 })
    // Implicit closing matches linkedom: an unclosed <p> is closed by the next <p>, and <br> is a void element.
    expect(markupShape(`<body>${"<p>x".repeat(1000)}<br><br></body>`, "html").depth).toBeLessThanOrEqual(3)
    const deep = (n: number): string => `${"<div>".repeat(n)}x`
    expect(markupShape(deep(MARKUP_LIMITS.html.depth), "html").depth).toBe(MARKUP_LIMITS.html.depth)
    expect(() => markupShape(deep(MARKUP_LIMITS.html.depth + 1), "html")).toThrow(MarkupTooComplexError)
    expect(() => parseHtml(deep(MARKUP_LIMITS.html.depth + 1))).toThrow(/more than 256 levels deep/u)
    const attributes = `<a ${Array.from({ length: MARKUP_LIMITS.xml.attributes + 1 }, (_, i) => `a${String(i)}="1"`).join(" ")}/>`
    expect(() => markupShape(attributes, "xml")).toThrow(/more than 1024 attributes/u)
  })

  test("the shape is measured with the copy of htmlparser2 that linkedom builds with", () => {
    const own = createRequire(import.meta.url)
    const linkedom = createRequire(own.resolve("linkedom"))
    expect(own.resolve("htmlparser2")).toBe(linkedom.resolve("htmlparser2"))
  })

  // htmlparser2 12 closes or skips these elements; linkedom, with htmlparser2 10, nests every one of them.
  test.each(["<a>", "<h1>", "<form>", "<iframe><div>", "<noembed><div>", "<plaintext><div>", "<script/><div>"])(
    "nested %s counts as deep as linkedom builds it",
    (open) => {
      const last = open.slice(open.lastIndexOf("<"))
      expect(() => markupShape(`${open}${last.repeat(MARKUP_LIMITS.html.depth)}x`, "html")).toThrow(MarkupTooComplexError)
    },
  )

  test("measuring the shape is linear: it stops once depth exceeds the limit, so 8 MiB of nesting takes milliseconds", () => {
    const started = performance.now()
    expect(() => markupShape(nested(8 * 1024), "xml")).toThrow(MarkupTooComplexError)
    expect(() => markupShape(nested(8 * 1024, "<div>"), "html")).toThrow(MarkupTooComplexError)
    expect(performance.now() - started).toBeLessThan(200)
  })
})

describe("extraction-pool: a timeout, out-of-memory or cancel drops only that job", () => {
  afterEach(async () => { await configureExtraction(undefined) })

  test("the budget scales with input size: 20 seconds plus 1 second per MiB", () => {
    const limits = extractionLimitsFromEnv({})
    expect(extractionBudgetMs(limits, 2_700)).toBe(21_000)
    expect(extractionBudgetMs(limits, 100 * 1024 * 1024)).toBe(120_000)
    expect(() => extractionLimitsFromEnv({ MIRABASE_EXTRACTION_TIMEOUT_MS: "0" })).toThrow(/MIRABASE_EXTRACTION_TIMEOUT_MS/u)
    expect(() => extractionLimitsFromEnv({ MIRABASE_EXTRACTION_THREADS: "x" })).toThrow(/MIRABASE_EXTRACTION_THREADS/u)
  })

  test("a parse over budget is killed and fails with extraction_timeout, the event loop is never blocked, and the next job runs on a new thread", async () => {
    await configureExtraction({ threads: 1, baseBudgetMs: 150, budgetPerMiBMs: 0 })
    await extractionPool().warm()
    // Valid but heavy input: 70,000 paragraphs (3.7 MiB, within `ARTICLE_MAX_HTML_CHARS`) take Readability over a
    // second.
    const heavy = `<html><body><article>${"<p>hello world sentence here, with commas, and more.</p>".repeat(70_000)}</article></body></html>`
    const outcome = await withLoopLag(() => isolatedArticle(heavy, "https://e.com/"))
    expect(outcome.error).toBeInstanceOf(ExtractionTimeoutError)
    expect((outcome.error as Error).message).toMatch(/^extraction_timeout: /u)
    expect(outcome.elapsedMs).toBeLessThan(1_500)
    expect(outcome.lagMs).toBeLessThan(50)
    expect(await isolatedArticle("<html><body><article><p>short</p></article></body></html>", "https://e.com/")).toBeUndefined()
  })

  test("a cancel (the job's abort signal) ends the running parse at once", async () => {
    await configureExtraction({ threads: 1, baseBudgetMs: 60_000 })
    const heavy = `<html><body><article>${"<p>hello world sentence here, with commas, and more.</p>".repeat(70_000)}</article></body></html>`
    const controller = new AbortController()
    const running = runExtraction("article", [heavy, "https://e.com/"], { signal: controller.signal })
    setTimeout(() => { controller.abort(new Error("job cancelled")) }, 100)
    const started = performance.now()
    await expect(running).rejects.toThrow("job cancelled")
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  test("a thread that runs out of memory fails only its job (document_too_large) and the pool starts a new thread", async () => {
    const hog = `
      const { parentPort } = require("node:worker_threads");
      parentPort.on("message", (request) => {
        if (request.op === "hog") { const keep = []; for (;;) keep.push(new Array(1e6).fill(Math.random())) }
        parentPort.postMessage({ type: "done", id: request.id, value: "ok" });
      });
      parentPort.postMessage({ type: "ready" });`
    const spawn: WorkerFactory = (limits) => new Worker(hog, { eval: true, resourceLimits: { maxOldGenerationSizeMb: limits.memoryMb } })
    const pool = new ExtractionPool({ threads: 1, baseBudgetMs: 30_000, budgetPerMiBMs: 0, memoryMb: 32 }, spawn)
    try {
      await expect(pool.run("hog", [], { inputBytes: 0 })).rejects.toBeInstanceOf(ExtractionMemoryError)
      expect(await pool.run("echo", [], { inputBytes: 0 })).toBe("ok")
    } finally {
      await pool.close()
    }
  })

  test("the buffer budget is half the heap limit plus three copies of the input, and two threads fit the 4 GiB container", () => {
    const limits = { ...extractionLimitsFromEnv({}), threads: 2 }
    expect(extractionBufferBudgetBytes(limits, 0)).toBe(512 * 1024 * 1024)
    expect(extractionBufferBudgetBytes(limits, 100 * 1024 * 1024)).toBe(812 * 1024 * 1024)
    expect(limits.threads * (heapCeilingMb(limits) * 1024 * 1024 + extractionBufferBudgetBytes(limits, 0))).toBeLessThanOrEqual(3.5 * 1024 ** 3)
  })

  test("a small PDF that holds far more memory outside the heap than it may fails as document_too_large, and the next PDF parses on a new thread", async () => {
    // 200 MiB of blanks, compressed twice. Each fully flushed block repeats as it is, so nothing large is built here.
    const block = deflateRawSync(Buffer.alloc(1024 * 1024, " "), { finishFlush: constants.Z_FULL_FLUSH })
    const once = Buffer.concat([Buffer.from([0x78, 0x9c]), ...Array.from({ length: 200 }, () => block), Buffer.from([0x03, 0x00])])
    const bytes = pdfFile({ dictionary: "/Filter[/FlateDecode/FlateDecode]", data: deflateSync(once) })
    expect(bytes.byteLength).toBeLessThan(8 * 1024)
    await configureExtraction({ threads: 1, baseBudgetMs: 60_000, memoryMb: 128 })
    const error = await isolatedPdfTextExtractor().extract({ filename: "a.pdf", mime: "application/pdf", bytes }).catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(ExtractionMemoryError)
    expect((error as Error).message).toMatch(/^document_too_large: .* 64 MiB memory budget/u)
    const next = await isolatedPdfTextExtractor().extract({ filename: "b.pdf", mime: "application/pdf", bytes: pdfFile({ dictionary: "", data: encoder.encode(PDF_TEXT) }) })
    expect(next.text).toEqual(["quarterly report"])
    expect(extractionPool().threadCount).toBe(1)
  })

  test("what an earlier parse left on the thread is not held against the next one: it runs again on a new thread", async () => {
    const stub = `
      const { parentPort, threadId } = require("node:worker_threads");
      const kept = [];
      parentPort.on("message", ({ id, op, args: [mib] }) => {
        if (op === "buffers") kept.push(Buffer.alloc(mib * 1024 * 1024, 1));
        if (op === "heap") kept.push(new Array(mib * 1024 * 1024 / 8).fill(0.5));
        setTimeout(() => { parentPort.postMessage({ type: "done", id, value: threadId }); }, op === "slow" ? 60_000 : 300);
      });
      parentPort.postMessage({ type: "ready" });`
    const limits = { threads: 1, baseBudgetMs: 30_000, budgetPerMiBMs: 0, memoryMb: 64 }
    const pool = new ExtractionPool(limits, () => new Worker(stub, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 256 } }))
    const MIB = 1024 * 1024
    try {
      // Within its own budget (32 + 3 * 20 MiB), but over that of a small task.
      const first = await pool.run("buffers", [80], { inputBytes: 20 * MIB })
      const second = await pool.run("small", [], { inputBytes: 0 })
      expect(second).not.toBe(first)
      // The new thread is kept, and a task that needs too much itself is refused after one more try, on a new thread too.
      expect(await pool.run("small", [], { inputBytes: 0 })).toBe(second)
      for (const op of ["buffers", "heap"]) {
        const logs = captureLogs()
        try {
          await expect(pool.run(op, [100], { inputBytes: 0 })).rejects.toBeInstanceOf(ExtractionMemoryError)
          expect(logs.lines().filter((line) => line["event"] === "extraction.memory_exceeded").map((line) => line["rerun"])).toEqual([true, false])
        } finally {
          logs.restore()
        }
        expect(await pool.run("small", [], { inputBytes: 0 })).not.toBe(second)
        expect(pool.threadCount).toBe(1)
      }
      // The second run can be cancelled like the first.
      await pool.run("buffers", [80], { inputBytes: 20 * MIB })
      const controller = new AbortController()
      const running = pool.run("slow", [], { inputBytes: 0, signal: controller.signal })
      setTimeout(() => { controller.abort(new Error("job cancelled")) }, 1_000)
      await expect(running).rejects.toThrow("job cancelled")
      expect(await pool.run("small", [], { inputBytes: 0 })).toBeTypeOf("number")
    } finally {
      await pool.close()
    }
  })

  test("a parse whose heap stays between the budget and the point where it is stopped finishes", async () => {
    const stub = `
      const { parentPort } = require("node:worker_threads");
      parentPort.on("message", ({ id, args: [mib] }) => {
        const held = new Array(mib * 1024 * 1024 / 8).fill(0.5);
        setTimeout(() => { parentPort.postMessage({ type: "done", id, value: held.length }); }, 500);
      });
      parentPort.postMessage({ type: "ready" });`
    // Budget 64 MiB, V8's limit 128, so a heap is stopped above 96. The stub itself holds about 4 MiB.
    const spawn: WorkerFactory = (limits) => new Worker(stub, { eval: true, resourceLimits: { maxOldGenerationSizeMb: heapCeilingMb(limits) } })
    const pool = new ExtractionPool({ threads: 1, baseBudgetMs: 30_000, budgetPerMiBMs: 0, memoryMb: 64 }, spawn)
    try {
      expect(await pool.run("hold", [76], { inputBytes: 0 })).toBe(76 * 1024 * 1024 / 8)
      await expect(pool.run("hold", [104], { inputBytes: 0 })).rejects.toBeInstanceOf(ExtractionMemoryError)
    } finally {
      await pool.close()
    }
  })

  test("a task queued while a new thread starts for a second run gets a thread of its own", async () => {
    const stub = `
      const { parentPort } = require("node:worker_threads");
      let kept;
      parentPort.on("message", ({ id, op }) => {
        if (op === "buffers") kept = Buffer.alloc(80 * 1024 * 1024, 1);
        setTimeout(() => { parentPort.postMessage({ type: "done", id, value: op }); }, op === "slow" ? 60_000 : 0);
      });
      parentPort.postMessage({ type: "ready" });`
    let queued: Promise<unknown> | undefined
    let spawned = 0
    const pool: ExtractionPool = new ExtractionPool({ threads: 2, baseBudgetMs: 90_000, budgetPerMiBMs: 0, memoryMb: 64 }, () => {
      spawned += 1
      if (spawned === 2) queueMicrotask(() => { queued = pool.run("small", [], { inputBytes: 0 }) })
      return new Worker(stub, { eval: true })
    })
    try {
      await pool.run("buffers", [], { inputBytes: 20 * 1024 * 1024 })
      const slow = pool.run("slow", [], { inputBytes: 0, signal: AbortSignal.timeout(10_000) }).catch(() => "slow ended")
      await vi.waitFor(() => { expect(queued).toBeDefined() }, 5_000)
      expect(await Promise.race([queued, slow])).toBe("small")
      expect(pool.threadCount).toBe(2)
    } finally {
      await pool.close()
    }
  }, 20_000)

  test("the copies of a large ordinary PDF do not count against the buffer budget", async () => {
    await configureExtraction({ threads: 1, baseBudgetMs: 60_000, memoryMb: 128 })
    const scan: PdfStream = { dictionary: "/Type/XObject/Subtype/Image/Width 2480/Height 3508/BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/DCTDecode", data: Buffer.alloc(40 * 1024 * 1024, 7) }
    const parsed = await isolatedPdfTextExtractor().extract({ filename: "scan.pdf", mime: "application/pdf", bytes: pdfFile({ dictionary: "", data: encoder.encode(`${PDF_TEXT} /I Do`) }, scan) })
    expect(parsed.text).toEqual(["quarterly report"])
  })

  test("buffers are measured only while a task runs, and a worker that cannot answer because it exits fails its own task", async () => {
    const stub = `
      const { parentPort } = require("node:worker_threads");
      parentPort.on("message", (request) => {
        setTimeout(() => {
          if (request.op === "exit") process.exit(3);
          parentPort.postMessage({ type: "done", id: request.id, value: "ok" });
        }, 200);
      });
      parentPort.postMessage({ type: "ready" });`
    const measured: ReturnType<typeof vi.spyOn>[] = []
    const pool = new ExtractionPool({ threads: 1, baseBudgetMs: 30_000, budgetPerMiBMs: 0, memoryMb: 64 }, () => {
      const worker = new Worker(stub, { eval: true })
      measured.push(vi.spyOn(worker, "getHeapStatistics"))
      return worker
    })
    const calls = (): number => measured[0]?.mock.calls.length ?? 0
    const idle = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 200) })
    try {
      expect(await pool.run("sleep", [], { inputBytes: 0 })).toBe("ok")
      const afterFirst = calls()
      expect(afterFirst).toBeGreaterThan(0)
      await idle()
      expect(calls()).toBe(afterFirst)
      measured[0]?.mockRejectedValue(Object.assign(new Error("Worker instance not running"), { code: "ERR_WORKER_NOT_RUNNING" }))
      expect(await pool.run("sleep", [], { inputBytes: 0 })).toBe("ok")
      await expect(pool.run("exit", [], { inputBytes: 0 })).rejects.toThrow("extraction worker failed: extraction worker exited with code 3")
      const afterExit = calls()
      await idle()
      expect(calls()).toBe(afterExit)
      expect(await pool.run("sleep", [], { inputBytes: 0 })).toBe("ok")
      expect(measured).toHaveLength(2)
    } finally {
      await pool.close()
    }
  })

  test("logs recorded in the thread are handed back and written in the caller's context on the main thread", async () => {
    const logs = captureLogs()
    try {
      // anydoc cannot read this package; falling back to the built-in extraction logs office.anydoc_failed.
      const broken = zipSync({ "[Content_Types].xml": encoder.encode("<Types/>"), "word/document.xml": encoder.encode("<w:document><w:body><w:p><w:r><w:t>hi</w:t></w:r></w:p></w:body></w:document>") })
      await runWithFields({ job_id: "job_relay" }, () => parseOfficeFileIsolated({ filename: "a.docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", bytes: broken })).catch(() => undefined)
    } finally {
      logs.restore()
    }
    const relayed = logs.lines().filter((line) => line["event"] === "office.anydoc_failed")
    expect(relayed).toHaveLength(1)
    expect(relayed[0]).toMatchObject({ job_id: "job_relay", office_format: "docx" })
  })
})

describe("extraction-pool: fair queuing", () => {
  // A stub worker: `sleep` holds the thread for `ms` and answers with its label. No parser, so the test is fast and
  // the order is decided by the queue alone.
  const sleeper = `
    const { parentPort } = require("node:worker_threads");
    parentPort.on("message", (request) => {
      const [ms, label] = request.args;
      setTimeout(() => parentPort.postMessage({ type: "done", id: request.id, value: label }), ms);
    });
    parentPort.postMessage({ type: "ready" });`
  const spawnSleeper: WorkerFactory = () => new Worker(sleeper, { eval: true })
  const LARGE = SMALL_INPUT_BYTES + 1

  async function order(pool: ExtractionPool, submit: (run: (label: string, bytes: number) => Promise<unknown>) => void): Promise<string[]> {
    const done: string[] = []
    const pending: Promise<unknown>[] = []
    submit((label, bytes) => {
      const task = pool.run("sleep", [40, label], { inputBytes: bytes }).then((value) => { done.push(String(value)) })
      pending.push(task)
      return task
    })
    await Promise.all(pending)
    return done
  }

  test("a small input waits behind the large parse already running, not behind the whole queue of large ones", async () => {
    const pool = new ExtractionPool({ threads: 1, baseBudgetMs: 30_000, budgetPerMiBMs: 0, memoryMb: 64 }, spawnSleeper)
    try {
      await pool.warm()
      const done = await order(pool, (run) => {
        for (const label of ["big-1", "big-2", "big-3"]) void run(label, LARGE)
        void run("small", 20)
      })
      expect(done).toEqual(["big-1", "small", "big-2", "big-3"])
    } finally {
      await pool.close()
    }
  })

  test("one tenant's queue does not hold up another tenant; within a lane the order stays first in, first out", async () => {
    const pool = new ExtractionPool({ threads: 1, baseBudgetMs: 30_000, budgetPerMiBMs: 0, memoryMb: 64 }, spawnSleeper)
    try {
      await pool.warm()
      const done = await order(pool, (run) => {
        runInTenantScope("tenant-a", () => { for (const label of ["a-1", "a-2", "a-3", "a-4"]) void run(label, 20) })
        runInTenantScope("tenant-b", () => { for (const label of ["b-1", "b-2"]) void run(label, 20) })
      })
      expect(done).toEqual(["a-1", "b-1", "a-2", "b-2", "a-3", "a-4"])
    } finally {
      await pool.close()
    }
  })

  test("the queue is bounded: past it a parse fails at once with a retryable error, and an abort frees its place", async () => {
    const pool = new ExtractionPool({ threads: 1, baseBudgetMs: 30_000, budgetPerMiBMs: 0, memoryMb: 64 }, spawnSleeper, { maxQueued: 2 })
    try {
      await pool.warm()
      const running = pool.run("sleep", [60, "running"], { inputBytes: 0 })
      const controller = new AbortController()
      const first = pool.run("sleep", [1, "q-1"], { inputBytes: 0, signal: controller.signal })
      const second = pool.run("sleep", [1, "q-2"], { inputBytes: 0 })
      const refused = pool.run("sleep", [1, "q-3"], { inputBytes: 0 })
      await expect(refused).rejects.toBeInstanceOf(ExtractionBusyError)
      await expect(refused).rejects.not.toBeInstanceOf(PermanentProcessingError)
      controller.abort(new Error("cancelled"))
      await expect(first).rejects.toThrow("cancelled")
      const third = pool.run("sleep", [1, "q-3"], { inputBytes: 0 })
      expect(await Promise.all([running, second, third])).toEqual(["running", "q-2", "q-3"])
    } finally {
      await pool.close()
    }
  })
})

describe("plugin file parsers run in the isolated thread", () => {
  // Validated through the registry, the way a deployment adds a parser: plugin files are loaded with
  // MIRABASE_PROVIDER_PLUGINS, the file is routed by the registry's claim, and the parser runs in the worker.
  const ICS = fileURLToPath(new URL("./fixtures/example-ics-parser-plugin.mjs", import.meta.url))
  const dir = mkdtempSync(join(tmpdir(), "mirabase-parser-plugin-"))
  const PROBE = join(dir, "probe-plugin.mjs")
  // `.where` reports the thread it ran on; `.spin` never returns; `.throws` fails; `.grow` allocates without bound; `.rows`
  // works on 52 MiB more every 150 ms.
  writeFileSync(PROBE, `
    import { isMainThread, threadId } from "node:worker_threads"
    export default {
      name: "probe",
      register(api) {
        api.parser.register("where", { extensions: [".where"], parse: (file) => ({ content: "ran", meta: { isMainThread, threadId, isBuffer: Buffer.isBuffer(file.bytes), size: file.bytes.byteLength } }) })
        api.parser.register("spin", { extensions: [".spin"], parse: () => { for (;;) {} } })
        api.parser.register("throws", { extensions: [".throws"], parse: (file) => { throw new Error("cannot read " + file.filename + "\\nsecond line") } })
        api.parser.register("grow", { extensions: [".grow"], parse: () => { const held = []; for (;;) held.push(new Array(1_000_000).fill(held.length)) } })
        api.parser.register("rows", { extensions: [".rows"], parse: () => { const held = []; for (;;) { held.push(new Array(6_815_744).fill({})); const next = Date.now() + 150; while (Date.now() < next) {} } } })
      },
    }
  `)
  const file = (filename: string, text = "x") => ({ filename, mime: "application/octet-stream", bytes: Buffer.from(text) })
  const load = (...paths: string[]) => loadProviderPlugins({ MIRABASE_PROVIDER_PLUGINS: paths.join(",") })

  afterEach(async () => {
    fileParserRegistry.clear()
    forgetLoadedPluginsForTest()
    await configureExtraction(undefined)
  })
  afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

  test("the example .ics parser is found by the registry and parses in a worker thread", async () => {
    const calendar = file("team.ics", "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Design review\r\nDTSTART:20261121T140000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n")
    // Without the plugin the same bytes are plain text.
    expect((await isolatedTextFile(calendar)).content).toContain("BEGIN:VCALENDAR")
    await load(ICS, PROBE)
    expect(fileParserRegistry.ids()).toEqual(["grow", "ics", "rows", "spin", "throws", "where"])
    expect(classifyFile("team.ics", "application/octet-stream")).toBe("text")
    const parsed = await isolatedTextFile(calendar)
    expect(parsed).toMatchObject({ format: "markdown", content: "## Design review\n- When: 2026-11-21 14:00 UTC", meta: { parser: "plugin:ics", parser_meta: { events: 1 } } })
    // The parser ran on another thread than this one, which is the pipeline's.
    const where = await isolatedTextFile(file("a.where", "12345"))
    expect(isMainThread).toBe(true)
    expect(where.meta).toMatchObject({ parser: "plugin:where", parser_meta: { isMainThread: false, isBuffer: true, size: 5 } })
    expect((where.meta?.["parser_meta"] as { readonly threadId: number }).threadId).not.toBe(threadId)
    // Files no plugin claims still take the built-in path, in the same pool.
    expect((await isolatedTextFile(file("a.txt", "plain"))).meta).toMatchObject({ modality: "text", encoding: "utf-8" })
  })

  test("a plugin parser that never returns is stopped by the budget; the main thread stays responsive and the next parse runs", async () => {
    await load(PROBE)
    await configureExtraction({ threads: 1, baseBudgetMs: 400 })
    const stuck = await withLoopLag(() => isolatedTextFile(file("a.spin")))
    expect(stuck.error).toBeInstanceOf(ExtractionTimeoutError)
    expect(stuck.error).toBeInstanceOf(PermanentProcessingError)
    expect((stuck.error as Error).message).toMatch(/^extraction_timeout:/u)
    expect(stuck.lagMs).toBeLessThan(250)
    expect((await isolatedTextFile(file("a.where"))).content).toBe("ran")
  })

  test("a plugin parser that allocates without bound is stopped by the worker's heap limit", async () => {
    await load(PROBE)
    await configureExtraction({ threads: 1, baseBudgetMs: 30_000, memoryMb: 64 })
    await expect(isolatedTextFile(file("a.grow"))).rejects.toBeInstanceOf(ExtractionMemoryError)
    expect((await isolatedTextFile(file("a.where"))).content).toBe("ran")
  })

  test("a parser whose next large allocation would not fit is stopped before V8 ends the whole process", async () => {
    // In a process of its own: without the measured heap budget, V8 aborts it and nothing below is printed.
    const hooks = `
      import { existsSync } from "node:fs"
      import { registerHooks } from "node:module"
      registerHooks({ resolve(specifier, context, next) {
        if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {
          const source = new URL(specifier.slice(0, -3) + ".ts", context.parentURL)
          if (existsSync(source)) return next(source.href, context)
        }
        return next(specifier, context)
      } })`
    const script = `
      const { configureExtraction, isolatedTextFile } = await import(${JSON.stringify(new URL("./extraction.ts", import.meta.url).href)})
      const { loadProviderPlugins } = await import(${JSON.stringify(new URL("./registry/plugins.ts", import.meta.url).href)})
      await loadProviderPlugins({ MIRABASE_PROVIDER_PLUGINS: ${JSON.stringify(PROBE)} })
      await configureExtraction({ threads: 1, baseBudgetMs: 30_000, memoryMb: 256 })
      const parse = (filename) => isolatedTextFile({ filename, mime: "application/octet-stream", bytes: Buffer.from("x") })
      const refused = await parse("a.rows").catch((error) => error.message)
      console.log(JSON.stringify([refused, (await parse("a.where")).content]))
      process.exit(0)`
    const entry = join(dir, "engine.mjs")
    writeFileSync(entry, script)
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--no-warnings", "--experimental-transform-types", "--import", `data:text/javascript,${encodeURIComponent(hooks)}`, entry,
    ], { timeout: 60_000 })
    expect(JSON.parse(stdout.trim().split("\n").at(-1) ?? "")).toEqual([expect.stringMatching(/^document_too_large: .* 256 MiB memory budget/u), "ran"])
  })

  test("a throwing parser fails the file permanently with the first line of its message", async () => {
    await load(PROBE)
    const error = await isolatedTextFile(file("report.throws")).catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(PermanentProcessingError)
    expect((error as Error).message).toBe('parser_plugin_failed: parser "throws" threw: cannot read report.throws')
  })

  test("a parser registered in memory does not exist in the worker: the file fails instead of being read as plain text", async () => {
    let ranHere = false
    registerProviderPlugin({ name: "in-memory", register(api) { api.parser.register("memo", { extensions: [".memo"], parse: () => { ranHere = true; return { content: "from the main thread" } } }) } })
    const error = await isolatedTextFile(file("a.memo", "raw bytes")).catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(PermanentProcessingError)
    expect((error as Error).message).toMatch(/^parser_plugin_failed: parser "memo" is not available in the extraction worker/u)
    expect(ranHere).toBe(false)
  })
})

describe("the pipeline does not bypass isolation", () => {
  const SRC = join(import.meta.dirname, "..")
  const runtimeFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === "testing" ? [] : runtimeFiles(path)
    return /\.ts$/u.test(entry.name) && !/\.test\.ts$|test-support|fixture/u.test(entry.name) ? [path] : []
  })
  const files = runtimeFiles(SRC).map((path) => ({ path: relative(SRC, path), source: readFileSync(path, "utf8") }))

  test("only dom.ts imports linkedom and only extract-article.ts imports Readability", () => {
    expect(files.filter((file) => /from\s+["']linkedom["']/u.test(file.source)).map((file) => file.path)).toEqual(["adapters/dom.ts"])
    expect(files.filter((file) => /from\s+["']@mozilla\/readability["']/u.test(file.source)).map((file) => file.path)).toEqual(["adapters/extract-article.ts"])
  })

  /**
   * Functions that parse untrusted bytes in the current thread. Parsers may call each other, since they run together in
   * the isolated thread; all other runtime code goes through `extraction.ts`. A new parser must be added to this list
   * and to `extraction-tasks.ts`.
   */
  const IN_THREAD_PARSERS = [
    "parseOfficeFile", "parseOoxmlFile", "parseTextFile", "parseHtmlFile", "parseEbook", "parseEmailFile", "extractArticle",
    "extractCoverUrl", "extractReadableArticle", "sanitizeStyledSnapshot", "createPdfTextExtractor", "xlsxTables", "parseTable",
    "parseXmind", "parseSubtitle", "parseSvgFile", "htmlToPlainText", "parseHtml", "parsePage", "parseXml", "parseIntakeXml",
    "runPluginParser",
  ]
  /** The parser modules themselves; calls between them happen inside the isolated thread. */
  const PARSER_MODULES = new Set([
    "adapters/parsers.ts", "adapters/email.ts", "adapters/ebook.ts", "adapters/ebook-common.ts", "adapters/ebook-mobi.ts",
    "adapters/extract-article.ts", "adapters/article-anchors.ts", "adapters/table.ts", "adapters/table-xlsx.ts", "adapters/xmind.ts",
    "adapters/subtitle.ts", "adapters/web-archive.ts", "adapters/styled-snapshot.ts", "adapters/intake-xml.ts", "adapters/dom.ts",
    "adapters/extraction-tasks.ts", "adapters/plugin-parser.ts",
  ])
  /** Direct callers outside the parsers, each with its reason. */
  const EXEMPT: Readonly<Record<string, string>> = {
    // Operator probes: self-check the fetch chain against fixed fake pages, without user content.
    "processing/extraction-probes.ts": "fixed probe pages, not user content",
  }

  test("runtime code outside the parsers does not call parsers directly", () => {
    const call = new RegExp(`(?<![\\w.])(?:${IN_THREAD_PARSERS.join("|")})\\(`, "u")
    const offenders = files
      .filter((file) => !PARSER_MODULES.has(file.path) && EXEMPT[file.path] === undefined)
      .flatMap((file) => file.source.split("\n").flatMap((line, index) =>
        call.test(line) && !/^\s*(?:\/\/|\*|export (?:async )?function)/u.test(line) ? [`${file.path}:${String(index + 1)}: ${line.trim()}`] : []))
    expect(offenders).toEqual([])
  })

  test("a plugin's parse function is reached only through the registry, inside the isolated thread", () => {
    // `fileParserRegistry.get` is the only way to a registered parser's function. Routing (`pluginParserFor`) gives the id.
    const takesParser = files.filter((file) => /fileParserRegistry\.get\(/u.test(file.source)).map((file) => file.path)
    expect(takesParser).toEqual(["adapters/plugin-parser.ts"])
    // Calls of a parser object's `parse`: the worker's task, and the conformance kit on the author's own sample.
    const callsParse = files.filter((file) => /\bparser\.parse\(/u.test(file.source)).map((file) => file.path).toSorted()
    expect(callsParse).toEqual(["adapters/plugin-parser.ts", "adapters/registry/conformance.ts"])
    // The parse stage and deduplication reach text-modality files, plugin-claimed ones included, through `isolatedTextFile`.
    const pluginTask = files.find((file) => file.path === "adapters/extraction-tasks.ts")?.source ?? ""
    expect(pluginTask).toMatch(/plugin !== undefined \? runPluginParser\(file, plugin\)/u)
    const entry = files.find((file) => file.path === "adapters/extraction.ts")?.source ?? ""
    expect(entry).toMatch(/pluginParserFor\(file\.filename, file\.mime\)/u)
    // Which parser claims a file is decided in one place, where a media type claim gives way to a built-in extension.
    const routes = files.filter((file) => /fileParserRegistry\.by(?:Extension|MediaType)\(/u.test(file.source)).map((file) => file.path)
    expect(routes).toEqual(["adapters/parsers.ts"])
  })

  test("synchronous parsing in parsers.ts appears only in functions the isolated thread runs; pipeline entry points (parseUrl, parsePdf) go through extraction.ts", () => {
    const parsers = files.find((file) => file.path === "adapters/parsers.ts")?.source ?? ""
    const adapters = parsers.slice(parsers.indexOf("export function createParserAdaptersFromEnv"))
    expect(adapters).not.toMatch(/(?<![\w.])extractArticle\(/u)
    expect(adapters).toMatch(/isolatedArticle\(/u)
    expect(adapters).toMatch(/isolatedPdfTextExtractor\(\)/u)
  })
})
