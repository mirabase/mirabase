import { describe, expect, test } from "vitest"

import type { ChunkHit } from "../chunk-hit.js"
import { asksForRecent, changesInOwnPlace } from "./recent-changes.js"

const NOW = new Date("2026-12-09T03:00:00.000Z")
const asks = (task: string): boolean => asksForRecent(task, NOW, "Asia/Shanghai")

describe("tasks that ask for what is recent, new or changed", () => {
  test.each([
    "What changed recently?", "what's new in the wiki", "What is new?", "List the new files", "which notes were added", "recent decisions on pricing",
    "Summarize the changes to the lease", "the latest pricing", "what did we write yesterday", "what happened last week", "What did I just save?",
    "how did the rent change", "what have I been working on lately", "which documents were updated",
    "Any new contracts?", "list the modified files", "what happened in the past week", "the last 3 days", "Give me an update on the lease", "catch me up",
    "What did Bob change?", "What did Bob edit?", "What did we add?", "What have we uploaded?", "Did the total rent amount change?", "Has the rent been updated?",
    "Who updated the lease?", "Who has just added this?", "the files we uploaded", "What got edited?", "any edits to the lease?", "the deleted files",
    "Is there anything new about it?", "anything new on the total rent amount?", "List the new leases.", "Show me the new rental contracts", "What are the new leases?",
    "What new leases do we have?", "Is there a newer version?", "any news on the lease", "What's different now?", "Update me on the lease", "What has been going on?",
    "notes since Monday", "the meeting last Friday", "two days ago", "an hour ago", "a week ago", "this morning's meeting", "last night's notes", "the last few hours", "my last note", "what did I add just now",
  ])("%s", (task) => { expect(asks(task)).toBe(true) })

  test.each([
    "最近改了什么", "改了哪些文件", "新增了哪些文件", "有什么新内容", "这几天写了什么", "昨天讨论的方案", "上周的会议记录", "刚存的那篇", "最近存了什么",
    "最近一次体检结果", "最新的报价", "租约有什么变化", "刚写的笔记", "今天更新了什么", "最近7天的进展", "租金的历史",
    "有没有新合同", "新签的合同", "动过哪些文件", "谁动了预算表", "调整了什么", "过去三天写的", "近一周的会议", "项目有什么进展",
    "添加了哪些文件？", "上传了哪些文件？", "加了哪些文件？", "增加了哪些文件", "编辑过的文件", "删除了哪些文件", "修订了哪些条款", "写了哪些笔记", "多了什么",
    "昨晚写了什么内容？", "昨日的会议内容？", "今早写的", "三天前写的", "一小时前", "过去24小时", "近几天", "从周一开始写的", "刚收到的邮件",
    "有新消息吗？", "新合同有哪些", "新的合同有哪些", "列出新合同", "新收到的合同", "有新合同吗", "和之前有什么不一样", "合同改成什么了", "条款换了吗", "哪些笔记是新的",
    // `这篇` is the entry just saved, as in the save-time rules.
    "这篇合同的金额是多少？",
  ])("%s", (task) => { expect(asks(task)).toBe(true) })

  test.each([
    "最近改了什麼", "改了哪些檔案", "變更了什麼內容？", "有什麼變化內容？", "這幾天寫了什麼", "上週的會議", "剛存的那篇", "有沒有新合約", "過去三天", "動過哪些檔案",
    "調整了什麼", "誰動了預算表", "刪除了哪些檔案", "編輯過的筆記", "剛剛上傳的", "新簽的合約", "這篇講什麼", "租金的歷史",
  ])("in Traditional Chinese: %s", (task) => { expect(asks(task)).toBe(true) })
})

describe("tasks that do not", () => {
  test.each([
    "What is the total rent amount of the Quokka lease?", "For the annex, what is the rent, and who signed it?", "Who owns the project now?",
    "What is the approval limit of the travel policy?", "What did we earn last year?", "New York office address", "renewal terms",
    "the new hire policy", "How many days does the past tenant have to pay?", "the last page of the contract",
    "How often are software updates released?", "How often does the price change?", "the software updates policy", "What are the changes in working capital?",
    "How do I report changes of address?", "When is the last day to pay?", "What happens in the last week of the notice period?", "Do we have any New York contracts?",
    "What is the new office address?", "What does the tenant have to update?", "How long ago was it signed?", "The contract was signed three years ago",
    "What is different between the two plans?",
    "Who has permission to delete files?", "Which employees have the right to edit the budget?",
  ])("%s", (task) => { expect(asks(task)).toBe(false) })

  test.each([
    "租约的总租金是多少", "这个项目眼下归谁管？", "目前的审批限额是多少", "去年的营收", "离我最近的地铁站", "采购合同的付款截止时间是什么时候？", "新疆分公司的地址", "新合同的金额是多少", "附近三天内能送到的仓库", "启动了哪些设备",
    "合同更新频率是多少？", "合同多久更新一次？", "价格表每三个月更新一次吗", "变更控制流程是什么", "变更管理负责人是谁", "合同变更需要谁审批", "气候变化政策", "变化率怎么算", "改过期票的手续费",
    "有什么新员工福利", "合同里写了什么", "谁参加了会议", "到期日三天前通知谁", "周一到周五的营业时间", "從週一到週五幾點開門", "更新頻率是多少", "變更流程是什麼", "目前日期格式",
    "新合同的条款有哪些", "重新开户有什么要求", "创新项目有哪些", "取消预订需要三天前通知吗", "請至少三天前申請",
  ])("%s", (task) => { expect(asks(task)).toBe(false) })
})

test("the phrases with another meaning do not hide a question about changes next to them", () => {
  expect(asks("How often are software updates released, and what changed in the policy?")).toBe(true)
  expect(asks("变更管理流程最近改了什么")).toBe(true)
  expect(asks("更新频率调整了吗")).toBe(true)
  expect(asks("How often is it reviewed, and what changed?")).toBe(true)
  expect(asks("What happened in the last week for Quokka?")).toBe(true)
  expect(asks("每周更新了什么")).toBe(true)
  expect(asks("每个人更新了什么")).toBe(true)
})

test("a long task without such a question is read in linear time", () => {
  const started = performance.now()
  expect(asks("what the tenant did has the how often of a new office 新合同的条款 每隔 ".repeat(5_000))).toBe(false)
  expect(performance.now() - started).toBeLessThan(2_000)
})

describe("the place of a recent change without rerank scores", () => {
  // The placement reads only the chunk id and the score.
  const hit = (chunk_id: string, score: number): ChunkHit => ({ chunk_id, score } as ChunkHit)
  const order = new Map(["a", "b", "c"].map((id, index) => [id, index]))
  const placed = (hits: readonly ChunkHit[], changes: readonly string[]) => changesInOwnPlace(hits, new Set(changes), order).map((found) => [found.chunk_id, found.score])

  test("one the search found stands where its score puts it, and an equal score is no advantage", () => {
    expect(placed([hit("c", 0.01), hit("a", 0.03), hit("b", 0.02)], ["c"])).toEqual([["a", 0.03], ["b", 0.02], ["c", 0.01]])
    expect(placed([hit("b", 0.02), hit("a", 0.02), hit("c", 0.01)], ["b"])).toEqual([["a", 0.02], ["b", 0.02], ["c", 0.01]])
    expect(placed([hit("a", 0.03), hit("b", 0.02)], ["a"])).toEqual([["a", 0.03], ["b", 0.02]])
  })

  test("one the search did not find loses its full score and goes last", () => {
    expect(placed([hit("new", 1), hit("a", 0.03), hit("b", 0.02)], ["new"])).toEqual([["a", 0.03], ["b", 0.02], ["new", 0]])
  })
})
