import type { TableCell, TableGrid, TableRow } from "@mirabase/document-parsing"
import type { TableCellLocator, TableWindow } from "@mirabase/evidence"
import { a1, cellAddress, columnLetter, markdownHeader, markdownRow, type TableSheet } from "./model.js"

const normalize = (value: string): string => value.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "")
export function tableRangeLocator(sheet: TableSheet, window: TableWindow): TableCellLocator {
  return { type: "table-cell", sheet: sheet.name, row: window.row_start, column: window.col_start, column_letter: columnLetter(window.col_start),
    column_name: sheet.header_row === null ? null : sheet.columns.find((column) => column.index === window.col_start)?.name ?? null,
    a1: a1(window.row_start, window.col_start), range: { start: a1(window.row_start, window.col_start), end: a1(window.row_end, window.col_end) }, header_row: sheet.header_row }
}

/**
 * Narrows a table hit to the cell the query points at. `matchWithin`: a wider range searched as well; its best cell is
 * taken when it matches the query's words more strongly than the best cell of the hit's own window. Only for a hit that
 * stands for its whole file (a file the task names, whose first chunk is nominated by name, not by content): the file is
 * the evidence, so the row that best matches the task is shown instead of a weaker match among the window's first rows. Explicit addresses and row numbers
 * still narrow the hit's own window only.
 */
export function narrowTableLocator(query: string, sheet: TableSheet, grid: TableGrid, window: TableWindow, matchWithin?: TableWindow): TableCellLocator {
  return narrowTable(query, sheet, grid, window, matchWithin).locator
}

export type NarrowedTable = {
  readonly locator: TableCellLocator
  /** Rows that match the question equally well, in sheet order, at most `MAX_TIED_ROWS`. Absent when one row wins. */
  readonly rows?: readonly number[]
  /** How many rows of the searched window match equally well, before the limit. Present with `rows`. */
  readonly tied?: number
}

export const MAX_TIED_ROWS = 3

/** Headers of the columns that say from when and until when a row holds. `_` counts as a break: `start_date`. */
const START_COLUMN = /入职|开始|生效|起始|(?<![a-z])(?:starts?|started|from|since|effective)(?![a-z])/iu
const END_COLUMN = /离职|结束|到期|终止|失效|截止|截至|(?<![a-z])(?:ends?|ended|leave|left|to|expiry|expires?|expiration|until)(?![a-z])/iu
const ASKS_PAST = /之前|以前|历史|曾|过去|前任|已经|过期|到期|离任|离职|\b(?:former|formerly|previous|previously|expired|ended|past)\b/iu
/** A year, month or day in the question; not the digits of a number such as `HY-2025-011` or `2025-011`. */
const ASKED_DATE = /(?<![a-z0-9_-])((?:19|20)\d{2})(?:\s*[-/.年]\s*(0?[1-9]|1[0-2])(?:\s*[-/.月]\s*(\d{1,2}))?)?(?![a-z0-9_-])/iu
const CELL_DATE = /^(\d{4})\s*[-/.年]\s*(\d{1,2})(?:\s*[-/.月]\s*(\d{1,2}))?(?!\d)/u
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
const MONTH_NAME = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?"
/** `1 Aug 2025`, `August 2025` and `Aug 1, 2025`. Dates in figures with the year last are not read: 03/04 has two readings. */
const ENGLISH_DATE = new RegExp(`(?<![a-z0-9])(?:(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?)?${MONTH_NAME}(?:\\s+(\\d{1,2})(?:st|nd|rd|th)?)?,?\\s+((?:19|20)\\d{2})(?!\\d)`, "iu")

/** Dates as `YYYY-MM-DD`, so string order is date order. */
type Period = { readonly from: string; readonly to: string }

const isoDate = (year: string, month: string, day: string): string => `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`

type DateParts = { readonly year: string; readonly month: string; readonly day: string | undefined }

function englishDate(text: string): DateParts | undefined {
  const [, before, name = "", after, year = ""] = ENGLISH_DATE.exec(text) ?? []
  const month = MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1
  return month === 0 ? undefined : { year, month: String(month), day: before ?? after }
}

/** The period a question names: `2017年5月` and `May 2017` are 2017-05-01 to 2017-05-31, `2017` the whole year. */
function askedPeriod(query: string): Period | undefined {
  const text = query.normalize("NFKC")
  const named = englishDate(text)
  if (named !== undefined) return { from: isoDate(named.year, named.month, named.day ?? "1"), to: isoDate(named.year, named.month, named.day ?? "31") }
  const date = ASKED_DATE.exec(text)
  if (date === null) return undefined
  const [, year = "", month, day] = date
  return { from: isoDate(year, month ?? "1", day ?? "1"), to: isoDate(year, month ?? "12", day ?? "31") }
}

/** The first date in the given columns of a row. A month without a day is read as `day` of it. */
function rowDate(row: TableRow, columns: ReadonlySet<number>, day: string): string | undefined {
  for (const cell of row[1]) {
    if (!columns.has(cell[0])) continue
    const date = CELL_DATE.exec(cell[2].trim()) ?? CELL_DATE.exec(String(cell[1] ?? "").trim())
    if (date !== null) return isoDate(date[1] ?? "", date[2] ?? "", date[3] ?? day)
    const named = englishDate(cell[2])
    if (named !== undefined) return isoDate(named.year, named.month, named.day ?? day)
  }
  return undefined
}

/**
 * Which of the tied rows are shown when there are more than the limit. The first row always is: it is the one shown
 * before ties were. The other places go to rows in force in the period the question names, then to rows in force today,
 * then to the rest in sheet order: without the second, "who is the quality director?" over a list of five in turn gave
 * three people who had left. A question about the past that names no date keeps sheet order. An open or unreadable date
 * does not rule a row out.
 */
function keptRows(query: string, sheet: TableSheet, tied: readonly TableRow[], today: string): readonly TableRow[] {
  const [first, ...rest] = tied
  if (first === undefined || tied.length <= MAX_TIED_ROWS) return tied
  const asked = askedPeriod(query)
  const columns = (header: RegExp): ReadonlySet<number> => new Set(sheet.columns.filter((column) => header.test(column.name)).map((column) => column.index))
  const starts = columns(START_COLUMN), ends = columns(END_COLUMN)
  if (starts.size + ends.size === 0 || (asked === undefined && ASKS_PAST.test(query))) return tied.slice(0, MAX_TIED_ROWS)
  const inForce = (row: TableRow, period: Period): boolean =>
    (rowDate(row, starts, "1") ?? period.to) <= period.to && (rowDate(row, ends, "31") ?? period.from) >= period.from
  const rank = (row: TableRow): number => asked !== undefined && inForce(row, asked) ? 0 : inForce(row, { from: today, to: today }) ? 1 : 2
  const ranks = new Map(rest.map((row) => [row, rank(row)]))
  return [first, ...[...rest].sort((a, b) => (ranks.get(a) ?? 2) - (ranks.get(b) ?? 2))].slice(0, MAX_TIED_ROWS)
}

type BestRow = { readonly row: TableRow; readonly cell: TableCell; readonly score: number; readonly whole: boolean; readonly tied: TableRow[] }

/**
 * `narrowTableLocator`, and the rows that match the question as well as the one it points at. Two rows match equally
 * well when their best scores are equal and each score comes from a cell whose whole value is in the question ("质量总监"
 * held by two people in turn); sharing some words with the question is not enough. The locator still points at the first
 * of them, with a range from the first shown row to the last. `today` is `YYYY-MM-DD`.
 */
export function narrowTable(
  query: string, sheet: TableSheet, grid: TableGrid, window: TableWindow, matchWithin?: TableWindow,
  today: string = new Date().toISOString().slice(0, 10),
): NarrowedTable {
  const broad = tableRangeLocator(sheet, window)
  const select = (row: number, column: number, range?: TableCellLocator["range"]): TableCellLocator => ({
    type: "table-cell", sheet: sheet.name, row, column, column_letter: columnLetter(column), column_name: sheet.header_row === null ? null : sheet.columns.find((item) => item.index === column)?.name ?? null,
    a1: a1(row, column), header_row: sheet.header_row, ...(range === undefined ? {} : { range }),
  })
  // An explicit address only narrows a window containing it; never invent evidence outside the hit.
  const inWindow = (row: number, column: number) => row >= window.row_start && row <= window.row_end && column >= window.col_start && column <= window.col_end
  const inEvidence = (row: number, column: number) => inWindow(row, column) || sheet.merges.some((range) => {
    const [start, end] = range.split(":").map(cellAddress)
    return start !== undefined && end !== undefined && inWindow(start.row, start.column) &&
      row >= start.row && row <= end.row && column >= start.column && column <= end.column
  })
  // Read the entire token with its sheet qualifier before checking for an address. Otherwise B2B or
  // team_B2 can select B2, or a failed sheet match can leave a bare address on the wrong sheet.
  const references = /(?:(?:(?:__?|\$)?'([^']+)'|([^\s!]+))!)?([\w$]+)/gu
  const paired = /^[^\p{L}\p{N}_$]*(__?|\$)(.+)\1$/u
  for (const [full, quoted, unquoted, token = ""] of query.matchAll(references)) {
    const namedSheet = quoted ?? unquoted
    // Paired marks can enclose the whole reference (_'Q1 sales'!B2_) or just the cell (_B2_).
    const outer = namedSheet === undefined ? undefined : paired.exec(full)?.[1]
    const address = cellAddress(outer ? token.slice(0, -outer.length) : token.replace(paired, "$2"))
    if (address !== undefined && (namedSheet === undefined || normalize(namedSheet) === normalize(sheet.name ?? "")) && inEvidence(address.row, address.column)) return { locator: select(address.row, address.column) }
  }
  const normalized = normalize(query)
  const namedColumn = sheet.header_row === null ? undefined : [...sheet.columns].sort((a, b) => b.name.length - a.name.length).find((column) => normalized.includes(normalize(column.name)))
  const requestedRow = /(?:第\s*(\d+)\s*行|\brow\s+(\d+)\b|行\s*(\d+))/iu.exec(query)
  if (requestedRow !== null) {
    const row = Number(requestedRow[1] ?? requestedRow[2] ?? requestedRow[3])
    const cells = grid.rows.find((item) => item[0] === row)?.[1] ?? []
    if (inEvidence(row, namedColumn?.index ?? window.col_start)) return { locator: select(row, namedColumn?.index ?? cells[0]?.[0] ?? window.col_start,
      namedColumn === undefined ? { start: a1(row, window.col_start), end: a1(row, window.col_end) } : undefined) }
  }
  const words = [...new Intl.Segmenter("zh", { granularity: "word" }).segment(query)].filter((word) => word.isWordLike && word.segment.trim().length > 0).map((word) => normalize(word.segment))
  // Rows the workbook hides join no tie: neither shown for it nor counted in the note about it.
  const hidden = new Set(sheet.hidden_rows ?? [])
  const bestIn = (within: TableWindow): BestRow | undefined => {
    let best: BestRow | undefined
    for (const row of grid.rows) {
      if (row[0] < within.row_start || row[0] > within.row_end || row[0] === sheet.header_row) continue
      let top: { cell: TableCell; score: number; whole: boolean } | undefined
      for (const cell of row[1]) {
        for (const value of [normalize(cell[2]), normalize(String(cell[1] ?? ""))]) {
          if (value === "") continue
          const whole = normalized.includes(value)
          const score = (whole ? value.length + 2 : 0) + words.filter((word) => value.includes(word)).length
          if (score > (top?.score ?? 0)) top = { cell, score, whole }
          else if (top !== undefined && score === top.score && whole) top.whole = true
        }
      }
      if (top === undefined) continue
      if (best === undefined || top.score > best.score) best = { row, cell: top.cell, score: top.score, whole: top.whole, tied: [row] }
      else if (top.score === best.score && top.whole && best.whole && !hidden.has(row[0])) best.tied.push(row)
    }
    return best
  }
  // The whole sheet wins only with a stronger match: a weak overlap in the window (same warehouse, same SKU prefix) must
  // not hide the row the task names; on a tie the hit's own window is kept.
  const inside = bestIn(window)
  const across = matchWithin === undefined ? undefined : bestIn(matchWithin)
  const best = across !== undefined && across.score > (inside?.score ?? 0) ? across : inside
  if (best === undefined) return { locator: broad }
  const column = namedColumn?.index ?? best.cell[0]
  if (best.tied.length < 2) return { locator: select(best.row[0], column) }
  const rows = keptRows(query, sheet, best.tied, today).map((row) => row[0]).sort((a, b) => a - b)
  // The column the question names may lie outside a window that holds some of the columns; a range holds its cell.
  const range = { start: a1(best.row[0], Math.min(window.col_start, column)), end: a1(rows.at(-1) ?? best.row[0], Math.max(window.col_end, column)) }
  return { locator: select(best.row[0], column, range), rows, tied: best.tied.length }
}

/** The rows of the locator's range as a Markdown table; `only` leaves out the rows of the range it does not name. */
export function tableSnippet(sheet: TableSheet, grid: TableGrid, locator: TableCellLocator, maxRows = 3, only?: readonly number[]): string {
  const from = cellAddress(locator.range?.start ?? locator.a1)?.row ?? locator.row
  const to = cellAddress(locator.range?.end ?? locator.a1)?.row ?? locator.row
  const rows = grid.rows.filter((row) => row[0] >= from && row[0] <= to && row[0] !== sheet.header_row && (only === undefined || only.includes(row[0]))).slice(0, maxRows)
  if (rows.length === 0 && locator.row !== sheet.header_row) rows.push([locator.row, []])
  const mergedRows: TableRow[] = rows.map(([number, cells]) => {
    const displayed = new Map(cells.map((cell) => [cell[0], cell]))
    for (const range of sheet.merges) {
      const [start, end] = range.split(":").map(cellAddress)
      if (start === undefined || end === undefined || number < start.row || number > end.row) continue
      const anchor = grid.rows.find((row) => row[0] === start.row)?.[1].find((cell) => cell[0] === start.column)
      if (anchor === undefined) continue
      for (let column = start.column; column <= Math.min(end.column, sheet.column_count); column++) {
        displayed.set(column, [column, anchor[1], anchor[2], anchor[3]])
      }
    }
    return [number, [...displayed.values()]]
  })
  return [markdownHeader(sheet), ...mergedRows.map((row) => markdownRow(sheet, row))].join("\n")
}

/**
 * Renders a whole sheet, header plus every data row, with the whole sheet as its range. Used only by the developer API
 * context route (`wholeSheetFits` in `table-evidence.ts`): aggregation questions cannot be answered from the few
 * matching rows.
 *
 * The output is compact comma-separated text: one header line, then one line per row with the original row number
 * first. Returns undefined when the sheet is truncated or `fits` rejects the snippet; the caller then narrows to the
 * matching rows.
 */
export function wholeSheetSnippet(sheet: TableSheet, grid: TableGrid, fits: (snippet: string) => boolean): { readonly locator: TableCellLocator; readonly snippet: string } | undefined {
  if (sheet.truncated) return undefined
  const data = grid.rows.filter((row) => row[0] !== sheet.header_row)
  const first = data[0]?.[0]
  const last = data[data.length - 1]?.[0]
  if (first === undefined || last === undefined) return undefined
  const locator = tableRangeLocator(sheet, { sheet: sheet.name, sheet_index: sheet.index, row_start: first, row_end: last, col_start: 1, col_end: Math.max(1, sheet.column_count) })
  const csv = (value: string): string => (/[",\n]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value)
  const header = ["row", ...sheet.columns.map((column) => csv(column.name))].join(",")
  const lines = data.map(([number, cells]) => {
    const values = new Map(cells.map((cell) => [cell[0], cell[2]]))
    return [String(number), ...sheet.columns.map((column) => csv(values.get(column.index) ?? ""))].join(",")
  })
  const snippet = [`${data.length} rows, complete table:`, header, ...lines].join("\n")
  return fits(snippet) ? { locator, snippet } : undefined
}
