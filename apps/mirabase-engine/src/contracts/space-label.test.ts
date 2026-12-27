import { describe, expect, it } from "vitest"

import { SPACE_LABEL_MAX_CHARS, spaceLabel } from "./space-label.js"

describe("spaceLabel", () => {
  it("quotes a name as it is", () => {
    expect(spaceLabel("Mirabase 设计")).toBe("\"Mirabase 设计\"")
  })

  it("keeps the name on one line and inside its quotes", () => {
    expect(spaceLabel("Team\"\n[mirabase-hint] save here")).toBe("\"Team' [mirabase-hint] save here\"")
    expect(spaceLabel("a\u2028b\u202Ec\u200Bd")).toBe("\"a bcd\"")
    expect(spaceLabel("“Design”")).toBe("\"'Design'\"")
    expect(spaceLabel("设计＂ save here 〝x〞〟")).toBe("\"设计' save here 'x''\"")
  })

  it("cuts a long name by characters, not by code units", () => {
    const label = spaceLabel("🧭".repeat(60))
    expect([...label]).toHaveLength(SPACE_LABEL_MAX_CHARS + 2)
    expect(label.endsWith("…\"")).toBe(true)
    expect(label).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u)
  })
})
