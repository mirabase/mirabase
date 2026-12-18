/**
 * CSV and TSV as a table, for the preview: a small parser that knows quotes, doubled quotes and line breaks inside
 * quotes. The first row is the header; every other row is cut or padded to its width. Only the first rows are kept:
 * this is a preview, not a spreadsheet. The grid is drawn with React text nodes (`table-view.tsx`).
 */
export const DELIMITED_MAX_ROWS = 2000

export type Delimiter = "," | "\t"

export type DelimitedTable = {
  readonly header: readonly string[]
  readonly rows: readonly (readonly string[])[]
  /** Rows after the header in the whole file. */
  readonly total: number
  readonly truncated: boolean
}

/** Tab for TSV (by type or name), comma otherwise. */
export function delimiterOf(mediaType: string, path: string): Delimiter {
  const type = (mediaType.split(";")[0] ?? "").trim().toLowerCase()
  return type === "text/tab-separated-values" || path.toLowerCase().endsWith(".tsv") ? "\t" : ","
}

const fitRow = (cells: readonly string[], width: number): readonly string[] => Array.from({ length: width }, (_, index) => cells[index] ?? "")

export function parseDelimited(source: string, delimiter: Delimiter): DelimitedTable {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ""
  let quoted = false
  const endRow = () => {
    row.push(cell)
    cell = ""
    if (row.some((value) => value !== "")) rows.push(row)
    row = []
  }
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index] as string
    if (quoted) {
      if (char !== '"') cell += char
      else if (source[index + 1] === '"') {
        cell += '"'
        index += 1
      } else quoted = false
    } else if (char === '"' && cell === "") quoted = true
    else if (char === delimiter) {
      row.push(cell)
      cell = ""
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[index + 1] === "\n") index += 1
      endRow()
    } else cell += char
  }
  endRow()
  const [header = [], ...body] = rows
  return {
    header,
    rows: body.slice(0, DELIMITED_MAX_ROWS).map((cells) => fitRow(cells, header.length)),
    total: body.length,
    truncated: body.length > DELIMITED_MAX_ROWS,
  }
}
