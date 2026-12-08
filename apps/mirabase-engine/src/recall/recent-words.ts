import type { TimeHint } from "../consolidation/timeparse.js"

/**
 * Words that say "the recent past" without a length: `最近`, `近期`, `这段时间`, `前几天`, "recently", "lately". The
 * time-expression rules read only expressions with a length ("最近7天", "last week"), so a question such as
 * `我最近在忙什么` had no window at all and was answered from the whole library.
 *
 * The length is a reading, not a fact: 30 days for the general words, 7 for the ones that say "a few days". The window
 * that comes of it is soft like every question window (an extra candidate pass inside it and a boost, nothing is
 * filtered out), and `planEvidenceRead` gives it half the boost of a stated range.
 *
 * Left alone, because the word means something else there:
 * - `离我最近的地铁站`, `最近的医院`: the nearest one, not the recent past;
 * - `最近一次体检`, `最近那篇`: the latest occurrence, which may be long ago;
 * - `最近存的`, `最近保存了什么`: the newest saved entries, read by `answer-dates.ts`.
 */
const NEAREST = /离[^，。？！,.?!\n]{0,12}最近|最近的?(?:距离|路线|路|一家|地铁|公交|车站|站点|医院|诊所|药店|餐厅|饭店|饭馆|超市|便利店|商店|加油站|充电桩|出口|机场|银行|洗手间|厕所|停车场)/u
const LATEST_ONE = /最近的?(?:一|那|这|几)?(?:次|回|篇|条|封|份|场|个|版|期)/u
const NEWEST_SAVED = /最近(?:存|保存|收藏|添加|上传|导入|写入|记录)/u

const A_FEW_DAYS = /这几天|这两天|前几天|前两天|前些天|这些天|\b(?:past|last)\s+(?:few|couple\s+of)\s+days\b|\bthe\s+other\s+day\b/iu
const RECENTLY = /最近|近期|近来|近日|这段时间|这阵子|这一阵|前阵子|前段时间|\brecently\b|\blately\b|\bof\s+late\b|\bthese\s+days\b/iu

const DAY_MS = 86_400_000
export const RECENT_DAYS = 30
export const A_FEW_DAYS_SPAN = 7

/** The soft window a vague word for the recent past stands for, ending at `reference`; undefined when there is none. */
export function recentWordsWindow(question: string, reference: Date): TimeHint | undefined {
  const few = A_FEW_DAYS.exec(question)
  if (few !== null) return windowOf(few[0], A_FEW_DAYS_SPAN, reference)
  if (NEAREST.test(question) || LATEST_ONE.test(question) || NEWEST_SAVED.test(question)) return undefined
  const recent = RECENTLY.exec(question)
  return recent === null ? undefined : windowOf(recent[0], RECENT_DAYS, reference)
}

function windowOf(matched: string, days: number, reference: Date): TimeHint {
  return { matched, from: new Date(reference.getTime() - days * DAY_MS).toISOString(), to: reference.toISOString() }
}
