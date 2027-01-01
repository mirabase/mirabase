import { readFileSync } from "node:fs"
import { join } from "node:path"

import { chunkSpans } from "@mirabase/chunking"
import { describe, expect, test } from "vitest"

import type { ChunkHit } from "../chunk-hit.js"
import { contextPassages } from "../context-passages.js"
import { compactItemBlock } from "./compact-render.js"
import { contextKnowledgeEnabled, factCoversPassage, knowledgeHits } from "./knowledge-facts.js"

const API = { MIRABASE_DEVELOPER_API: "on", MIRABASE_KNOWLEDGE_MAP: "on" }

describe("switch", () => {
  test("on only with the developer API and the knowledge map; unset is on; a bad value throws", () => {
    expect(contextKnowledgeEnabled({ ...API, MIRABASE_CONTEXT_KNOWLEDGE: "on" })).toBe(true)
    expect(contextKnowledgeEnabled({ ...API })).toBe(true)
    expect(contextKnowledgeEnabled({ MIRABASE_DEVELOPER_API: "on" })).toBe(false)
    expect(contextKnowledgeEnabled({ ...API, MIRABASE_CONTEXT_KNOWLEDGE: "off" })).toBe(false)
    expect(contextKnowledgeEnabled({ MIRABASE_DEVELOPER_API: "on", MIRABASE_CONTEXT_KNOWLEDGE: "on" })).toBe(false)
    expect(() => contextKnowledgeEnabled({ ...API, MIRABASE_CONTEXT_KNOWLEDGE: "yes" })).toThrow(/MIRABASE_CONTEXT_KNOWLEDGE/u)
  })
})

describe("factCoversPassage", () => {
  const base = { label: "/design/cache.md\ncache.md", projected: false }
  test("covered: every task term of the passage body is in the quote or the label", () => {
    expect(factCoversPassage({ ...base, task: "What is the cart cache TTL?", passage: "# Cache\nThe cart cache TTL is 300 seconds. Eviction is LRU.", quoted: "The cart cache TTL is 300 seconds." })).toBe(true)
  })
  test("not covered: the passage states a task term the fact does not", () => {
    expect(factCoversPassage({ ...base, task: "cart cache TTL and eviction", passage: "The cart cache TTL is 300 seconds. Eviction is LRU.", quoted: "The cart cache TTL is 300 seconds." })).toBe(false)
  })
  test("a fact sharing no term with the task counts only when the task found the fact itself", () => {
    const input = { ...base, task: "缓存过期时间", passage: "The cart cache TTL is 300 seconds.", quoted: "The cart cache TTL is 300 seconds." }
    expect(factCoversPassage(input)).toBe(false)
    expect(factCoversPassage({ ...input, projected: true })).toBe(true)
  })
  test("the statement's wording does not count: only the quote stands in for the passage", () => {
    // Real-model case: the chosen fact quotes the flag sentence, its statement says "fallback provider".
    expect(factCoversPassage({
      ...base, task: "What is the fallback provider?",
      passage: "The fallback provider is Adyen.\nSwitch traffic with the payments-failover flag and watch the error rate for five minutes.",
      quoted: "Switch traffic with the payments-failover flag and watch the error rate for five minutes.",
    })).toBe(false)
  })
  test("two sentences tie for the task: a quote holding only one of them does not cover the passage", () => {
    const passage = "升级联系人是周敏。\n备用集群是 atlas-dr-2。\n备用集群也无法恢复时，通过平台值班电话联系她。"
    expect(factCoversPassage({ ...base, task: "备用集群是哪个？", passage, quoted: "备用集群也无法恢复时，通过平台值班电话联系她。" })).toBe(false)
    expect(factCoversPassage({ ...base, task: "备用集群是哪个？", passage, quoted: "备用集群是 atlas-dr-2。" })).toBe(false)
    expect(factCoversPassage({ ...base, task: "备用集群是哪个？", passage: "升级联系人是周敏。\n备用集群是 atlas-dr-2。", quoted: "备用集群是 atlas-dr-2。" })).toBe(true)
  })
  test("a sentence outside the quote that states a task term the quote lacks keeps the passage, even when the path names the term", () => {
    // The docs quickstart: /notes/launch.md, two lines, a fact distilled from the second.
    const quickstart = { task: "When is the launch, and who owns the checklist?", label: "/notes/launch.md\nlaunch.md", projected: false,
      passage: "The launch is on March 14.\nTina owns the checklist.\n", quoted: "Tina owns the checklist." }
    expect(factCoversPassage(quickstart)).toBe(false)
    expect(factCoversPassage({ ...quickstart, projected: true })).toBe(false)
    // A line that only restates the file's name says nothing the label does not.
    expect(factCoversPassage({ ...quickstart, passage: "Launch\nTina owns the checklist.\n" })).toBe(true)
  })

  describe("a quote that only names the document", () => {
    const contract = "- 合同编号：HY-2025-011\n- 甲方：华远机械有限公司\n- 合同总价：86 万欧元\n"
    const number = { projected: false, label: "", passage: contract, quoted: "- 合同编号：HY-2025-011" }
    test("does not replace the passage that has the amount under another word", () => {
      expect(factCoversPassage({ ...number, task: "HY-2025-011合同金额是多少？" })).toBe(false)
      expect(factCoversPassage({ ...number, task: "HY-2025-011合同金额是多少？", label: "/合同/华远采购合同.md" })).toBe(false)
      expect(factCoversPassage({ ...number, task: "HY-2025-011合同金额是多少？", projected: true })).toBe(false)
    })
    test("nor in English, nor when the question asks for no value a pattern knows", () => {
      expect(factCoversPassage({ projected: false, label: "", task: "What is the amount of contract HY-2025-011?",
        passage: "Contract No.: HY-2025-011\nThe total is EUR 860,000.", quoted: "Contract No.: HY-2025-011" })).toBe(false)
      expect(factCoversPassage({ projected: false, label: "", task: "Who is the supplier in contract HY-2025-011?",
        passage: "Contract No.: HY-2025-011\nSeller: Acme Robotics GmbH", quoted: "Contract No.: HY-2025-011" })).toBe(false)
    })
    test.each([
      ["a full stop after the number", "合同编号：HY-2025-011。"],
      ["a semicolon after the number", "合同编号：HY-2025-011；"],
      ["a bold name", "- **合同编号：** HY-2025-011"],
      ["a bold name with the colon outside", "**合同编号**：HY-2025-011"],
      ["a row of a two-column table", "| 合同编号 | HY-2025-011 |"],
      ["a number in code marks", "合同编号：`HY-2025-011`"],
    ])("nor with %s", (_name, quoted) => {
      // "Supplier" has no pattern of its own, so only the rule about the field can keep the passage.
      const passage = `${quoted}\n卖方是德玛机床。`
      expect(factCoversPassage({ projected: false, label: "", task: "合同编号HY-2025-011的供应商是谁？", passage, quoted })).toBe(false)
    })
    test("still replaces the passage when the number is what the question asks for", () => {
      expect(factCoversPassage({ ...number, task: "五轴加工中心采购合同的编号是多少？" })).toBe(true)
    })
  })

  describe("a quote without the amount, date or term the question asks for", () => {
    const covers = (task: string, passage: string, quoted: string) => factCoversPassage({ projected: false, label: "", task, passage, quoted })
    test.each([
      ["HY-2025-011 德玛机床合同金额是多少？", "合同 HY-2025-011 由华远与德玛机床签订。\n总价为 86 万欧元。", "合同 HY-2025-011 由华远与德玛机床签订。"],
      ["德玛机床的合同金额是多少？", "卖方：德玛机床\n合同总价：860,000", "卖方：德玛机床"],
      ["What is the contract amount for Acme Robotics?", "Seller: Acme Robotics GmbH\nThe price is EUR 860,000.", "Seller: Acme Robotics GmbH"],
      ["When does the lease with Acme Robotics start?", "Tenant: Acme Robotics GmbH\nIn effect from 1 March 2026.", "Tenant: Acme Robotics GmbH"],
      ["德玛机床是什么时候交货的？", "供应商是德玛机床。\n设备于2025年3月1日到厂。", "供应商是德玛机床。"],
      ["合同HY-2025-011的质保期多长？", "合同 HY-2025-011，设备为五轴机床。\n保修24个月。", "合同 HY-2025-011，设备为五轴机床。"],
      ["How long is the warranty for the Acme arm?", "The Acme arm ships assembled.\nDefects are repaired free for two years.", "The Acme arm ships assembled."],
      ["德玛机床的付款期限是？", "德玛机床开具发票。\n收到发票后30个工作日内支付。", "德玛机床开具发票。"],
    ])("keeps the passage: %s", (task, passage, quoted) => {
      expect(covers(task, passage, quoted)).toBe(false)
    })
    test.each([
      ["a number that looks like a date in the quote", "HY-2025-11 是什么时候签订的？", "HY-2025-11 由德玛机床供货。\n双方于 2025年3月1日 签字。", "HY-2025-11 由德玛机床供货。"],
      ["a version that looks like a date", "When was release 2025.11.3-rc given to Acme?", "Acme got release 2025.11.3-rc.\nHanded over on 1 March 2026.", "Acme got release 2025.11.3-rc."],
      ["a date with the month first", "When does the lease with Acme start?", "The tenant of the lease is Acme.\nIn effect from 03/14/2026.", "The tenant of the lease is Acme."],
      ["a date with the day first", "When does the lease with Acme start?", "The tenant of the lease is Acme.\nIn effect from 14.03.2026.", "The tenant of the lease is Acme."],
      ["a sum in words of size", "How much is the Acme order?", "The Acme order is for two robots.\nIt comes to 1.2 million dollars.", "The Acme order is for two robots."],
      ["another currency before the sum", "How much is the Acme order?", "The Acme order is for two robots.\nIt comes to CHF 860,000.", "The Acme order is for two robots."],
      ["another currency after the sum", "德玛机床的订单多少钱？", "德玛机床的订单含两台设备。\n合计 860,000 瑞士法郎。", "德玛机床的订单含两台设备。"],
      ["a currency sign", "How much is the Acme order?", "The Acme order is for two robots.\nIt comes to ₩860,000.", "The Acme order is for two robots."],
    ])("%s", (_name, task, passage, quoted) => {
      expect(covers(task, passage, quoted)).toBe(false)
    })
    test.each(["2026-03-01T10:00:00Z", "2026/3/1-2027/3/1", "2026-03-01-2027-03-01", "03/14/2026", "14.03.2026.", "2026年3月1日", "1 March 2026"])("%s in the quote is the date asked for", (date) => {
      expect(covers("When does the Acme lease start?", `The Acme lease runs from ${date}\nWritten on 2025-01-05.`, `The Acme lease runs from ${date}`)).toBe(true)
    })
    test("a calendar date is not a length of time", () => {
      expect(covers("德玛机床的质保期多长？", "德玛机床于2025年3月1日验收。\n保修24个月。", "德玛机床于2025年3月1日验收。")).toBe(false)
    })
    test("a quote that states the asked value still replaces the passage", () => {
      expect(covers("HY-2025-011合同金额是多少？", "合同编号：HY-2025-011\nHY-2025-011 合同金额为 86 万欧元。\n甲方：华远。", "HY-2025-011 合同金额为 86 万欧元。")).toBe(true)
      expect(covers("When is the Orion launch?", "The Orion launch is on March 14.\nTina owns the checklist.", "The Orion launch is on March 14.")).toBe(true)
      expect(covers("德玛机床保修多久？", "德玛机床保修24个月。\n运输由卖方负责。", "德玛机床保修24个月。")).toBe(true)
    })
    test("a passage without such a value is replaced as before", () => {
      expect(covers("When does the Orion launch start?", "The Orion launch is not scheduled.\nTina owns the checklist.", "The Orion launch is not scheduled.")).toBe(true)
    })
    test("a row of a table with several columns is a record of its own: a date of the document is not its date", () => {
      const table = "Effective date: 2026-03-01\n\n| Supplier | Agreement | Owner |\n|---|---|---|\n| Acme Robotics | Service agreement | Lin |\n| Orion | Lease | Tina |"
      expect(covers("When does the Acme Robotics service agreement expire?", table, "| Acme Robotics | Service agreement | Lin |")).toBe(true)
    })
    test("a row that states no question term, and a row of a two-column list of fields, keep the passage", () => {
      const table = "Effective date: 2026-03-01\n\n| Supplier | Agreement | Owner |\n|---|---|---|\n| Orion | Lease | Tina |"
      expect(covers("When was it signed?", table, "| Orion | Lease | Tina |")).toBe(false)
      expect(covers("When does the lease with Acme Robotics start?", "| Tenant | Acme Robotics |\n|---|---|\n| In effect from | 1 March 2026 |", "| Tenant | Acme Robotics |")).toBe(false)
    })
    test("\"when\" as a condition asks for no date", () => {
      expect(covers("What should the relay do when the cache fails?", "The relay serves stale entries if the cache fails.\nWritten on 2026-03-01.", "The relay serves stale entries if the cache fails.")).toBe(true)
    })
    // Known limits: the kind of value is compared, not which value it is, and a person's name has no pattern. A change
    // that fixes one of these should change its expectation on purpose.
    test("known limits: a wrong value of the right kind, and who-questions, still replace the passage", () => {
      expect(covers("德玛机床合同金额是多少？", "德玛机床合同定金为 8 万欧元。\n总价 86 万欧元。", "德玛机床合同定金为 8 万欧元。")).toBe(true)
      expect(covers("Who approved the Orion purchase?", "The Orion purchase was urgent.\nSigned off: Lin.", "The Orion purchase was urgent.")).toBe(true)
    })
  })

  describe("a question for a reason", () => {
    const passage = "# Coffee corner\n\nA small machine by the door, two kinds of coffee.\n\nDropped on 9 April: the machine needs the north wall.\n"
    const input = { projected: false, label: "/Ideas/Coffee corner.md\nCoffee corner.md", passage, quoted: "A small machine by the door, two kinds of coffee." }
    test("keeps the passage when the quote leaves out a sentence, which may be the reason", () => {
      expect(factCoversPassage({ ...input, task: "Why is there no coffee machine in the kiosk?" })).toBe(false)
      expect(factCoversPassage({ ...input, task: "What was the reason for dropping the coffee machine?" })).toBe(false)
      const zh = { projected: false, label: "/ideas/coffee.md", passage: "门边放一台小咖啡机。\n4 月 9 日取消：北墙要放书架。", quoted: "门边放一台小咖啡机。" }
      expect(factCoversPassage({ ...zh, task: "为什么没有咖啡机？" })).toBe(false)
      expect(factCoversPassage({ ...zh, task: "咖啡机放在哪？" })).toBe(true)
    })
    test("is replaced when nothing but the title is left out, and other questions as before", () => {
      expect(factCoversPassage({ ...input, task: "Why is there no coffee machine?", passage: "Coffee corner\nNo coffee machine: the north wall is for books.", quoted: "No coffee machine: the north wall is for books." })).toBe(true)
      expect(factCoversPassage({ ...input, task: "Which coffee machine did we look at?" })).toBe(true)
      expect(factCoversPassage({ ...input, task: "What is the reason code of the coffee machine?" })).toBe(true)
    })
  })

  test("terms in headings and in the path are context, not content", () => {
    expect(factCoversPassage({ ...base, task: "orion launch date", label: "/orion/plan.md\nplan.md", passage: "# Orion launch\nThe launch date is 2026-12-01.", quoted: "The launch date is 2026-12-01." })).toBe(true)
  })
})

function hit(content: string, overrides: Partial<ChunkHit> = {}): ChunkHit {
  return {
    chunk_id: "chk_1", entry_id: "ent_1", version_id: "ver_1", seq: 0, text: content, title: "cache.md", source_type: "file",
    source_id: null, space_id: "spc_1", tier: "knowledge", content_role: null, user_relation: null, relation_reason: null, score: 0.9,
    context: { content, currentVersionId: "ver_1" } as NonNullable<ChunkHit["context"]>,
    locator: { page: null, startMs: null, endMs: null, charStart: 0, charEnd: Buffer.byteLength(content), modality: null, dom: null } as NonNullable<ChunkHit["locator"]>,
    ...overrides,
  }
}

describe("knowledgeHits", () => {
  const content = "## Cache\nThe cart cache TTL is 300 seconds. Eviction is LRU.\n"
  const memory = { id: "distill:ent_1:ttl", kind: "decision", text: "Cart cache TTL is 300 s" }
  const facts = new Map([[memory.id, { quotes: ["The cart cache TTL is 300 seconds"], files: 2, independent: 1 }]])
  const run = (task: string, hits: readonly ChunkHit[], eligible = true) => knowledgeHits({
    task, hits, factMemories: new Map([["chk_1", memory]]), facts, eligible: () => eligible, label: () => "",
  })

  test("narrows the hit to the quote's byte range and marks it", () => {
    const result = run("cart cache TTL", [hit(content)])
    const narrowed = result.hits[0]
    expect(narrowed?.text).toBe("The cart cache TTL is 300 seconds")
    const start = Buffer.byteLength("## Cache\n")
    expect(narrowed?.locator).toMatchObject({ charStart: start, charEnd: start + Buffer.byteLength("The cart cache TTL is 300 seconds") })
    expect(result.marks.get("chk_1")).toEqual({ factId: memory.id, files: 2, independent: 1 })
  })

  test("keeps the passage only when both copies of the quote start in the chunk", () => {
    const quote = "The cart cache TTL is 300 seconds."
    const archive = `# Archive 📝\n${quote}\n\n`
    const approved = `# Approved ✅\n${quote}\n`
    const whole = hit(archive + approved)
    const both = run("cart cache TTL", [whole])
    expect(both.marks.size).toBe(0)
    expect(both.hits[0]).toBe(whole)

    const start = Buffer.byteLength(archive + "# Approved ✅\n")
    const through = (end: number) => ({ ...whole, text: Buffer.from(whole.text).subarray(0, end).toString(), locator: { ...whole.locator!, charEnd: end } })
    expect(run("cart cache TTL", [through(start + 1)]).marks.size).toBe(0)
    expect(run("cart cache TTL", [through(start)]).marks.size).toBe(1)

    const second = { ...whole, text: approved, locator: { ...whole.locator!, charStart: Buffer.byteLength(archive) } }
    const narrowed = run("cart cache TTL", [second])
    expect(narrowed.marks.size).toBe(1)
    expect(narrowed.hits[0]?.locator?.charStart).toBe(start)
  })

  test("leaves the hit when the quote is not in the chunk's range, the fact is unknown, or the hit is not eligible", () => {
    const outside = hit(content, { locator: { page: null, startMs: null, endMs: null, charStart: 0, charEnd: 8, modality: null, dom: null } as NonNullable<ChunkHit["locator"]> })
    for (const result of [run("cart cache TTL", [outside]), run("cart cache TTL", [hit(content)], false)]) {
      expect(result.marks.size).toBe(0)
      expect(result.hits[0]?.text).toBe(content)
    }
    const unknown = knowledgeHits({ task: "cart cache TTL", hits: [hit(content)], factMemories: new Map([["chk_1", memory]]), facts: new Map(), eligible: () => true, label: () => "" })
    expect(unknown.marks.size).toBe(0)
    expect(unknown.hits[0]?.text).toBe(content)
  })
})

describe("knowledgeHits with a fact that rests on several quotes", () => {
  // acceptance test: “马天豹的儿子叫什么名字？”. The fact's first quote names the father, its second the son
  // (as 孽子, so no task term points at that sentence).
  const story = "大成忙又请问。姓沈的异人答道：“你那对头，便是号称中条三雄中的头一个，虎爪山王马天豹。此人久已不出走动。他那孽子马雄，几次想要重理旧业。”大成听了大惊。后来的事另是一段。"
  const memory = { id: "distill:ent_1:ma", kind: "profile", text: "虎爪山王马天豹的孽子马雄想重理旧业。" }
  const run = (quotes: readonly string[], overrides: Partial<ChunkHit> = {}) => knowledgeHits({
    task: "马天豹的儿子叫什么名字？", hits: [hit(story, overrides)], factMemories: new Map([["chk_1", memory]]),
    facts: new Map([[memory.id, { quotes, files: 1, independent: 1 }]]), eligible: () => true, label: () => "",
  })

  test("the item spans from the first quote to the last, so it shows everything the statement rests on", () => {
    const result = run(["虎爪山王马天豹", "他那孽子马雄，几次想要重理旧业"])
    expect(result.marks.size).toBe(1)
    expect(result.hits[0]?.text).toBe("虎爪山王马天豹。此人久已不出走动。他那孽子马雄，几次想要重理旧业")
    const start = Buffer.byteLength(story.slice(0, story.indexOf("虎爪山王马天豹")))
    expect(result.hits[0]?.locator).toMatchObject({ charStart: start, charEnd: start + Buffer.byteLength(result.hits[0]?.text ?? "") })
    // The order of the quotes does not matter.
    expect(run(["他那孽子马雄，几次想要重理旧业", "虎爪山王马天豹"]).hits[0]?.text).toBe(result.hits[0]?.text)
  })

  test("keeps the passage when a second supporting quote starts in the chunk and ends beyond it", () => {
    const text = story.slice(0, story.indexOf("，几次"))
    const second = "他那孽子马雄，几次想要重理旧业"
    const result = run(["虎爪山王马天豹", second], {
      text, locator: { ...hit(story).locator!, charEnd: Buffer.byteLength(text) },
    })
    expect(result.marks.size).toBe(0)
    expect(contextPassages(result.hits)[0]?.text).toContain(second)
  })

  test("a quote outside the chunk is not shown: the item is the quotes that lie in the chunk", () => {
    const cut = Buffer.byteLength(story.slice(0, story.indexOf("他那孽子")))
    const result = run(["虎爪山王马天豹", "他那孽子马雄，几次想要重理旧业"], {
      locator: { page: null, startMs: null, endMs: null, charStart: 0, charEnd: cut, modality: null, dom: null } as NonNullable<ChunkHit["locator"]>,
    })
    expect(result.marks.size).toBe(1)
    expect(result.hits[0]?.text).toBe("虎爪山王马天豹")
  })

  test("a single quote is narrowed as before", () => {
    const result = run(["虎爪山王马天豹"])
    expect(result.hits[0]?.text).toBe("虎爪山王马天豹")
  })
})

describe("knowledgeHits across joined paragraphs", () => {
  const memory = { id: "distill:ent_1:date", kind: "decision", text: "The release moved from March 5 to March 3." }
  const run = (content: string, quotes: readonly string[], count = 1) => {
    const spans = chunkSpans(content)
    expect(spans).toHaveLength(count)
    const span = spans[0]!
    expect(span.start).toBe(0)
    const chunk = hit(content, {
      locator: { ...hit(content).locator!, charEnd: Buffer.byteLength(content.slice(0, span.end)) },
      text: span.text, projection: { kind: "fact", fact_id: memory.id, statement: memory.text },
    })
    return knowledgeHits({
      task: "How did the release date change?", hits: [chunk], factMemories: new Map([[chunk.chunk_id, memory]]),
      facts: new Map([[memory.id, { quotes, files: 1, independent: 1 }]]), eligible: () => true, label: () => "",
    })
  }

  test("keeps a correction quoted across a paragraph break that chunking rewrites", () => {
    const old = "Ship March 5."
    const correction = "Correction.\n\nShip March 3."
    for (const gap of ["\n\n\n", "\r\n\r\n", "\n\n　　"]) {
      const content = old + "\nCorrection." + gap + "Ship March 3.\nUnrelated."
      const [span] = chunkSpans(content)
      expect(span?.text).toContain(correction)
      expect(content).not.toContain(correction)
      for (const quotes of [[old, correction], [correction, old]]) {
        const result = run(content, quotes)
        expect(result.marks.size).toBe(0)
        expect(contextPassages(result.hits)[0]?.text).toContain("Ship March 3.")
      }
    }
  })

  test("keeps a correction when the overlap joins it to the next paragraph", () => {
    const old = "Ship March 5.", correction = "Correction.\nShip March 3."
    const quote = correction + "\n\nConfirmed."
    for (const archive of ["", "# Archive\n" + quote + "\n"]) {
      const before = "Background. ".repeat(38) + "\n" + archive + "# Approved\n" + old + "\n" + correction
      const content = before + "\n\n\nConfirmed.\n" + "Follow-up. ".repeat(11) + "End."
      const [first, next] = chunkSpans(content)
      expect(first?.end).toBe(before.length)
      expect(next?.text).toContain(quote)
      for (const quotes of [[old, quote], [quote, old]]) {
        const result = run(content, quotes, 2)
        expect(result.marks.size).toBe(0)
        expect(contextPassages(result.hits)[0]?.text).toBe(before)
      }
      expect(run(content, [old, correction + "\n\nDifferent."], 2).marks.size).toBe(1)
      expect(run(content, [old, "Confirmed.\nFollow-up."], 2).marks.size).toBe(1)
    }
  })

  test("keeps a correction when chunking turns a lone carriage return into a newline", () => {
    const old = "Ship March 5.", quote = "Correction.\nShip March 3."
    const rawQuote = "Correction.\rShip March 3."
    const content = old + "\n" + rawQuote + "\nUnrelated."
    expect(chunkSpans(content)[0]?.text).toContain(quote)
    expect(run(content, [old, quote]).marks.size).toBe(0)
    expect(run(content, [old, rawQuote]).marks.size).toBe(1)
  })

  test("keeps both copies if only one paragraph break matches the quote in the file", () => {
    const quote = "Correction.\n\nShip March 3."
    const content = "Archive.\n" + quote + "\nApproved.\nCorrection.\n\n\nShip March 3."
    const [span] = chunkSpans(content)
    expect(span!.text.split(quote)).toHaveLength(3)
    const result = run(content, [quote])
    expect(result.marks.size).toBe(0)
    expect(contextPassages(result.hits)[0]?.text).toContain("Approved.")
  })
})

describe("knowledgeHits in a text wrapped at a column", () => {
  const shown = (content: string, quote: string, task = "cart cache", overrides: Partial<ChunkHit> = {}): string => {
    const memory = { id: "distill:ent_1:one", kind: "summary", text: quote }
    const result = knowledgeHits({
      task, hits: [hit(content, overrides)], factMemories: new Map([["chk_1", memory]]),
      facts: new Map([[memory.id, { quotes: [quote], files: 1, independent: 1 }]]), eligible: () => true, label: () => "",
    })
    expect(result.marks.size).toBe(1)
    const item = result.hits[0]!
    // The locator and the text name the same range, and packing shows exactly that range.
    const text = contextPassages([item])[0]!.text
    expect(Buffer.from(content).subarray(item.locator!.charStart!, item.locator!.charEnd!).toString("utf8")).toBe(item.text)
    return text
  }

  test("a quote that ends at the line break gets the rest of its sentence, and nothing after it", () => {
    const content = "购物车 notes\n\nThe cart cache is dropped because a change and its mail could not be saved in one\ntransaction. It took a week.\n\nLater text.\n"
    const whole = "The cart cache is dropped because a change and its mail could not be saved in one\ntransaction."
    expect(shown(content, "The cart cache is dropped because a change and its mail could not be saved in one")).toBe(whole)
    expect(shown(content, "The cart cache is dropped")).toBe(whole)
    expect(shown(content.replaceAll("\n", "\r\n"), "The cart cache is dropped")).toBe(whole.replace("\n", "\r\n"))
  })

  test("a quote from a later line gets the start of its sentence, over several lines", () => {
    const content = "It was late. The reads of\nthe cart cache are slow when the\nworker restarts. Nobody saw it.\n"
    expect(shown(content, "the cart cache are slow when the")).toBe("The reads of\nthe cart cache are slow when the\nworker restarts.")
    expect(shown("- item one\n- The cart cache is slow when the\n  worker restarts\n- item three\n", "The cart cache is slow when the")).toBe("- The cart cache is slow when the\n  worker restarts")
  })

  test.each([
    ["a blank line", "The cart cache is warm\n\nOther text"],
    ["a list item", "- The cart cache is warm\n- Other text"],
    ["a numbered item", "The cart cache is warm\n1. Other text"],
    ["a heading before", "# Other text\nThe cart cache is warm"],
    ["a heading after", "The cart cache is warm\n## Other text"],
    ["a table row", "| The cart cache is warm | yes |\n| Other text | no |"],
    ["a quotation", "The cart cache is warm\n> Other text"],
    ["a rule", "Other text\n---\nThe cart cache is warm"],
    ["a field", "State: The cart cache is warm\nOwner: Other text"],
    ["a line break the writer set", "The cart cache is warm  \nOther text"],
    ["a sentence that ended", "The cart cache is warm.\nOther text"],
    ["a line of code", "```\nThe cart cache is warm\nOther text\n```"],
  ])("does not reach over %s", (_name, content) => {
    const text = shown(content, "The cart cache is warm")
    expect(text).toContain("The cart cache is warm")
    expect(text).not.toContain("Other text")
  })

  test("never reaches past the passage it replaces", () => {
    const first = "The cart cache is slow when the\n"
    const locator = { page: null, startMs: null, endMs: null, charStart: 0, charEnd: Buffer.byteLength(first), modality: null, dom: null } as NonNullable<ChunkHit["locator"]>
    expect(shown(`${first}worker restarts.\n`, "The cart cache is slow", "cart cache", { locator })).toBe(first.trim())
  })
})

describe("the sample questions of the Space templates", () => {
  // The starter asks these with a stand-in model whose facts are single sentences and lines of the file. Whichever of
  // them the passage carries, the sentence that answers the question has to be in the item, whole.
  const root = join(import.meta.dirname, "../../../../../templates/spaces")
  const flat = (text: string): string => text.replace(/\s+/gu, " ").trim()
  const cases = ["agent-team", "project-memory", "second-brain"].flatMap((template) =>
    (JSON.parse(readFileSync(join(root, template, "template.json"), "utf8")) as { questions: { ask: string; file: string; answer: string }[] })
      .questions.map((question) => ({ template, ...question })))

  test.each(cases)("$template: $ask", ({ template, ask, file, answer }) => {
    const content = readFileSync(join(root, template, "files", file), "utf8")
    const title = file.split("/").at(-1)!
    let asked = 0
    for (const span of chunkSpans(content)) {
      const locator = { page: null, startMs: null, endMs: null, charStart: Buffer.byteLength(content.slice(0, span.start)), charEnd: Buffer.byteLength(content.slice(0, span.end)), modality: null, dom: null } as NonNullable<ChunkHit["locator"]>
      const passage = hit(content, { text: span.text, title, locator })
      if (!flat(contextPassages([passage])[0]!.text).includes(flat(answer))) continue
      const quotes = content.slice(span.start, span.end).split(/(?<=[.!?。！？])\s+|\n+/u)
        .map((line) => line.replace(/^[\s>*-]+/u, "").replace(/^\d+[.)]\s+/u, "").trim()).filter((line) => line.length > 15 && !line.startsWith("#"))
      for (const quote of quotes) {
        asked += 1
        const memory = { id: "distill:ent_1:one", kind: "summary", text: quote }
        const { hits } = knowledgeHits({
          task: ask, hits: [passage], factMemories: new Map([["chk_1", memory]]),
          facts: new Map([[memory.id, { quotes: [quote], files: 1, independent: 1 }]]), eligible: () => true, label: () => `${file}\n${title}`,
        })
        expect(flat(contextPassages(hits)[0]!.text), `with the fact "${quote}"`).toContain(flat(answer))
      }
    }
    expect(asked).toBeGreaterThan(0)
  })
})

describe("compact rendering", () => {
  const item = { entry_id: "ent_1", title: "cache.md", text: "The cart cache TTL is 300 seconds.", citation_id: "c1", source: "knowledge", path: "/design/cache.md", detail: "full" }
  test("a knowledge item writes its statement as Fact, with source counts when stated in several files", () => {
    expect(compactItemBlock({ ...item, selected_by: "knowledge", memory: { text: "Cart cache TTL is 300 s", sources: { files: 3, independent: 2 } } }))
      .toBe("[c1] /design/cache.md\nThe cart cache TTL is 300 seconds.\nFact: Cart cache TTL is 300 s · in 3 files, 2 independent")
    expect(compactItemBlock({ ...item, selected_by: "knowledge", memory: { text: "Cart cache TTL is 300 s", sources: { files: 1, independent: 1 } } }))
      .toBe("[c1] /design/cache.md\nThe cart cache TTL is 300 seconds.\nFact: Cart cache TTL is 300 s")
  })
  test("a statement that only repeats its quote is not written again unless it adds counts", () => {
    expect(compactItemBlock({ ...item, selected_by: "knowledge", memory: { text: "The cart cache TTL is 300 seconds", sources: { files: 1, independent: 1 } } }))
      .toBe("[c1] /design/cache.md\nThe cart cache TTL is 300 seconds.")
    expect(compactItemBlock({ ...item, selected_by: "knowledge", memory: { text: "the cart cache TTL is 300 seconds", sources: { files: 2, independent: 1 } } }))
      .toBe("[c1] /design/cache.md\nThe cart cache TTL is 300 seconds.\nFact: as quoted · in 2 files, 1 independent")
  })
  test("other items keep the Memory line", () => {
    expect(compactItemBlock({ ...item, selected_by: "task", memory: { text: "Cart cache TTL is 300 s" } })).toContain("\nMemory: Cart cache TTL is 300 s")
  })
})
