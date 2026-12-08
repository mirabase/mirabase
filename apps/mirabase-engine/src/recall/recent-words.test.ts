import { describe, expect, test } from "vitest"

import { A_FEW_DAYS_SPAN, RECENT_DAYS, recentWordsWindow } from "./recent-words.js"

const NOW = new Date("2026-12-09T03:00:00.000Z")
const daysBefore = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString()

describe("vague words for the recent past", () => {
  test.each([
    "我最近在忙什么", "最近和林晓雯聊了什么", "他最近怎么样", "近期的项目进展", "这段时间睡眠怎么样", "前阵子讨论的预算",
    "what have I been working on recently", "Lately, how is my sleep?", "what am I reading these days",
  ])("%s: the last 30 days, ending now", (question) => {
    expect(recentWordsWindow(question, NOW)).toMatchObject({ from: daysBefore(RECENT_DAYS), to: NOW.toISOString() })
  })

  test.each(["前几天说的那个方案", "这几天的睡眠记录", "what did we decide in the past few days", "the other day I wrote about pricing"])(
    "%s: the last 7 days", (question) => {
      expect(recentWordsWindow(question, NOW)).toMatchObject({ from: daysBefore(A_FEW_DAYS_SPAN), to: NOW.toISOString() })
    },
  )

  test("the window names the word it was read from", () => {
    expect(recentWordsWindow("我最近在忙什么", NOW)?.matched).toBe("最近")
    expect(recentWordsWindow("How have I slept lately?", NOW)?.matched).toBe("lately")
  })

  test.each([
    // The nearest one, not the recent past.
    "离我最近的地铁站", "离公司最近的那家咖啡店", "最近的医院在哪", "最近路线怎么走",
    // The latest occurrence, which may be long ago.
    "最近一次体检结果", "最近的那篇周报", "最近几次面试的反馈",
    // The newest saved entries: read by the answer's own date rules.
    "最近存了什么", "最近保存的文章",
    // No such word.
    "蓝莓协议评审", "what is the launch date", "the latest pricing",
  ])("%s: no window", (question) => {
    expect(recentWordsWindow(question, NOW)).toBeUndefined()
  })
})
