import { crc32, deflateSync } from "node:zlib"

import type { FilePayload, ParsedDocument } from "../adapters/parsers.js"
import { safeErrorText } from "../observability/redaction.js"

/**
 * The live OCR check of `models-check --deep`: one call of the configured text recognition on a small generated image
 * with known text. Recognition is checked only with `--deep` because it is billed per image and can take a minute.
 *
 * The image is drawn here, not shipped: black capitals and digits of a 5×7 pixel font on white, scaled up, as an 8-bit
 * grayscale PNG. A reader that returns the text is `ok`, part of it `warn`, nothing or something else `failed`.
 */

/** The text in the test image. Letters and digits a recognizer cannot mistake for a word it knows better. */
export const OCR_TEST_TEXT = "MIRABASE 4721"

const GLYPHS: Readonly<Record<string, readonly string[]>> = {
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
}
const SCALE = 8
const MARGIN = 4

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, "latin1"), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

/** A PNG of `text` (only the characters of `OCR_TEST_TEXT`). Same input, same bytes. */
export function ocrTestImage(text: string = OCR_TEST_TEXT): Uint8Array {
  const glyphs = [...text].map((character) => {
    const glyph = GLYPHS[character]
    if (glyph === undefined) throw new Error(`no glyph for ${JSON.stringify(character)}`)
    return glyph
  })
  const columns = glyphs.length * 6 - 1 + 2 * MARGIN
  const rows = 7 + 2 * MARGIN
  const width = columns * SCALE
  const height = rows * SCALE
  const raw = Buffer.alloc((width + 1) * height, 0xff)
  for (let y = 0; y < height; y += 1) {
    raw[y * (width + 1)] = 0 // filter: none
    const row = Math.floor(y / SCALE) - MARGIN
    if (row < 0 || row >= 7) continue
    for (let x = 0; x < width; x += 1) {
      const column = Math.floor(x / SCALE) - MARGIN
      if (column < 0) continue
      const glyph = glyphs[Math.floor(column / 6)]
      if (glyph?.[row]?.[column % 6] === "1") raw[y * (width + 1) + 1 + x] = 0
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 0, 0, 0, 0], 8) // 8-bit grayscale, no interlace
  return new Uint8Array(Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]))
}

export type OcrReader = (file: FilePayload) => Promise<ParsedDocument>
export type OcrOutcome = { readonly status: "ok" | "warn" | "failed"; readonly detail: string }

const comparable = (text: string): string => text.normalize("NFKC").toUpperCase().replace(/[^0-9A-Z]/gu, "")

/** Reads the test image with `read` and says how close the text came. `what` names the recognizer for the detail. */
export async function checkOcr(read: OcrReader, what: string): Promise<OcrOutcome> {
  const started = Date.now()
  let parsed: ParsedDocument
  try {
    parsed = await read({ bytes: ocrTestImage(), filename: "mirabase-ocr-check.png", mime: "image/png" })
  } catch (error) {
    return { status: "failed", detail: `${what}: ${safeErrorText(error)}` }
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  const got = comparable(parsed.content)
  const want = comparable(OCR_TEST_TEXT)
  if (got.includes(want)) return { status: "ok", detail: `${what} read the test image ("${OCR_TEST_TEXT}") in ${seconds} s` }
  const shown = parsed.content.replace(/\s+/gu, " ").trim().slice(0, 40)
  if (got === "") return { status: "failed", detail: `${what} read no text from a test image of "${OCR_TEST_TEXT}"` }
  const words = OCR_TEST_TEXT.split(" ").map(comparable)
  if (words.some((word) => got.includes(word))) {
    return { status: "warn", detail: `${what} read only part of a test image of "${OCR_TEST_TEXT}": "${shown}"` }
  }
  return { status: "failed", detail: `${what} read "${shown}" from a test image of "${OCR_TEST_TEXT}"` }
}
