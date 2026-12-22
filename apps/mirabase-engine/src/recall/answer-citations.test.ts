import { describe, expect, test } from "vitest"

import {
  clampAnswerHistory,
  createLabeledCitationStream,
  labelsQuotedIn,
  renumberAnswerCitations,
  sanitizeLabeledAnswer,
  type LabeledCitationSet,
} from "./answer-citations.js"

// A displayed [n] must be `citations[n-1]`, and citations come only from evidence the model saw. A subscript in code
// such as `rows[2]` is not a citation, a full-width `【n】` is, an out-of-range [9] is removed and an unknown [c99] is
// rejected.

describe("renumberAnswerCitations (evo answer path)", () => {
  const entries = ["A", "B", "C"]

  test("display numbers follow first appearance in the answer, so [n] is the nth citation", () => {
    const out = renumberAnswerCitations({ body: "切换窗口在周六[3]。迁移已完成[1]。", localEntryIds: entries, webCount: 0 })
    expect(out.text).toBe("切换窗口在周六[1]。迁移已完成[2]。")
    expect(out.citedEntryIds).toEqual(["C", "A"])
  })

  test("two chunks of one entry share a number and adjacent duplicates collapse to one", () => {
    const out = renumberAnswerCitations({ body: "要点一[1][2]。要点二[3]。", localEntryIds: ["A", "A", "B"], webCount: 0 })
    expect(out.text).toBe("要点一[1]。要点二[2]。")
    expect(out.citedEntryIds).toEqual(["A", "B"])
  })

  test("subscripts in inline code and code blocks are not citations", () => {
    const body = "预算见[2]。示例代码 `const second = rows[1]` 取第二行。\n```js\nrows[3]\n```"
    const out = renumberAnswerCitations({ body, localEntryIds: entries, webCount: 0 })
    expect(out.text).toBe("预算见[1]。示例代码 `const second = rows[1]` 取第二行。\n```js\nrows[3]\n```")
    expect(out.citedEntryIds).toEqual(["B"])
  })

  test("full-width bracket markers are citations and display as [n]", () => {
    const out = renumberAnswerCitations({ body: "已花一百二十万【3】，另见［1］。", localEntryIds: entries, webCount: 0 })
    expect(out.text).toBe("已花一百二十万[1]，另见[2]。")
    expect(out.citedEntryIds).toEqual(["C", "A"])
  })

  test("removes an out-of-range number from the text", () => {
    const out = renumberAnswerCitations({ body: "预算是两百万[9]。", localEntryIds: entries, webCount: 0 })
    expect(out.text).toBe("预算是两百万。")
    expect(out.citedEntryIds).toEqual([])
    expect(out.marked).toBe(false)
  })

  test("web sources are numbered after local citations, and local numbers still match citations", () => {
    const out = renumberAnswerCitations({ body: "网上说[4]，库里写着[2]。", localEntryIds: entries, webCount: 2 })
    expect(out.text).toBe("网上说[2]，库里写着[1]。")
    expect(out.citedEntryIds).toEqual(["B"])
    expect(out.webNumber(0)).toBe(2)
    expect(out.webNumber(1)).toBe(3)
  })

  test("marked is false when there is no valid marker", () => {
    const out = renumberAnswerCitations({ body: "进展顺利，预算可控。", localEntryIds: entries, webCount: 0 })
    expect(out).toMatchObject({ text: "进展顺利，预算可控。", citedEntryIds: [], marked: false })
  })
})

describe("sanitizeLabeledAnswer (cloud answer path)", () => {
  const labels: LabeledCitationSet = { known: new Set(["c1", "c2", "c3"]) }

  test("removes an unknown [c99] and keeps known labels", () => {
    expect(sanitizeLabeledAnswer("见[c1]与[c99]。", labels)).toEqual({ text: "见[c1]与。", cited: ["c1"], strayRemoved: 1 })
  })

  test("leaves square brackets in code untouched", () => {
    expect(sanitizeLabeledAnswer("写成 `a[c9]` 即可[c2]。", labels).text).toBe("写成 `a[c9]` 即可[c2]。")
    expect(sanitizeLabeledAnswer("```\nrows[1]\n```\n结论[c1]。", labels).text).toBe("```\nrows[1]\n```\n结论[c1]。")
  })

  test("removes stray bare numbers in any bracket style with the preceding space, without rewriting them to [c1]", () => {
    const out = sanitizeLabeledAnswer("延迟降到 0.6 秒 [1]，网上也这么说【2】，另见［3］。", labels)
    expect(out).toEqual({ text: "延迟降到 0.6 秒，网上也这么说，另见。", cited: [], strayRemoved: 3 })
  })

  test("normalizes full-width and list markers to [cN] and drops unknown labels from a list", () => {
    expect(sanitizeLabeledAnswer("两处都提到【c2】，结论见 [c1, c3]，也见 [c1，c9]。", labels)).toEqual({
      text: "两处都提到[c2]，结论见 [c1][c3]，也见 [c1]。",
      cited: ["c2", "c1", "c3"],
      strayRemoved: 1,
    })
  })

  test("Markdown link text and four-digit numbers such as years are not markers", () => {
    expect(sanitizeLabeledAnswer("参见 [1](https://example.test)，在 [2026] 年[c1]。", labels).text)
      .toBe("参见 [1](https://example.test)，在 [2026] 年[c1]。")
  })

  test("external source labels count as cited but do not appear in the text", () => {
    const out = sanitizeLabeledAnswer("网上的资料显示后台约几十秒会被挂起[c4]，你的笔记也提到[c1]。", {
      known: new Set(["c1", "c4"]),
      hidden: new Set(["c4"]),
    })
    expect(out).toEqual({ text: "网上的资料显示后台约几十秒会被挂起，你的笔记也提到[c1]。", cited: ["c4", "c1"], strayRemoved: 0 })
  })

  test("without labels by source, a letter other than c is text, as before", () => {
    expect(sanitizeLabeledAnswer("按 [f1] 键，看 [k2] 与 [m3][x1]，见[c1]。", labels)).toEqual({ text: "按 [f1] 键，看 [k2] 与 [m3][x1]，见[c1]。", cited: ["c1"], strayRemoved: 0 })
  })
})

describe("sanitizeLabeledAnswer with labels by source", () => {
  const labels: LabeledCitationSet = { known: new Set(["f1", "f2", "k1", "m3"]), form: "source" }

  test("keeps the labels of this turn; a right number with a wrong letter, the old form and a bare number are stray", () => {
    expect(sanitizeLabeledAnswer("周五发布[f1]，负责人是 Tina [k1][m3]。", labels)).toEqual({
      text: "周五发布[f1]，负责人是 Tina [k1][m3]。", cited: ["f1", "k1", "m3"], strayRemoved: 0,
    })
    expect(sanitizeLabeledAnswer("A [k2], B [m1], D [c1], E [1], F [f9].", labels)).toEqual({ text: "A, B, D, E, F.", cited: [], strayRemoved: 5 })
  })

  test("full-width and list forms become [f1][k1], and what is not of this turn drops out of a list", () => {
    expect(sanitizeLabeledAnswer("见【f1】，也见 [f1, k1]，还有 ［m3；m9］。", labels)).toEqual({
      text: "见[f1]，也见 [f1][k1]，还有 [m3]。", cited: ["f1", "k1", "m3"], strayRemoved: 1,
    })
  })

  test("text the model copied from what it read is kept in parentheses and is no citation; a label it made up goes", () => {
    const read = { ...labels, quoted: labelsQuotedIn(["机房面积 [m2] 为 45，风量 [m9] 为 9。", "Press [f5], see ［k7；k8］. [c1] [12]"]) }
    expect([...read.quoted]).toEqual(["m2", "m9", "f5", "k7", "k8"])
    expect(sanitizeLabeledAnswer("机房面积 [m2] 为 45，风量 [m9] 为 9 [f1]。", read)).toEqual({ text: "机房面积 (m2) 为 45，风量 (m9) 为 9 [f1]。", cited: ["f1"], strayRemoved: 0 })
    expect(sanitizeLabeledAnswer("Press 【f5】 [k9], see [k7, k8] [c1].", read)).toEqual({ text: "Press (f5), see (k7, k8).", cited: [], strayRemoved: 2 })
    // Never a Markdown link: `[f1](m2)` would be one.
    expect(sanitizeLabeledAnswer("Area[f1][m2], [f2, m2].", read).text).toBe("Area[f1] (m2), [f2] (m2).")
    // Both are ordinary text: no source of this turn is external.
    expect(sanitizeLabeledAnswer("setup[x64].exe runs on [x86] too [f1].", labels)).toEqual({ text: "setup[x64].exe runs on [x86] too [f1].", cited: ["f1"], strayRemoved: 0 })
  })

  test("code and links stay code and links", () => {
    expect(sanitizeLabeledAnswer("Use `keys[f1]` and [f1](https://example.test) [k1].", labels)).toEqual({ text: "Use `keys[f1]` and [f1](https://example.test) [k1].", cited: ["k1"], strayRemoved: 0 })
    expect(sanitizeLabeledAnswer("```\n[f1] = 2\n```\nDone [m3].", labels).cited).toEqual(["m3"])
  })

  test("external labels count as cited and are not shown", () => {
    expect(sanitizeLabeledAnswer("网上说[x1]，笔记说[f1]。", { known: new Set(["f1", "x1"]), hidden: new Set(["x1"]), form: "source" }))
      .toEqual({ text: "网上说，笔记说[f1]。", cited: ["x1", "f1"], strayRemoved: 0 })
  })
})

describe("createLabeledCitationStream (stream deltas and the final frame share one sanitizer)", () => {
  const legacy: LabeledCitationSet = { known: new Set(["c1", "c2"]), hidden: new Set(["c2"]) }
  const samples = [
    "延迟降到 0.6 秒 [1]。推送更省电[c1]，网上也这么说[c2]。",
    "结论见 [c1, c9]，再看【3】。",
    "代码 `rows[1]` 不动[c1]。\n```js\nx[2]\n```\n收尾[c9] 。",
    "参见 [1](https://example.test) 与 [c1]",
    "末尾的编号[1]",
  ]

  const bySource: LabeledCitationSet = { known: new Set(["f1", "k12", "m3", "x1"]), hidden: new Set(["x1"]), form: "source", quoted: new Set(["m2"]) }
  const samplesBySource = [
    "周五发布[f1]，负责人 Tina [k12]，偏好短回答 [m3] 。网上也说[x1]。",
    "See [f1, k9] and 【m3】, not [c1], [k1] or [2].",
    "Code `rows[f1]` stays [f1].\n```\n[k12]\n```\nlink [f1](https://example.test) end [k12]",
    "Area[f1][m2] is 45 [f1, m2], press [f5].",
  ]

  function streamed(text: string, cuts: readonly number[], labels: LabeledCitationSet = legacy): { readonly chunks: readonly string[]; readonly joined: string } {
    const chunks: string[] = []
    const stream = createLabeledCitationStream(labels, (chunk) => chunks.push(chunk))
    let start = 0
    for (const cut of [...cuts, text.length]) {
      stream.push(text.slice(start, cut))
      start = cut
    }
    stream.end()
    return { chunks, joined: chunks.join("") }
  }

  test("under any split, the streamed text equals the sanitized final text", () => {
    for (const [text, labels] of [...samples.map((sample) => [sample, legacy] as const), ...samplesBySource.map((sample) => [sample, bySource] as const)]) {
      const expected = sanitizeLabeledAnswer(text, labels).text
      for (let first = 1; first < text.length; first += 1) {
        expect(streamed(text, [first], labels).joined, `${text} @${first}`).toBe(expected)
        for (let second = first + 1; second < text.length; second += 3) {
          expect(streamed(text, [first, second], labels).joined, `${text} @${first},${second}`).toBe(expected)
        }
      }
    }
  })

  test("a stray number never appears in any delta when streamed character by character", () => {
    const text = samples[0] ?? ""
    const { chunks } = streamed(text, Array.from({ length: text.length - 1 }, (_u, index) => index + 1))
    expect(chunks.some((chunk) => chunk.includes("[1") || chunk.includes("c2"))).toBe(false)
    expect(chunks.length).toBeGreaterThan(5)
  })

  test("a label by source split over two chunks is one label, and a stray or external one never shows in a delta", () => {
    expect(streamed("Friday [k12].", ["Friday [k1".length], bySource).joined).toBe("Friday [k12].")
    expect(streamed("Friday [k1].", ["Friday [k".length], bySource).joined).toBe("Friday.")
    const text = "周五[k1]，网上也说[x1]，见 [f1] 。"
    const { chunks, joined } = streamed(text, Array.from({ length: text.length - 1 }, (_u, index) => index + 1), bySource)
    expect(joined).toBe("周五，网上也说，见 [f1] 。")
    expect(chunks.filter((chunk) => /\[(?!f1\])/u.test(chunk))).toEqual([])
  })
})

describe("clampAnswerHistory", () => {
  test("keeps only the most recent turns within total and per-turn limits", () => {
    const history = Array.from({ length: 200 }, (_u, index) => ({
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: `第${index}轮：${"很长的上下文".repeat(700)}`,
    }))
    const clamped = clampAnswerHistory(history) ?? []
    const chars = clamped.reduce((total, turn) => total + turn.content.length, 0)
    expect(clamped.length).toBeGreaterThan(0)
    expect(clamped.length).toBeLessThanOrEqual(12)
    expect(chars).toBeLessThanOrEqual(12_000)
    expect(clamped.at(-1)?.content.startsWith("第199轮")).toBe(true)
  })

  test("keeps a short history unchanged", () => {
    const history = [{ role: "user" as const, content: "它多少钱？" }, { role: "assistant" as const, content: "两百万[1]。" }]
    expect(clampAnswerHistory(history)).toEqual(history)
    expect(clampAnswerHistory(undefined)).toBeUndefined()
  })
})
