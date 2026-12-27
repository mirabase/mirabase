import { detectRecencyIntent, parseTimeHintInZone } from "../answer-dates.js"
import type { ChunkHit } from "../chunk-hit.js"
import { RECENT_DAYS, recentWordsWindow } from "../recent-words.js"
import { timeModeOf } from "./plan.js"

/**
 * Whether a task asks for what is recent, new or changed. Only then do the files saved in the last days stand before
 * the rest without a relevance score; otherwise they take the rank they earn (`changesInOwnPlace`).
 *
 * The time words, the save-time questions (`刚存的`, "just saved", and `这篇`, which those rules read as the entry just
 * saved) and the questions about how something changed are read by the rules that already exist for them, in Chinese and
 * English. The lists here add what those rules leave out: a question about changes or new files (`改了哪些文件`, "what did
 * Bob change"), and more ways to name the last days (`昨晚`, "two days ago").
 *
 * The two mistakes do not weigh the same. A question that is missed can lose the new files it asks for, one that is
 * taken in wrongly only keeps the order it always had. So the lists read widely, and `OTHER_MEANING` takes out the
 * frequent phrases in which the words mean something else. Not included, because they ask for what holds or what a text
 * says, which may be years old: "now", `目前`, "the new policy", `合同里写了什么`.
 */
const CHANGED = "(?:changed|edited|modified|revised|updated|added|uploaded|removed|deleted|replaced|renamed)"
const CHANGED_OR_NEW = new RegExp([
  "\\b(?:recent|latest|newest|newer|newly|changed|changes|updates|change\\s?log)\\b",
  // "What did Bob change", "has the rent been updated", "who added it", "the files we uploaded".
  "\\bdid\\b[^.?!\\n]{1,80}?\\b(?:change|edit|modify|revise|update|add|upload|remove|delete|replace|rename)\\b",
  `\\b(?:has|have|had)\\b[^.?!\\n]{1,80}?\\b${CHANGED}\\b`,
  `\\b(?:who|I|we)\\s+(?:(?:has|have|had|just|last|recently|also)\\s+)*${CHANGED}\\b`,
  `\\b(?:was|were|been|got|just)\\s+(?:${CHANGED}|written|created)\\b`,
  "\\b(?:any|what|which|recent)\\s+(?:edits|revisions|modifications|additions)\\b",
  `\\b(?:new|${CHANGED})\\s+(?:files?|notes?|documents?|docs?|entries|entry|pages?|items?|additions?|material)\\b`,
  // "What's new", "anything new", "any new contracts", "list the new leases".
  "\\bwhat(?:['’]s|\\s+is|\\s+are|\\s+was)?\\s+new\\b",
  "\\b(?:any|which|(?:any|some)thing(?:\\s+else)?)\\s+new\\b",
  "\\b(?:what|list|show|see|find|give|get|summari[sz]e|review|are|many)\\s+(?:(?:me|us|all|of|the|our|my)\\s+)*new\\s+(?:[\\p{L}-]+\\s+){0,2}?[\\p{L}-]{2,}(?<!s)s\\b",
  "\\b(?:any|latest)\\s+news\\b|\\bnews\\s+(?:on|about|from)\\b|\\bwhat(?:['’]s|\\s+is|\\s+has\\s+been)\\s+(?:been\\s+)?(?:happening|going\\s+on)\\b",
  "\\bwhat(?:['’]s|\\s+is)\\s+different\\b(?!\\s+between\\b)",
  "\\ban\\s+update\\s+(?:on|about|from)\\b|\\bstatus\\s+update\\b|\\bupdate\\s+(?:me|us)\\b|\\bup\\s+to\\s+speed\\b|\\bcatch\\s+(?:me|us)\\s+up\\b|\\bdid\\s+(?:I|we)\\s+miss\\b",
  // The last days: "the last 3 days", "two days ago", "since Monday", "this morning".
  "\\b(?:past|last)\\s+(?:(?:\\d+|two|three|four|five|six|seven|few|couple\\s+of)\\s+)?(?:hours?|days?|weeks?)\\b|\\bpast\\s+month\\b",
  "\\b(?:(?:\\d+|an?|one|two|three|four|five|six|seven|eight|nine|ten|few|couple\\s+of)\\s+(?:minutes?|hours?)|(?:[1-7]|a|one|two|three|four|five|six|seven|few|couple\\s+of)\\s+days?|(?:a|one)\\s+week)\\s+ago\\b",
  "\\b(?:since|last)\\s+(?:last\\s+)?(?:mon|tues|wednes|thurs|fri|satur|sun)day\\b",
  "\\bthis\\s+(?:morning|afternoon|evening)\\b|\\btonight\\b|\\blast\\s+(?:night|evening)\\b|\\bjust\\s+now\\b",
  "\\b(?:my|the)\\s+last\\s+(?:files?|notes?|documents?|docs?|entry|upload)\\b(?!\\s+(?:of|in)\\b)",
].join("|"), "iu")
const CHANGED_OR_NEW_ZH = new RegExp([
  "最新|最近的?(?:一|那|这|几)?(?:次|回|篇|条|封|份|场|个|版|期)",
  "改动|变动|变更|变化|更新|进展|动静",
  "(?:改|变|调整|编辑|修订|更?换|替换|删除?|移除|增加|添加|补充|上传)(?:了|过(?!期))|(?<![参更])加了|(?<![宣流遗])传了|多了(?:哪|什么|啥)|改成(?:了|什么|啥)",
  "(?:编辑|修改|修订|更改|删除)(?:记录|内容)|写(?:了|过)(?:哪些|什么|啥)(?:文件|文档|笔记|档案|文章)",
  "谁动(?:了|过)|(?<![启运活推驱])动(?:了|过)(?:哪|什么)",
  "(?:和|跟|与|比)(?:之前|以前|原来|上次|上一?版|旧版)",
  "新增|新加|新建|新写|新上传|新近|新签|新(?:的)?(?:文件|文档|笔记|资料|档案|条目|内容|消息|动态)|新(?:来|到|出|写|存|发布|收到)的",
  "(?:什么|哪些|啥|有没有|有无|有何)新|有新[^，。？！,.?!\\n]{0,12}吗",
  "新的?[^的，。？！,.?!\\n]{1,8}(?:有哪|有什么|有多少|是哪些)|(?:列出|列一下|汇总|看看)(?:一下|所有|全部|的)*新|哪[^，。？！,.?!\\n]{1,8}是新的",
  // The last days: `刚收到的`, `昨晚`, `三天前`, `近几天`, `从周一`.
  "刚刚|刚才|刚(?:写|改|加|建|传|更新|上传|收到|签|开完|发|编辑|删|拿到)",
  "昨晚|昨夜|昨日|今日|今早|今晨|今晚|这(?:个)?(?:星期|礼拜)|上(?:个)?礼拜",
  "(?<![\\d十百期日始束])(?:(?:\\d{1,2}|[一二两三四五六七八九十几半])个?(?:分钟|小时|钟头)|(?:[1-7一二两三四五六七几])天|一(?:周|个?星期))(?:之|以)?前(?!通知|告知|申请|预约|提出|提交|取消)",
  "(?:过去|(?<![附接将靠])近)(?:(?:\\d+|[一二两三四五六七八九十几半])个?(?:小时|天|日|周|星期)|[一半1]个?月)",
  "(?:从|自)(?:上?周|(?:上个?)?(?:星期|礼拜))[一二三四五六日天](?![到至])",
].join("|"), "u")

/** Phrases in which a word of the lists means something else. They are taken out, and the rest of the task is read. */
const OTHER_MEANING = new RegExp([
  "\\bnew\\s+(?:york|zealand|jersey|orleans|delhi|hampshire|mexico|england|south\\s+wales|caledonia|guinea)\\b",
  "\\bhow\\s+(?:often|frequently)\\b[^,.?!\\n]{0,80}?\\b(?:changed?|changes|updated?|updates)\\b",
  "\\b(?:software|system|security|firmware|driver|automatic)\\s+updates\\b|\\bupdates\\s+(?:policy|schedule|process|procedure)\\b",
  "\\bchanges\\s+(?:in\\s+(?:working\\s+capital|equity|accounting|control)|of\\s+(?:address|control|name|ownership))\\b",
  "\\blast\\s+(?:day\\s+(?:of|to|for|on\\s+which)|week\\s+of)\\b",
  "更新(?:的)?(?:频率|周期|机制|策略|间隔)|(?:多久|每隔?(?:\\d+|[一二两三四五六几半])?个?(?:小时|天|周|星期|月|季度?|年))(?:会|才|要)?(?:更新|变更)(?!了|过|的)",
  "变更(?:的)?(?:控制|管理|流程|审批|申请|手续|程序|登记)|变更(?=需|须|应|怎么|如何)|变化率|气候变化",
  "(?:重|创|翻|全|革|崭)新",
  "新(?:员工|人|手(?!机)|生(?!产))(?!有|是|名单)|新(?:疆|加坡|西兰|德里|泽西|能源|媒体|零售)",
].join("|"), "giu")

/**
 * Traditional characters of the words read here and in the rules this file calls, each with the Simplified one that
 * the lists are written in. Only for this decision; the search still gets the task as it was written.
 */
const TRADITIONAL: ReadonlyMap<string, string> = new Map((
  "變变 動动 進进 調调 這这 週周 剛刚 過过 沒没 檔档 幾几 兩两 個个 內内 條条 筆笔 記记 錄录 資资 來来 簽签 傳传 寫写 麼么 誰谁 時时 間间 " +
  "陣阵 離离 後后 從从 現现 還还 歷历 經经 圖图 鏈链 連连 結结 張张 裡里 訂订 編编 輯辑 刪删 換换 發发 報报 區区 別别 樣样 嗎吗 啟启 運运 " +
  "驅驱 會会 議议 項项 開开 儲储 種种 應应 須须 頻频 機机 審审 請请 續续 員员 媒媒 體体 繼继 舊旧 與与 將将 遺遗 類类 麽么 溫温 緩缓 參参"
).split(" ").map((pair) => [pair.slice(0, 1), pair.slice(1)]))
const simplified = (task: string): string => task.replace(/\p{Script=Han}/gu, (char) => TRADITIONAL.get(char) ?? char)

const DAY_MS = 86_400_000
/** How far back a stated period may end and still reach the files saved in the last days (`CHANGE_WINDOW`). */
const CHANGE_DAYS = 7

export function asksForRecent(asked: string, now: Date, timeZone: string): boolean {
  const task = simplified(asked).replace(OTHER_MEANING, " ")
  if (CHANGED_OR_NEW.test(task) || CHANGED_OR_NEW_ZH.test(task) || timeModeOf(task, false) === "timeline") return true
  if (recentWordsWindow(task, now) !== undefined || detectRecencyIntent(task, now, timeZone) !== undefined) return true
  // A stated period: `昨天`, "last week". `去年` and `今年` are not the recent past.
  const stated = parseTimeHintInZone(task, now, timeZone)
  if (stated?.from === undefined) return false
  const ends = stated.to === undefined ? now.getTime() : Date.parse(stated.to)
  return ends > now.getTime() - CHANGE_DAYS * DAY_MS && Date.parse(stated.from) >= now.getTime() - (RECENT_DAYS + 1) * DAY_MS
}

/**
 * The hits of an unscored whole-task pass, with recent changes in the place their own score gives them. Selection puts
 * pinned candidates first and a nominated change carries a full score, so without a reranker a file saved in the last
 * days stood before everything that answers the task. `ownOrder` is the fused order of the whole-task search, which
 * settles equal scores. A change that search did not find has no score of its own and goes last.
 */
export function changesInOwnPlace(hits: readonly ChunkHit[], changes: ReadonlySet<string>, ownOrder: ReadonlyMap<string, number>): readonly ChunkHit[] {
  const placed = hits.filter((hit) => !changes.has(hit.chunk_id))
  const rank = (hit: ChunkHit): number => ownOrder.get(hit.chunk_id) ?? Number.POSITIVE_INFINITY
  for (const change of hits.filter((hit) => changes.has(hit.chunk_id))) {
    const moved = ownOrder.has(change.chunk_id) ? change : { ...change, score: 0 }
    const at = placed.findIndex((hit) => hit.score < moved.score || (hit.score === moved.score && rank(hit) > rank(moved)))
    placed.splice(at < 0 ? placed.length : at, 0, moved)
  }
  return placed
}
