import { describe, expect, test, vi } from "vitest"
import { parseTextFile } from "../adapters/parsers.js"
import { tableChunks } from "./chunks.js"
import { narrowTable, narrowTableLocator, tableSnippet, wholeSheetSnippet } from "./locator.js"
import { readTableWindow } from "./read.js"
import type { TableCell, TableRow } from "@mirabase/document-parsing"
import { describeSheet, TableMetadataSchema } from "./model.js"
import { EvidenceLocatorSchema, locatorsFor } from "@mirabase/evidence"

test("describing a wide text sheet reads column numbers a bounded number of times per cell", () => {
  const width = 128
  let reads = 0
  const row = (number: number): TableRow => [number, Array.from({ length: width }, (_, index): TableCell => {
    const value = number === 1 ? (index === 0 ? "service" : `field${index}`) : "blue"
    const cell: TableCell = [index + 1, value, value, "string"]
    // Count input reads so a busy test runner cannot change the result.
    Object.defineProperty(cell, 0, { get() { reads++; return index + 1 } })
    return cell
  })]
  const rows = Array.from({ length: 12 }, (_, index) => row(index + 1))
  const sheet = describeSheet({ sheet: null, rows }, 0)
  expect(sheet.header_row).toBe(1)
  expect(sheet.columns.at(-1)?.name).toBe("field127")
  expect(reads).toBeLessThan(width * rows.length * 16)
})

test("sparse rows keep their physical columns and the first label at each address", () => {
  const sheet = describeSheet({ sheet: null, rows: [
    [3, [[3, "owner", "owner", "string"], [1, "service", "service", "string"], [3, "team", "team", "string"]]],
    [7, [[3, "search", "search", "string"], [1, "checkout", "checkout", "string"]]],
  ] }, 0)
  expect(sheet).toMatchObject({ header_row: 3, row_count: 7, column_count: 3 })
  expect(sheet.columns.map((column) => column.name)).toEqual(["service", "B", "owner"])
})

test("header detection checks 50 data rows for value shapes and 200 for repeated labels", () => {
  const header = (labels: string, data: string, count: number, last: string) => {
    const bytes = Buffer.from([labels, ...Array<string>(count).fill(data), last].join("\n"))
    const parsed = parseTextFile({ filename: "records.csv", mime: "text/csv", bytes })
    return TableMetadataSchema.parse(parsed.meta?.["table"]).sheets[0]?.header_row
  }
  expect(header("alpha,beta", "a@example.org,plain", 49, "unknown,plain")).toBeNull()
  expect(header("alpha,beta", "a@example.org,plain", 50, "unknown,plain")).toBe(1)
  expect(header("service,owner", "owner,checkout", 199, "ＳＥＲＶＩＣＥ,lin")).toBeNull()
  expect(header("service,owner", "owner,checkout", 200, "ＳＥＲＶＩＣＥ,lin")).toBe(1)
  expect(header("service,,owner", "checkout,,lin", 3, "login,extra,ao")).toBeNull()
})

function sales() {
  const parsed = parseTextFile({ filename: "sales.csv", mime: "text/csv", bytes: Buffer.from("地区,销售额,备注\n北京,1234,热销\n上海,456,待补") })
  const sheet = TableMetadataSchema.parse(parsed.meta?.["table"]).sheets[0]!
  const grid = parsed.tableGrids![0]!
  return { parsed, sheet, grid, window: { sheet: null, sheet_index: 0, row_start: 2, row_end: 3, col_start: 1, col_end: 3 } }
}
test.each([
  ["B3", "B3", undefined], ["销售!B3", "B3", undefined], ["(_销售!B3_)", "B3", undefined], ["第 3 行的销售额", "B3", undefined],
  ["row 3 销售额", "B3", undefined], ["行 3 销售额", "B3", undefined], ["北京的销售额是多少", "B2", undefined],
  ["第 3 行", "A3", { start: "A3", end: "C3" }], ["不相关", "A2", { start: "A2", end: "C3" }],
])("deterministic narrowing: %s", (query, a1, range) => {
  const { sheet, grid, window } = sales()
  if (query.includes("!")) { sheet.name = "销售"; grid.sheet = "销售" }
  const locator = narrowTableLocator(query, sheet, grid, { ...window, sheet: sheet.name })
  expect(locator.a1).toBe(a1)
  expect(locator.range).toEqual(range)
  expect(EvidenceLocatorSchema.parse(locator)).toEqual(locator)
  expect(tableSnippet(sheet, grid, locator).split("\n").length).toBeLessThanOrEqual(5)
})
test.each([
  ["B2B owner", "B3", "Bao"],
  ["Who is the B2C owner?", "B4", "Carla"],
  ["A2_test owner", "B5", "Dan"],
  ["team_B2 owner", "B6", "Eli"],
  ["B2C owner in $B$3", "B3", "Bao"],
  ["请读B2单元格", "B2", "Alice"],
  ["_'North America'!B3_", "B3", "Bao"],
  ["Read _B3_", "B3", "Bao"],
  ["Read __B4__", "B4", "Carla"],
  ["Read $B3$", "B3", "Bao"],
  ["'North America'!$b$4", "B4", "Carla"],
  ["'Other Sheet'!B2 B2B owner", "B3", "Bao"],
  ["'Other Sheet'!$B4$ B2B owner", "B3", "Bao"],
  ["B2!B3B B2C owner", "B4", "Carla"],
  ["'North America'!__B4__", "B4", "Carla"],
])("narrowing distinguishes identifiers from cell addresses: %s", (query, a1, owner) => {
  const bytes = Buffer.from("segment,owner\nconsumer,Alice\nB2B,Bao\nB2C,Carla\nA2_test,Dan\nteam_B2,Eli")
  const parsed = parseTextFile({ filename: "teams.csv", mime: "text/csv", bytes })
  const sheet = TableMetadataSchema.parse(parsed.meta?.["table"]).sheets[0]!
  const grid = parsed.tableGrids![0]!
  sheet.name = "North America"
  grid.sheet = sheet.name
  const window = { sheet: sheet.name, sheet_index: 0, row_start: 2, row_end: 6, col_start: 1, col_end: 2 }
  const locator = narrowTableLocator(query, sheet, grid, window)
  expect(locator.a1).toBe(a1)
  expect(tableSnippet(sheet, grid, locator)).toContain(owner)
})

test("undeclared table cells fall back to a sheet heading even if text-offset is accepted", () => {
  const { sheet, grid, window } = sales()
  sheet.name = "销售"
  const locator = narrowTableLocator("北京", sheet, grid, window)
  expect(locatorsFor({ text: "body", chunk_id: "c" }, new Set(["heading", "text-offset"]), [locator, { type: "text-offset", start: 0, end: 10 }])).toEqual([{ type: "heading", heading_path: ["Sheet 销售"], block_id: "c", text_range: { start: 0, end: 4 } }])
})
test("table windows repeat headers, preserve complete rows and original row ranges", () => {
  const { parsed } = sales()
  const chunks = tableChunks(parsed.content, parsed.meta, 35)!
  expect(chunks).toHaveLength(2)
  expect(chunks.map((chunk) => chunk.table.row_start)).toEqual([2, 3])
  expect(chunks[1]?.text).toBe("| 行 | 地区 | 销售额 | 备注 |\n| --- | --- | --- | --- |\n| 3 | 上海 | 456 | 待补 |")
  expect(tableChunks("普通文本", {})).toBeUndefined()
})
test("grid reads select rows/cells/ranges with 5000-cell pagination", () => {
  const { sheet, grid } = sales()
  expect(readTableWindow(sheet, grid, { cell: "B2" }).rows).toEqual([{ row: 2, cells: [{ column: 2, a1: "B2", raw: 1234, display: "1234", type: "number" }] }])
  expect(readTableWindow(sheet, grid, { row: 3 }).rows).toHaveLength(1)
  expect(readTableWindow(sheet, grid, { range: "B2:C3" }).rows[0]?.cells.map((cell) => cell.a1)).toEqual(["B2", "C2"])
  const rows = Array.from({ length: 3000 }, (_, i): [number, [number, number, string, "number"][]] => [i + 1, [[1, i, String(i), "number"], [2, i, String(i), "number"], [3, i, String(i), "number"]]])
  const page = readTableWindow({ ...sheet, row_count: 3000 }, { sheet: null, rows }, { range: "A1:C3000" })
  expect(page.rows.reduce((n, row) => n + row.cells.length, 0)).toBeLessThanOrEqual(5000)
  expect(page.next_range).toBe("A1667:C3000")
  expect(() => readTableWindow(sheet, grid, { range: "C3:A1" })).toThrow("Invalid A1 range")
})

test("the default 200-row page links to the rest of the original sheet", () => {
  const { sheet, grid } = sales()
  expect(readTableWindow({ ...sheet, row_count: 3000 }, grid).next_range).toBe("A201:C3000")
})

test.each(["B2:C3", "$b$2:$c$3"])("merged cells expose canonical A1 ranges on their anchor and covered cells: %s", (merge) => {
  const { sheet, grid } = sales()
  const merged = { ...sheet, merges: [merge] }
  expect(readTableWindow(merged, grid, { cell: "B2" }).rows[0]?.cells[0]).toMatchObject({ a1: "B2", raw: 1234, merge: "B2:C3" })
  const result = readTableWindow(merged, grid, { cell: "C3" })
  expect(result.rows[0]?.cells).toEqual([{ column: 3, a1: "C3", raw: 1234, display: "1234", type: "number", merge: "B2:C3" }])
})


test("an explicit merged address resolves through its indexed anchor and renders the requested row", () => {
  const { sheet, grid, window } = sales()
  sheet.merges = ["B2:B5"]
  const locator = narrowTableLocator("B5", sheet, grid, window)
  expect(locator.a1).toBe("B5")
  expect(tableSnippet(sheet, grid, locator)).toBe("| 行 | 地区 | 销售额 | 备注 |\n| --- | --- | --- | --- |\n| 5 |  | 1234 |  |")
})


test.each(["csv", "tsv"])("%s grid reads expose a single unnamed sheet for the switcher", format => {
  const parsed = parseTextFile({ filename: `sales.${format}`, mime: "text/plain", bytes: Buffer.from("地区,金额\n北京,1234") })
  const sheet = TableMetadataSchema.parse(parsed.meta?.["table"]).sheets[0]!
  expect(readTableWindow(sheet, parsed.tableGrids![0]!, { cell: "B2" }).sheets).toEqual([{ name: null, index: 0, hidden: false }])
})

test("a small sheet is given whole, with every data row and a range over the whole sheet", () => {
  const rows = Array.from({ length: 60 }, (_, index) => `2026-10-${String((index % 30) + 1).padStart(2, "0")},新加坡,${20 + index}`)
  const parsed = parseTextFile({ filename: "orders.csv", mime: "text/csv", bytes: Buffer.from(["date,region,units", ...rows].join("\n")) })
  const sheet = TableMetadataSchema.parse(parsed.meta?.["table"]).sheets[0]!
  const grid = parsed.tableGrids![0]!
  const whole = wholeSheetSnippet(sheet, grid, () => true)!
  const lines = whole.snippet.split("\n")
  expect(lines).toHaveLength(62)
  expect(lines[0]).toBe("60 rows, complete table:")
  expect(lines[1]).toBe("row,date,region,units")
  expect(lines[2]).toBe("2,2026-10-01,新加坡,20")
  expect(whole.locator.range).toEqual({ start: "A2", end: "C61" })
  expect(EvidenceLocatorSchema.parse(whole.locator)).toEqual(whole.locator)
  expect(tableSnippet(sheet, grid, whole.locator).split("\n")).toHaveLength(5)
})

test("a sheet over the limit is not given whole", () => {
  const { sheet, grid } = sales()
  expect(wholeSheetSnippet(sheet, grid, (snippet) => snippet.length <= 20)).toBeUndefined()
  expect(wholeSheetSnippet(sheet, grid, () => true)?.snippet).toBe("2 rows, complete table:\nrow,地区,销售额,备注\n2,北京,1234,热销\n3,上海,456,待补")
})

/** A ledger whose first rows share the warehouse and category words of the question; row `target + 2` is the one asked for. */
function ledgerSheet(count: number, target: number) {
  const warehouses = ["Shanghai", "Zurich", "Singapore", "Austin"], categories = ["Humidor", "Cutter", "Lighter", "Case", "Relay"]
  const rows = Array.from({ length: count }, (_, index) => {
    const category = categories[index % 5]!
    return [`CC-${category.slice(0, 3).toUpperCase()}-${String(100 + index)}`, index === target ? "Failover Relay" : `${category} model ${String(index)}`,
      category, index === target ? "Shanghai" : warehouses[index % 4]!, String(3 + (index % 9)), index === target ? "NB-200" : `A-${String(index)}`].join(",")
  })
  const parsed = parseTextFile({ filename: "inventory.csv", mime: "text/csv", bytes: Buffer.from(["sku,name,category,warehouse,qty_on_hand,bin", ...rows].join("\n")) })
  return { sheet: TableMetadataSchema.parse(parsed.meta?.["table"]).sheets[0]!, grid: parsed.tableGrids![0]! }
}

test.each([
  "inventory.csv 里上海仓的 Failover Relay 有多少，在哪个货位？",
  "In inventory.csv, what is the bin of the Failover Relay in the Shanghai warehouse?",
])("a whole-file hit shows the sheet's best row even when its own rows match the question weakly: %s", (query) => {
  const { sheet, grid } = ledgerSheet(120, 97)
  const window = { sheet: null, sheet_index: 0, row_start: 1, row_end: 30, col_start: 1, col_end: 6 }
  // Without the wider range, a weak match inside the window ("Relay" category, "Shanghai" warehouse) is shown.
  expect(narrowTableLocator(query, sheet, grid, window).row).toBeLessThanOrEqual(30)
  const locator = narrowTableLocator(query, sheet, grid, window, { ...window, row_end: 121 })
  expect(locator.row).toBe(99)
  expect(tableSnippet(sheet, grid, locator)).toContain("NB-200")
})

test("a whole-file hit keeps its own row when the wider range matches no more strongly", () => {
  const { sheet, grid } = ledgerSheet(120, 5)
  const window = { sheet: null, sheet_index: 0, row_start: 1, row_end: 30, col_start: 1, col_end: 6 }
  expect(narrowTableLocator("Failover Relay bin", sheet, grid, window, { ...window, row_end: 121 }).row).toBe(7)
})

function tableFrom(lines: readonly string[]) {
  const parsed = parseTextFile({ filename: "records.csv", mime: "text/csv", bytes: Buffer.from(lines.join("\n")) })
  const sheet = TableMetadataSchema.parse(parsed.meta?.["table"]).sheets[0]!
  return { sheet, grid: parsed.tableGrids![0]!, window: { sheet: null, sheet_index: 0, row_start: 2, row_end: lines.length, col_start: 1, col_end: sheet.column_count } }
}
function narrowed(lines: readonly string[], query: string, today = "2026-12-24") {
  const { sheet, grid, window } = tableFrom(lines)
  const result = narrowTable(query, sheet, grid, window, undefined, today)
  expect(EvidenceLocatorSchema.parse(result.locator)).toEqual(result.locator)
  // The locator wrapper reads the UTC date from the clock. Compare the same day on both paths.
  vi.setSystemTime(new Date(today))
  try {
    expect(result.locator).toEqual(narrowTableLocator(query, sheet, grid, window))
  } finally {
    vi.useRealTimers()
  }
  return { ...result, snippet: tableSnippet(sheet, grid, result.locator, 3, result.rows) }
}

const STAFF = "姓名,职位,入职日期,离职日期"

test("rows that match the question equally well are all shown, in sheet order", () => {
  const former = "周敏,质量总监,2019-03-01,2025-10-31", current = "吴倩,质量总监,2025-11-01,"
  const one = narrowed([STAFF, former, "赵磊,采购经理,2020-01-01,", current], "集团现任质量总监是谁？")
  expect(one).toMatchObject({ rows: [2, 4], tied: 2, locator: { row: 2, a1: "B2", range: { start: "A2", end: "D4" } } })
  expect(one.snippet).toContain("周敏")
  expect(one.snippet).toContain("吴倩")
  // The row between them matches less well and is not shown, though the range spans it.
  expect(one.snippet).not.toContain("赵磊")
  const other = narrowed([STAFF, current, former], "集团现任质量总监是谁？")
  expect(other.rows).toEqual([2, 3])
  expect(other.snippet.indexOf("吴倩")).toBeLessThan(other.snippet.indexOf("周敏"))
})

test("the range holds the named column when the hit covers other columns only", () => {
  const { sheet, grid, window } = tableFrom([STAFF, "周敏,质量总监,2019-03-01,2025-10-31", "吴倩,质量总监,2025-11-01,"])
  const { locator } = narrowTable("质量总监的离职日期", sheet, grid, { ...window, col_end: 2 })
  expect(locator).toMatchObject({ a1: "D2", range: { start: "A2", end: "D3" } })
  expect(EvidenceLocatorSchema.parse(locator)).toEqual(locator)
})

describe("more equally matching rows than are shown", () => {
  const directors = [STAFF, "甲,质量总监,2010-01-01,2012-12-31", "乙,质量总监,2013-01-01,2015-12-31", "丙,质量总监,2016-01-01,2018-12-31", "丁,质量总监,2019-01-01,2025-10-31", "戊,质量总监,2025-11-01,"]
  test.each([
    ["now", "现任质量总监是谁？", [2, 3, 6]],
    ["a month", "2017年5月的质量总监是谁？", [2, 4, 6]],
    ["a month near the end of the sheet", "2020年5月的质量总监是谁？", [2, 5, 6]],
    ["a year in which the post changed hands", "2025年的质量总监是谁？", [2, 5, 6]],
    ["no time", "质量总监是谁？", [2, 3, 6]],
    ["the past", "以前的质量总监，现在在哪？", [2, 3, 4]],
  ])("the first row stays, then the rows in force at the asked time, then those in force today: %s", (_name, query, rows) => {
    expect(narrowed(directors, query)).toMatchObject({ rows, tied: 5 })
  })
  test("an English header with underscores, and a month without a day", () => {
    const lines = ["name,role,start_date,end_date", "Ann,Plant Lead,2010-01,2012-12", "Ben,Plant Lead,2013-01,2015-12", "Cho,Plant Lead,2016-01,2018-12", "Dan,Plant Lead,2019-01,"]
    expect(narrowed(lines, "Who is the current plant lead?").rows).toEqual([2, 3, 5])
    expect(narrowed(lines, "Who was plant lead on 2018-12-20?").rows).toEqual([2, 4, 5])
  })
  test("dates written with an English month, in the cells and in the question", () => {
    const lines = ["Name,Role,Start,End", "Ann,Plant Lead,1 Jan 2010,31 Dec 2012", "Ben,Plant Lead,Jan 1 2013,Dec 31 2015", "Cho,Plant Lead,1st January 2016,30 June 2018", "Dan,Plant Lead,1 Jul 2018,31 Oct 2025", "Eve,Plant Lead,1 Nov 2025,"]
    expect(narrowed(lines, "Who is the current plant lead?").rows).toEqual([2, 3, 6])
    expect(narrowed(lines, "Who was plant lead in May 2018?").rows).toEqual([2, 4, 6])
    expect(narrowed(lines, "Who was plant lead on August 3, 2018?").rows).toEqual([2, 5, 6])
  })
  test("rows the workbook hides do not join the tie or its count", () => {
    const { sheet, grid, window } = tableFrom(directors)
    const seen = (hidden_rows: number[]) => narrowTable("现任质量总监是谁？", { ...sheet, hidden_rows }, grid, window, undefined, "2026-12-24")
    expect(seen([3, 4])).toMatchObject({ rows: [2, 5, 6], tied: 3 })
    expect(seen([3, 4, 5, 6])).toEqual({ locator: expect.objectContaining({ row: 2 }) as unknown })
    // A hidden row that comes first was given before ties were, and still is.
    expect(seen([2])).toMatchObject({ rows: [2, 3, 6], tied: 5 })
  })
  test("the row shown before ties were is never dropped, even when it is no longer in force", () => {
    const contracts = ["合同,供应商,到期日期", "一号,德玛机床,2024-06-30", "二号,德玛机床,2027-01-01", "三号,德玛机床,2027-02-01", "四号,德玛机床,2027-03-01"]
    for (const query of ["德玛机床已经到期的合同是哪份？", "德玛机床目前的合同有哪些？"]) {
      const result = narrowed(contracts, query)
      expect(result.rows?.[0]).toBe(2)
      expect(result.snippet).toContain("一号")
    }
    const current = "德玛机床目前的合同有哪些？"
    expect(narrowed(contracts, current, "2027-01-01").rows).toEqual([2, 3, 4])
    expect(narrowed(contracts, current, "2027-01-02").rows).toEqual([2, 4, 5])
  })
  test("digits inside a number are not a year", () => {
    const lines = ["备注,供应商,开始日期,结束日期", "一,德玛机床,2023-01-01,2023-12-31", "二,德玛机床,2024-01-01,2024-12-31", "三,德玛机床,2026-01-01,2026-12-31", "四,德玛机床,2025-01-01,2025-12-31"]
    expect(narrowed(lines, "HY-2025-011 和德玛机床的关系").rows).toEqual([2, 3, 4])
    expect(narrowed(lines, "2025年德玛机床的记录").rows).toEqual([2, 4, 5])
  })
})

test("one row is shown as before when it alone matches best, when the match is partial, and for an explicit reference", () => {
  const { sheet, grid, window } = sales()
  expect(narrowTable("北京的销售额是多少", sheet, grid, window)).toEqual({ locator: narrowTableLocator("北京的销售额是多少", sheet, grid, window) })
  const partial = narrowed(["服务,负责人", "支付网关服务,林", "支付对账服务,敖"], "支付由谁负责？")
  expect(partial.rows).toBeUndefined()
  expect(partial.locator.row).toBe(2)
  const lines = [STAFF, "周敏,质量总监,2019-03-01,2025-10-31", "吴倩,质量总监,2025-11-01,"]
  for (const query of ["质量总监 A3", "第 3 行的质量总监"]) {
    const result = narrowed(lines, query)
    expect(result.rows).toBeUndefined()
    expect(result.locator.row).toBe(3)
  }
})
