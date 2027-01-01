import { describe, expect, it } from "vitest"
import { formatTableNumber } from "./table-number-format.js"

const display = (value: number, format: string) => formatTableNumber(value, format, false).display

describe("number formats that scale by thousands", () => {
  it.each([
    [1_234_567, '#,##0,"K"', "1,235K"],
    [1_234_567, '0.0,,"M"', "1.2M"],
    [1_234_567, "#,##0,", "1,235"],
    [1_234_567, "0,.0", "1234.6"],
    [2_500_000_000, '"$"#,##0.0,,,\\B', "$2.5B"],
    [-1_234_567, '"$"#,##0.0,,"M";("$"#,##0.0,,"M")', "($1.2M)"],
  ])("shows %d in %s as %s", (value, format, expected) => {
    expect(display(value, format)).toBe(expected)
  })

  it("leaves a comma between digits, or in quoted text, as it is", () => {
    expect(display(1_234_567, "#,##0")).toBe("1,234,567")
    expect(display(1_234_567, "#,##0.00")).toBe("1,234,567.00")
    expect(display(5, '0", net"')).toBe("5, net")
    expect(display(0.256, "0.0%")).toBe("25.6%")
  })
})
