import type { RequestLog, RequestLogFilters } from "./types.ts"

/** 请求日志页的纯函数：筛选条件到查询参数、时间段、状态的分类、哪些调用能在测试台里打开。 */

export const RANGES = ["15m", "1h", "24h", "7d", "all"] as const
export type Range = (typeof RANGES)[number]

const RANGE_MS: Readonly<Record<Exclude<Range, "all">, number>> = {
  "15m": 15 * 60_000, "1h": 3_600_000, "24h": 86_400_000, "7d": 7 * 86_400_000,
}

export type LogFilterForm = {
  /** 凭据种类：默认只看 Key 的调用，控制台自己翻页面的请求不混进来。 */
  readonly auth: "" | "api_key" | "console"
  readonly statusClass: "" | "2xx" | "3xx" | "4xx" | "5xx"
  readonly route: string
  readonly keyId: string
  readonly client: string
  readonly errorCode: string
  readonly range: Range
}

export const EMPTY_FILTERS: LogFilterForm = { auth: "api_key", statusClass: "", route: "", keyId: "", client: "", errorCode: "", range: "24h" }

/** 界面上的筛选换成接口的查询参数。时间段按“现在”往回算，`now` 给测试用。 */
export function filtersOf(form: LogFilterForm, now: Date = new Date()): RequestLogFilters {
  const errorCode = form.errorCode.trim()
  return {
    ...(form.auth === "" ? {} : { auth: form.auth }),
    ...(form.statusClass === "" ? {} : { status_class: form.statusClass }),
    ...(form.route === "" ? {} : { route: form.route }),
    ...(form.keyId === "" ? {} : { key_id: form.keyId }),
    ...(form.client === "" ? {} : { client: form.client }),
    ...(/^[a-z][a-z0-9_]{0,63}$/u.test(errorCode) ? { error_code: errorCode } : {}),
    ...(form.range === "all" ? {} : { since: new Date(now.getTime() - RANGE_MS[form.range]).toISOString() }),
  }
}

export function isFiltered(form: LogFilterForm): boolean {
  return form.auth !== EMPTY_FILTERS.auth || form.statusClass !== "" || form.route !== "" || form.keyId !== "" || form.client !== "" || form.errorCode.trim() !== "" || form.range !== EMPTY_FILTERS.range
}

export type StatusTone = "ok" | "redirect" | "client" | "server"

export function statusTone(status: number): StatusTone {
  return status >= 500 ? "server" : status >= 400 ? "client" : status >= 300 ? "redirect" : "ok"
}

/** 常用路由放在下拉里，加上已经看到的；一次请求一行，所以列表在翻页时会长。 */
export const COMMON_ROUTES: readonly string[] = [
  "POST /v2/retrieval/search", "POST /v2/retrieval/context", "POST /v2/retrieval/answer",
  "GET /v2/spaces/:space_id/files", "PUT /v2/spaces/:space_id/files", "POST /v2/spaces/:space_id/ingest",
  "GET /v2/entries", "GET /v2/memories", "POST /mcp",
]

export function routeChoices(seen: readonly RequestLog[], current: string): readonly string[] {
  return [...new Set([...COMMON_ROUTES, ...seen.map((log) => log.route), ...(current === "" ? [] : [current])])].sort()
}

const RETRIEVAL = new Map<string, "search" | "context" | "answer">([
  ["POST /v2/retrieval/search", "search"], ["POST /v2/retrieval/context", "context"], ["POST /v2/retrieval/answer", "answer"],
])

/** 检索调用：带着轨迹号的才能在测试台里打开（读回模式，search 还能读回问题）。 */
export function playgroundTarget(log: RequestLog): { readonly mode: "search" | "context" | "answer"; readonly trace: string } | undefined {
  const mode = RETRIEVAL.get(log.route)
  return mode === undefined || log.trace_id === undefined ? undefined : { mode, trace: log.trace_id }
}

/** 耗时：一秒以内写毫秒，以上写秒。 */
export function formatLatency(ms: number): string {
  return ms < 1000 ? `${String(ms)} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`
}

/** 表格里的时间：今天的只写时分秒，别的天加月日。 */
export function formatLogTime(value: string, language: string, now: Date = new Date()): string {
  const date = new Date(value)
  const sameDay = date.toDateString() === now.toDateString()
  return date.toLocaleString(language === "zh" ? "zh-CN" : "en-US", {
    ...(sameDay ? {} : { month: "short", day: "numeric" }),
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  })
}
