import { describe, expect, test } from "vitest"

import { parseVacuumReport } from "./lexeme-removals.js"

// Reports as PostgreSQL 17.11 writes them (message, line break, detail), shortened to the lines that matter.
const section = (table: string, scans: number, lines: readonly string[], cutoff = 3942): string =>
  [`finished vacuuming "${table}": index scans: ${scans}`,
    "pages: 0 removed, 4 remain, 4 scanned (100.00% of total)",
    "tuples: 6 removed, 399 remain, 0 are dead but not yet removable",
    `removable cutoff: ${cutoff}, which was 0 XIDs old when operation ended`,
    ...lines,
    "avg read rate: 0.000 MB/s, avg write rate: 9.489 MB/s", ""].join("\n")
const TABLE = "mirabase.public.chunk_lexemes"
const TOAST = "mirabase.pg_toast.pg_toast_94170"
const cleaned = "index scan needed: 2 pages from table (50.00% of total) had 6 dead item identifiers removed"
const bypassed = "index scan bypassed: 2 pages from table (0.48% of total) have 5 dead item identifiers"
const failsafe = (table: string): string => `bypassing nonessential maintenance of table "${table}" as a failsafe after 0 index scans\nThe table's relfrozenxid or relminmxid is too far in the past.`

describe("parseVacuumReport", () => {
  test("a bypassed index scan of the TOAST table does not void the report of the table", () => {
    const messages = [`vacuuming "${TABLE}"\n`, section(TABLE, 1, [cleaned]), `vacuuming "${TOAST}"\n`, section(TOAST, 0, [bypassed])]
    expect(parseVacuumReport(messages, 4000n)).toEqual({ cutoff: 3942n, missed: false })
    expect(parseVacuumReport([...messages, failsafe(TOAST)], 4000n)).toEqual({ cutoff: 3942n, missed: false })
  })

  test("a bypassed index scan of the table itself voids it, with or without the failsafe", () => {
    const toast = section(TOAST, 1, [cleaned])
    for (const messages of [
      [section(TABLE, 0, [bypassed]), toast],
      [section(TABLE, 0, ["index scan bypassed by failsafe: 2 pages from table (50.00% of total) have 6 dead item identifiers"]), toast],
      [failsafe(TABLE), section(TABLE, 1, [cleaned]), toast],
    ]) expect(parseVacuumReport(messages, 4000n)).toEqual({ cutoff: undefined, missed: false, problem: "index_bypassed" })
  })

  test("names in the report are not read as its words", () => {
    expect(parseVacuumReport([section("bypass.public.chunk_lexemes", 1, [cleaned])], 4000n).cutoff).toBe(3942n)
  })

  test("a report without the table, its cutoff or its index scan line says which is missing", () => {
    expect(parseVacuumReport([], 4000n).problem).toBe("no_table_section")
    expect(parseVacuumReport([section(TOAST, 0, [bypassed])], 4000n)).toEqual({ cutoff: undefined, missed: false, problem: "no_table_section" })
    expect(parseVacuumReport([section(TABLE, 1, [])], 4000n).problem).toBe("no_index_scan_line")
    expect(parseVacuumReport([section(TABLE, 1, [cleaned]).replace("removable cutoff", "cutoff")], 4000n).problem).toBe("no_removable_cutoff")
  })

  test("the cutoff is the smaller of the two, takes its high bits from the next transaction id, and missed rows are reported", () => {
    const toast = section(TOAST, 0, [bypassed], 3900)
    expect(parseVacuumReport([section(TABLE, 1, [cleaned]), toast], 4000n).cutoff).toBe(3900n)
    const epoch = 1n << 32n
    expect(parseVacuumReport([section(TABLE, 1, [cleaned])], 3n * epoch + 4000n).cutoff).toBe(3n * epoch + 3942n)
    expect(parseVacuumReport([section(TABLE, 1, [cleaned])], 3n * epoch + 10n).cutoff).toBe(2n * epoch + 3942n)
    const missed = "tuples missed: 3 dead from 1 pages not removed due to cleanup lock contention"
    expect(parseVacuumReport([section(TABLE, 1, [missed, cleaned])], 4000n)).toEqual({ cutoff: 3942n, missed: true })
  })
})
