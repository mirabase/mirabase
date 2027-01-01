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

describe("a statement copied from its quotes", () => {
  test.each([
    ["The launch is on March 3", "The launch is on March 30."],
    ["3 tickets remain", "13 tickets remain."],
    ["费用为 120", "费用为 1200。"],
  ])("a partial number cannot ground %s", (quote, source) => {
    for (const suffix of ["", ".", "。"]) {
      const input = fact(quote + suffix, quote)
      expect(factGrounding(source, input)).toMatchObject({ grounded: false, quoted: false })
      expect(factGrounding(source, input, true).grounded).toBe(false)
      expect(factGrounding(source + "\n" + quote, input).grounded).toBe(true)
    }
  })

  test("a partial date elsewhere does not invalidate a complete date across a line break", () => {
    const quote = "The launch is on March 3"
    const wrapped = "The launch is on March\r\n  3."
    for (const source of [wrapped, quote + "0.\n" + wrapped, wrapped + "\n" + quote + "0."]) {
      expect(factGrounding(source, fact(quote, quote))).toMatchObject({ grounded: true, quoted: true })
    }
  })

  test.each([
    ["The launch is on March\n30.", "The launch is on March 3", "The launch is on March 3."],
    ["The launch is on March 30.", "THE LAUNCH IS ON MARCH 3", "The launch is on March 3."],
    ["13 March is the deadline.", "3 March is the deadline.", "3 March is the deadline"],
    ["费用为 1200。", "费用为 120。", "费用为 120。"],
    ["The launch date — March 30.", "The launch date - March 3", "The launch date — March 3."],
    ["The “Atlas” launch is March 30.", 'The "Atlas" launch is March 3', 'The "Atlas" launch is March 3.'],
    ["费用为 1200。", "费用为 120。", "费用为 120."],
    ["The launch is on March 30.", "The launch is on March 3", "The launch is on March 3\n."],
    ["The launch is on March 30.", "The launch is on March 3 .", "The launch is on March 3 ."],
    ["费用为 1200。", "费用为 120 。", "费用为 120."],
    ["The launch is on March 30.", "The launch is on March 3", "The launch is on\nMarch 3"],
  ])("a copied number stays partial after formatting changes in %s", (source, quote, statement) => {
    const input = fact(statement, quote)
    expect(factGrounding(source, input)).toMatchObject({ grounded: false, quoted: false })
    expect(factGrounding(source, input, true).grounded).toBe(false)
  })

  test("an unrelated word prefix cannot supply the complete quote", () => {
    const quote = "3 March is the launch."
    const source = "13 March is the launch.\n3 March is the launchpad test."
    expect(factGrounding(source, fact(quote, quote)).grounded).toBe(false)
    expect(factGrounding(source + "\n" + quote, fact(quote, quote)).grounded).toBe(true)
  })

  test("a wrapped period still distinguishes a whole word from a prefix", () => {
    const quote = "3 March is the launch."
    const source = "13 March is the launch\n.\n3 March is the launchpad test."
    expect(factGrounding(source, fact(quote, quote)).grounded).toBe(false)
    expect(factGrounding(source + "\n3 March is the launch\n.", fact(quote, quote)).grounded).toBe(true)
    const spaced = "3 March is the launch ."
    expect(factGrounding("13 March is the launch today.\n3 March is the launchpad test.", fact(spaced, spaced)).grounded).toBe(false)
  })

  test.each([
    ["3 March is the deadline.", "3 March is the deadline\n."],
    ["3 March is the deadline\n.", "3 March is the deadline."],
    ["3号是截止日。", "3号是截止日\n。"],
  ])("a partial match for %s cannot hide a complete date with different spacing before the stop", (quote, whole) => {
    const input = fact(quote, quote)
    const twice = { ...input, sources: [...input.sources, ...input.sources] }
    const partial = "1" + quote
    for (const source of [partial + "\n" + whole, whole + "\n" + partial]) {
      expect(factGrounding(source, twice)).toMatchObject({ grounded: true, quoted: true })
    }
    expect(factGrounding(partial + "\n1" + whole, twice).grounded).toBe(false)
  })

  test("a dot in a name or decimal is not a wrapped stop", () => {
    const quote = "3 March is the launch."
    const source = "13 March is the launch.\n3 March is the launch .NET\n3 March is the launch .5"
    expect(factGrounding(source, fact(quote, quote)).grounded).toBe(false)
    expect(factGrounding(source + "\n3 March is the launch\n.", fact(quote, quote)).grounded).toBe(true)
  })

  test.each([
    ["3 March is the launch", ".", "\n.NET"],
    ["3 March: release 2", "\n.", ".5."],
    ["3 March is the launch", ".", ".NET"],
  ])("copying %s with or without a wrapped stop cannot turn a prefix into evidence (%s, %s)", (stem, stop, suffix) => {
    const plain = stem + "."
    const wrapped = stem + "\n."
    const partial = "1" + stem + stop
    const decoy = stem + suffix
    for (const quotes of [[plain, wrapped], [wrapped, plain], [wrapped]]) {
      const input = { ...fact(plain), sources: quotes.map((quote) => ({ rawEventId: "ent_1", quote })) }
      for (const text of [partial + "\n" + decoy, decoy + "\n" + partial]) {
        expect(factGrounding(text, input)).toMatchObject({ grounded: false, quoted: false })
        expect(factGrounding(text + "\n" + plain, input).grounded).toBe(true)
        expect(factGrounding(text + "\n" + wrapped, input).grounded).toBe(true)
      }
    }
  })

  test.each([
    ["3 March: migrate to ASP", "13 March: migrate to ASP", ".NET."],
    ["3 March: release 2", "3 March: release 20.", ".5."],
    ["The build number is 2", "The build number is 20", "\n.5."],
    ["3 March is the launch", "13 March is the launch today.", "pad test."],
  ])("when the source omits the stop, a prefix cannot corroborate %s", (stem, partial, suffix) => {
    const statement = stem + "."
    const decoy = stem + suffix
    for (const quotes of [[statement], [stem + "\n.", statement], [statement, stem]]) {
      const input = { ...fact(statement), sources: quotes.map((quote) => ({ rawEventId: "ent_1", quote })) }
      for (const text of [partial + "\n" + decoy, decoy + "\n" + partial]) {
        expect(factGrounding(text, input)).toMatchObject({ grounded: false, quoted: false })
        expect(factGrounding(text, input, true).grounded).toBe(false)
        expect(factGrounding(text + "\n" + stem, input).grounded).toBe(true)
        expect(factGrounding(text + "\n" + statement, input).grounded).toBe(true)
      }
    }
  })

  test("a decimal in a partial date cannot hide a complete line without a stop", () => {
    const line = "3 March: release 2"
    const partial = "13 March: release 2.5"
    const input = fact(line + ".", line + ".")
    expect(factGrounding(partial, input).grounded).toBe(false)
    expect(factGrounding(partial + "\n" + line + "b", input).grounded).toBe(false)
    for (const text of [partial + "\n" + line, line + "\n" + partial, line + "  \r\n" + partial]) {
      expect(factGrounding(text, input).grounded).toBe(true)
    }
  })

  test("a bare prefix of a longer sentence cannot override a partial date with a stop", () => {
    const quote = "3 March is the launch."
    const input = fact(quote, quote)
    const source = "13 March is the launch.\n3 March is the launch rehearsal."
    expect(factGrounding(source, input).grounded).toBe(false)
    expect(factGrounding("İ\n" + source.toUpperCase() + "\n3 MARCH IS THE LAUNCH ", input).grounded).toBe(true)
  })

  test("without a partial number, a period need not end a sentence", () => {
    const quote = "3 March is in the U.S."
    expect(factGrounding(quote + "A.", fact(quote, quote)).grounded).toBe(true)
  })

  test("repeating a truncated date cannot corroborate it", () => {
    const quote = "The launch is on March 3"
    const source = quote + "0.\nThe venue is Oslo."
    const input = fact(quote, quote)
    for (const copy of [quote, quote + " ."]) {
      const twice = { ...input, sources: [...input.sources, { rawEventId: "ent_1", quote: copy }] }
      expect(factGrounding(source, twice)).toMatchObject({ grounded: false, quoted: false })
      expect(factGrounding(source, twice, true).grounded).toBe(false)
      expect(factGrounding(source + "\n" + quote + ".", twice).grounded).toBe(true)
    }
  })

  test.each([undefined, " \n ", "…", "...", "\u200b", " … \n...\u200b "])("a source without quote text cannot corroborate a truncated date (%j)", (quote) => {
    const date = "The launch is on March 3"
    const source = date + "0."
    const cited = fact(date, date)
    const empty = quote === undefined ? { rawEventId: "ent_1" } : { rawEventId: "ent_1", quote }
    for (const sources of [[empty, ...cited.sources], [...cited.sources, empty]]) {
      const input = { ...cited, sources }
      expect(factGrounding(source, input)).toMatchObject({ grounded: false, quoted: false })
      expect(factGrounding(source, input, true).grounded).toBe(false)
      expect(factGrounding(source + "\n" + date + ".", input).grounded).toBe(true)
    }
    // With no quote to truncate, ordinary word overlap still applies.
    expect(factGrounding(source, { ...fact(source), sources: [empty] }).grounded).toBe(true)
  })

  test.each(["…", "...", " … \n"])("omissions around a copied date add no support (%j)", (mark) => {
    const date = "The launch is on March 3"
    for (const copy of [date + mark, mark + date, mark + date + mark]) {
      for (const quotes of [[copy], [date, copy], [copy, date]]) {
        const input = { ...fact(date), sources: quotes.map((quote) => ({ rawEventId: "ent_1", quote })) }
        expect(factGrounding(date + "0.", input)).toMatchObject({ grounded: false, quoted: false })
        expect(factGrounding(date + "0.\n" + date + ".", input).grounded).toBe(true)
      }
    }
  })

  test("a second copy without a stop cannot turn a rehearsal into the launch", () => {
    const bare = "3 March is the launch"
    const source = "13 March is the launch.\n3 March is the launch rehearsal."
    for (const quotes of [[bare, bare + "."], [bare + " .", bare]]) {
      const input = { ...fact(bare + "."), sources: quotes.map((quote) => ({ rawEventId: "ent_1", quote })) }
      expect(factGrounding(source, input).grounded).toBe(false)
      expect(factGrounding(source + "\n" + bare, input).grounded).toBe(true)
    }
  })

  test("a second quote can independently support the statement", () => {
    const quote = "The launch is on March 3"
    const other = "The new launch date is the third of March."
    for (const excerpt of [other, "The new launch … third of March."]) {
      const input = { ...fact(quote), sources: [{ quote }, { quote: excerpt }] }
      expect(factGrounding(quote + "0.\n" + other, input).grounded).toBe(true)
    }
  })

  test("a complete number with a different unit cannot override a partial match", () => {
    const quote = "3 MB are reserved."
    const source = "13 MB are reserved.\n3 Mb are reserved."
    expect(factGrounding(source, fact(quote, quote)).grounded).toBe(false)
    expect(factGrounding(source + "\n3 MB are reserved.", fact(quote, quote)).grounded).toBe(true)
  })

  test("a space still separates two numbers", () => {
    const quote = "3 tickets remain"
    expect(factGrounding("13 tickets remain. Row 1 3 tickets remain.", fact(quote, quote)).grounded).toBe(true)
  })

  test("a shortened excerpt need not mean the statement copied a wrong number", () => {
    const actual = "The launch is on March 30."
    expect(factGrounding(actual, fact(actual, "The launch is on March 3")).grounded).toBe(true)
  })
})
