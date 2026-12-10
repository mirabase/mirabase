import { describe, expect, test } from "vitest"

import { factGrounding, withoutUngroundedFacts } from "./fact-grounding.js"
import type { MemoryFactInput } from "../memory-model/facts.js"

const SHOP = `Cigar Craft opening
Mei opens Cigar Craft on Harbour Street on 14 March. The shop stocks 40 blends and a walk-in humidor kept at 70% humidity.
Opening hours are 10:00 to 20:00, closed on Mondays. Mei hired two staff: Arlo and Bea.`

const fact = (statement: string, quote?: string, kind = "summary") => ({
  id: statement, kind, statement, sources: [{ rawEventId: "ent_1", ...(quote === undefined ? {} : { quote }) }],
})

describe("fact grounding", () => {
  // The field report: a 0.5B model returned an example sentence of the prompt for a file about a shop opening.
  test.each([
    ["with a quote that is not in the file", "The product cache design sets the Redis TTL to 120 seconds."],
    ["with a quote copied from the file", "Mei opens Cigar Craft on Harbour Street"],
    ["without a quote", undefined],
  ])("a sentence from somewhere else is not grounded, %s", (_title, quote) => {
    expect(factGrounding(SHOP, fact("The product cache design sets the Redis TTL to 120 seconds.", quote)).grounded).toBe(false)
  })

  test.each([
    ["Mei opens Cigar Craft on Harbour Street on 14 March.", "Mei opens Cigar Craft on Harbour Street on 14 March."],
    ["Cigar Craft keeps its walk-in humidor at 70% humidity.", "a walk-in humidor kept at 70% humidity"],
    // Reworded, plural and tense changed, the quote shortened with an ellipsis.
    ["The shop Cigar Craft stocked forty blends and is closed every Monday.", "The shop stocks 40 blends ... closed on Mondays"],
    // The quote is altered (typographic marks, line breaks) but the words are the file's.
    ["Mei hired Arlo and Bea as staff of Cigar Craft.", "Mei hired two staff:\nArlo and Bea"],
    // No usable quote at all: the statement stands on its words.
    ["Cigar Craft opening hours are 10:00 to 20:00.", undefined],
    // A date the model resolved does not count against the fact.
    ["Mei opens Cigar Craft on 2026-03-14.", "Mei opens Cigar Craft"],
  ])("keeps %s", (statement, quote) => {
    expect(factGrounding(SHOP, fact(statement, quote)).grounded).toBe(true)
  })

  test("a reworded statement needs its quote", () => {
    const statement = "The proprietor engaged a pair of assistants for the store."
    expect(factGrounding(SHOP, fact(statement, "Mei hired two staff")).grounded).toBe(false)
    expect(factGrounding(SHOP, fact("Mei engaged two assistants, Arlo and Bea.", "Mei hired two staff")).grounded).toBe(true)
  })

  const NOTES = "值班手册\n值班轮换口令是 青鸾-36。回滚必须在 15 分钟内完成，由当班工程师李雷负责。"

  test.each([
    ["值班轮换口令是 青鸾-36。", "值班轮换口令是 青鸾-36"],
    ["值班手册要求当班工程师在 15 分钟内完成回滚。", "回滚必须在 15 分钟内完成"],
    ["李雷是负责回滚的当班工程师。", undefined],
  ])("keeps the Chinese fact %s", (statement, quote) => {
    expect(factGrounding(NOTES, fact(statement, quote)).grounded).toBe(true)
  })

  test("drops a Chinese sentence from somewhere else", () => {
    expect(factGrounding(NOTES, fact("产品缓存设计把 Redis TTL 设为 120 秒。", "缓存 TTL 设为 120 秒")).grounded).toBe(false)
    expect(factGrounding(NOTES, fact("王芳下个月搬去成都。", "值班轮换口令是 青鸾-36")).grounded).toBe(false)
  })

  test("a statement in another script stands on its quote alone", () => {
    expect(factGrounding(NOTES, fact("The on-call runbook requires a rollback within 15 minutes.", "回滚必须在 15 分钟内完成")).grounded).toBe(true)
    expect(factGrounding(NOTES, fact("The on-call runbook requires a rollback within 15 minutes.", "rollback within 15 minutes")).grounded).toBe(false)
  })

  test("endings do not hide a word: like and likes, hike and hiking, run and running", () => {
    const text = "user: I like to hike and bake, and I run most mornings."
    expect(factGrounding(text, fact("User likes hiking and baking.", "I like to hike and bake"))).toMatchObject({ grounded: true, overlap: 1 })
    expect(factGrounding(text, fact("User is running most mornings."))).toMatchObject({ grounded: true })
  })

  test("other pairs of scripts also stand on the quote alone", () => {
    const russian = "Заметки\nРезервное копирование базы выполняется каждую ночь в 02:00, отвечает Ирина."
    expect(factGrounding(russian, fact("The database backup runs every night at 02:00.", "Резервное копирование базы выполняется каждую ночь")).grounded).toBe(true)
    expect(factGrounding(russian, fact("The database backup runs every night at 02:00.")).grounded).toBe(false)
    const korean = "회의 메모\n배포는 매주 목요일 오후에 진행하고 담당자는 김민수입니다."
    expect(factGrounding(korean, fact("部署在每周四下午进行，负责人是金民秀。", "배포는 매주 목요일 오후에 진행하고")).grounded).toBe(true)
    expect(factGrounding(korean, fact("部署在每周四下午进行，负责人是金民秀。", "매주 금요일")).grounded).toBe(false)
  })

  test("a statement asked for in another language of the same alphabet stands on its quote", () => {
    const text = "user: Me mudé a Valencia en marzo y ahora trabajo desde casa."
    const moved = fact("The user relocated in the spring and works remotely.", "Me mudé a Valencia en marzo")
    expect(factGrounding(text, moved).grounded).toBe(false)
    expect(factGrounding(text, moved, true)).toMatchObject({ grounded: true, quoted: true })
    // Without a quote that stands, the words still decide.
    expect(factGrounding(text, fact("The product cache design sets the Redis TTL to 120 seconds.", "Redis TTL"), true).grounded).toBe(false)
    const batch = { facts: [moved], relations: [] }
    expect(withoutUngroundedFacts(batch, text, [], true).batch).toBe(batch)
    expect(withoutUngroundedFacts(batch, text).dropped).toBe(1)
  })

  test("a short quote proves nothing", () => {
    expect(factGrounding(SHOP, fact("The gateway retries three times before failing over.", "Mei")).grounded).toBe(false)
  })

  test("drops ungrounded facts with the relations that touch them and keeps exempt kinds", () => {
    const kept = fact("Mei opens Cigar Craft on Harbour Street.", "Mei opens Cigar Craft on Harbour Street")
    const invented = fact("The product cache design sets the Redis TTL to 120 seconds.", "Redis TTL to 120 seconds")
    const directive = fact("The user asks to forget the salary figure.", "forget my salary", "directive")
    const batch = {
      facts: [kept, invented, directive],
      relations: [{ subjectFactId: kept.id, predicate: "relates_to", objectFactId: invented.id, sources: [] }],
    }
    const cleaned = withoutUngroundedFacts(batch, SHOP, ["directive"])
    expect(cleaned.dropped).toBe(1)
    expect(cleaned.unquoted).toBe(1)
    expect(cleaned.batch.facts.map((item) => item.id)).toEqual([kept.id, directive.id])
    expect(cleaned.batch.relations).toEqual([])
  })

  test("returns the same batch when every fact is grounded or there is no text to compare with", () => {
    const batch = { facts: [fact("Mei opens Cigar Craft on Harbour Street.", "Mei opens Cigar Craft")], relations: [] }
    expect(withoutUngroundedFacts(batch, SHOP).batch).toBe(batch)
    const invented = { facts: [fact("The product cache design sets the Redis TTL to 120 seconds.")], relations: [] }
    expect(withoutUngroundedFacts(invented, "  ").batch).toBe(invented)
  })
})

describe("quoted facts from the developer API suites", () => {
  test("a conversation fact that adds context from earlier turns keeps its place", () => {
    const text = "[2027-01-02 (Sat) 09:00] user: My salary there is 142k, as I said.\n\n[2027-01-02 (Sat) 09:01] assistant: Noted."
    const fact: MemoryFactInput = { id: "f", kind: "profile", statement: "User earns 142k a year at Corvid Systems.", sources: [{ rawEventId: "e", quote: "My salary there is 142k" }] }
    expect(factGrounding(text, fact)).toMatchObject({ grounded: true, quoted: true })
  })

  test("a short Chinese quote is a quote, and a reworded history fact stands on it", () => {
    const text = "user: 我上个月搬到杭州了，不住上海了。包管理器也换成了 bun。"
    const fact: MemoryFactInput = { id: "f", kind: "profile", statement: "用户此前常住上海，现已搬离。", sources: [{ rawEventId: "e", quote: "不住上海了" }] }
    expect(factGrounding(text, fact)).toMatchObject({ grounded: true, quoted: true })
  })

  test("a real quote does not carry a statement that shares nothing with the text", () => {
    const text = "周六上午我把旧机房的备份磁带搬去了北郊仓库。\n下周一要核对恢复手册的第三步。"
    const fact: MemoryFactInput = { id: "f", kind: "preference", statement: "喜欢绿茶", sources: [{ rawEventId: "e", quote: "周六上午我把旧机房的备份磁带搬去了北郊仓库" }] }
    expect(factGrounding(text, fact)).toMatchObject({ grounded: false, quoted: true, overlap: 0 })
  })
})
