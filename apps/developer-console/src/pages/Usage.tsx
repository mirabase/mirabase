import { useCallback, useEffect, useRef, useState } from "react"

import { edition } from "#edition"
import type { Api, Limit, Space, UsageFigure, UsageHistoryGroup, UsageHistoryRow } from "../api.ts"
import { readBilling } from "../billing-gate.ts"
import { lookup, useI18n } from "../i18n.ts"
import { keptRead, keptWrite } from "../kept.ts"
import { formatFigure } from "../snippets.ts"
import { ErrorNote, ListFooter, PageHeader, PagePending, useErrorText, usePagedList } from "../ui.tsx"
import { limitOf, Meter } from "../modules/usage/Meter.tsx"

const HISTORY_GROUPS: readonly UsageHistoryGroup[] = ["day", "key", "operation"]

/** 一行有没有任何用量：按天的那一份每天都有一行，全零的不显示。 */
export function hasUsage(row: UsageHistoryRow): boolean {
  return (row.requests ?? 0) > 0 || row.model_calls > 0 || row.total_tokens > 0 || row.audio_seconds > 0 || row.images > 0 || row.pages > 0
}

/** 把 CSV 原文交给浏览器存成文件。 */
function saveCsv(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }))
  const link = document.createElement("a")
  link.href = url
  link.download = name
  document.body.append(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

/**
 * 近 30 天的用量：按天、按 API Key、按操作。只给团队的 Owner 和 Admin（接口对普通成员是 403，页面就不放这一块）。
 * 数字是数量，没有金额。图片和文档页合成一列（都是识别的量），分开的数在导出的 CSV 里。
 */
function History({ api, onReady }: { readonly api: Api; readonly onReady: () => void }) {
  const { t, language } = useI18n()
  const errorText = useErrorText()
  const [group, setGroup] = useState<UsageHistoryGroup>("day")
  const [rows, setRows] = useState<readonly UsageHistoryRow[] | undefined>(undefined)
  const [keyNames, setKeyNames] = useState<ReadonlyMap<string, string>>(new Map())
  const [error, setError] = useState("")
  const [exporting, setExporting] = useState(false)

  useEffect(() => {
    let current = true
    setRows(undefined)
    setError("")
    const read = async () => {
      const all: UsageHistoryRow[] = []
      let cursor: string | undefined
      do {
        const page = await api.usageHistory(group, cursor)
        all.push(...page.data)
        cursor = page.next_cursor
      } while (cursor !== undefined)
      return all
    }
    read().then((all) => { if (current) setRows(all) }, (caught: unknown) => { if (current) { setRows([]); setError(errorText(caught)) } })
      .finally(onReady)
    return () => { current = false }
  }, [api, group, errorText, onReady])

  // Key 的名称只用来把 id 换成认得出的字：读不到就显示 id。
  useEffect(() => {
    api.listKeys().then((page) => { setKeyNames(new Map(page.data.map((key) => [key.id, key.name]))) }, () => undefined)
  }, [api])

  const exportCsv = () => {
    setExporting(true)
    setError("")
    api.usageHistoryCsv(group)
      .then((text) => { saveCsv(`mirabase-usage-by-${group}.csv`, text) }, (caught: unknown) => { setError(errorText(caught)) })
      .finally(() => { setExporting(false) })
  }

  const shown = (rows ?? []).filter(hasUsage)
  // 按天：最近的在上面。
  const ordered = group === "day" ? [...shown].reverse() : shown
  const label = (row: UsageHistoryRow): string => {
    if (row.day !== undefined) return row.day
    if (row.operation !== undefined) return lookup(language, `usage.operation.${row.operation}`, row.operation)
    if (row.api_key_id === null || row.api_key_id === undefined) return t("usage.history.noKey")
    return keyNames.get(row.api_key_id) ?? row.api_key_id
  }
  const number = (value: number | undefined): string => (value ?? 0).toLocaleString("en-US")

  return (
    <section className="panel stack" aria-labelledby="usage-history">
      <h2 id="usage-history">{t("usage.history.title")}</h2>
      <div className="row">
        <div className="segments" role="radiogroup" aria-label={t("usage.history.group")}>
          {HISTORY_GROUPS.map((id) => (
            <button key={id} type="button" role="radio" aria-checked={group === id} onClick={() => { setGroup(id) }}>{t(`usage.history.by.${id}`)}</button>
          ))}
        </div>
        <button type="button" className="button button-quiet button-small" disabled={exporting} onClick={exportCsv}>{t("usage.history.export")}</button>
      </div>
      <ErrorNote>{error}</ErrorNote>
      {rows === undefined && <p className="muted" role="status">{t("common.loading")}</p>}
      {rows !== undefined && ordered.length === 0 && error === "" && <p className="muted">{t("usage.history.empty")}</p>}
      {ordered.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t(`usage.history.column.${group}`)}</th>
                {group !== "operation" && <th>{t("usage.history.requests")}</th>}
                {group !== "operation" && <th>{t("usage.history.errors")}</th>}
                <th>{t("usage.history.modelCalls")}</th>
                <th>{t("usage.history.inputTokens")}</th>
                <th>{t("usage.history.outputTokens")}</th>
                <th>{t("usage.history.audioSeconds")}</th>
                <th>{t("usage.history.pages")}</th>
              </tr>
            </thead>
            <tbody>
              {ordered.map((row) => (
                <tr key={row.day ?? row.operation ?? row.api_key_id ?? ""}>
                  <td className="cell-title">{label(row)}</td>
                  {group !== "operation" && <td>{number(row.requests)}</td>}
                  {group !== "operation" && <td>{number((row.client_errors ?? 0) + (row.server_errors ?? 0))}</td>}
                  <td>{number(row.model_calls)}</td>
                  <td>{number(row.input_tokens)}</td>
                  <td>{number(row.output_tokens)}</td>
                  <td>{number(row.audio_seconds)}</td>
                  <td>{number(row.images + row.pages)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

type UsageHead = { readonly plan: "free" | "standard" | "legacy" | undefined; readonly prepaid: boolean }
const HEAD_KEY = "usage:head"

/**
 * Usage against the limits in effect. Both editions read `/v2/usage`, `/v2/limits` and, for an administrator,
 * `/v2/usage/history` (with its CSV export). The plan in the header and the prepaid-token section are Mirabase Cloud's:
 * the local edition has no billing section (`edition.UsageBilling`), and a self-hosted engine has no plan to name
 * (`/v2/onboarding` and `/v2/billing/balance` are not served there), so its header carries no plan line.
 */
export function Usage({ api, manages }: {
  readonly api: Api
  /** 团队的 Owner 或 Admin（本地：未收窄的管理员 Key）：只有他们读得到整个账号近 30 天的用量。 */
  readonly manages: boolean
}) {
  const { t, language } = useI18n()
  const errorText = useErrorText()
  const [totals, setTotals] = useState<readonly UsageFigure[] | undefined>(undefined)
  const load = useCallback(async (cursor?: string) => {
    const page = await api.usage(cursor)
    if (page.tenant_totals !== undefined) setTotals(page.tenant_totals)
    return page
  }, [api])
  const list = usePagedList(load)
  const [limits, setLimits] = useState<readonly Limit[] | undefined>(undefined)
  const [names, setNames] = useState<ReadonlyMap<string, string> | undefined>(undefined)
  const [error, setError] = useState("")
  // 套餐只写在页头一处。读不到（普通成员、旧部署）就不写。卖 token 的部署：自助注册的账号按 token 计费，页头写
  // “预付费 token”，不写“免费版”（11-17 的每月额度这时不适用）。上次读到的先画，页头不会读完才换一句。
  const local = edition.name === "local"
  const Billing = edition.UsageBilling
  const [head, setHead] = useState<UsageHead | undefined>(() => (local ? undefined : keptRead<UsageHead>(HEAD_KEY)))
  const [headKnown, setHeadKnown] = useState(local)
  useEffect(() => {
    // A self-hosted engine has neither milestones nor a balance: nothing to ask, and no plan to write.
    if (local) return
    let current = true
    void Promise.all([api.onboarding().catch(() => undefined), readBilling(api)]).then(([onboarding, billing]) => {
      if (!current) return
      const next: UsageHead = {
        plan: onboarding?.plan,
        prepaid: billing.state === "ok" && billing.balance.billing === "prepaid",
      }
      keptWrite(HEAD_KEY, next)
      setHead(next)
      setHeadKnown(true)
    })
    return () => { current = false }
  }, [api, local])

  useEffect(() => {
    api.limits().then((page) => { setLimits(page.data) }, (caught: unknown) => { setLimits([]); setError(errorText(caught)) })
    api.listSpaces()
      .then((page) => { setNames(new Map(page.data.map((space: Space) => [space.id, space.name]))) })
      .catch((caught: unknown) => { setNames(new Map()); setError(errorText(caught)) })
  }, [api, errorText])

  // 一次画出整页：各段的第一次读取都落定之前只有一块占位，之后一起出现。
  // 计费段在没开计费的部署上读到 404 就不画；它和历史段先在隐藏的容器里读，所以不会先出现再消失。
  const [tokensReady, setTokensReady] = useState(false)
  const [historyReady, setHistoryReady] = useState(false)
  const onTokensReady = useCallback(() => { setTokensReady(true) }, [])
  const onHistoryReady = useCallback(() => { setHistoryReady(true) }, [])
  const ready = !list.loading && limits !== undefined && names !== undefined && headKnown && (!manages || ((tokensReady || Billing === undefined) && historyReady))
  // 之后再翻页、换范围只在各段里显示读取中，不把整页收回占位。
  const revealed = useRef(false)
  if (ready) revealed.current = true
  const shown = revealed.current
  const plan = head?.plan
  const prepaid = head?.prepaid === true

  return (
    <>
      <PageHeader
        title={t("usage.title")}
        subtitle={prepaid
          ? `${t("usage.plan.prepaid")} · ${t("usage.subtitle.prepaid")}`
          : plan === undefined ? t("usage.subtitle") : `${t(plan === "free" ? "usage.plan.free" : plan === "legacy" ? "usage.plan.legacy" : "usage.plan.standard")} · ${t("usage.subtitle")}`}
      />
      {!shown && <PagePending />}
      <div hidden={!shown}>
        <ErrorNote>{error}</ErrorNote>
        {/* The engine sends totals for all Spaces only to an administrator's key that is not narrowed; a narrowed local
            key would otherwise see "All Spaces" read as empty. */}
        {(!local || totals !== undefined) && (
          <section className="panel stack">
            <h2>{t(local ? "usage.allSpaces" : "usage.account")}</h2>
            {totals === undefined || totals.length === 0
              ? !list.loading && <p className="muted">{t("usage.empty")}</p>
              : totals.map((figure) => <Meter key={figure.metric} figure={figure} />)}
          </section>
        )}
        {list.items.length > 0 && (
          <section className="panel stack">
            <h2>{t("usage.bySpace")}</h2>
            {list.items.map((figure) => (
              <div key={`${figure.space_id}:${figure.metric}`} className="meter-group">
                <p className="muted small">{names?.get(figure.space_id) ?? figure.space_id}</p>
                <Meter figure={figure} />
              </div>
            ))}
          </section>
        )}
        <ListFooter list={list} />
        {manages && Billing !== undefined && <Billing api={api} onReady={onTokensReady} />}
        {manages && <History api={api} onReady={onHistoryReady} />}
        {limits !== undefined && limits.length > 0 && (
          <section className="panel">
            <h2>{t("usage.limits")}</h2>
            <dl className="limits">
              {limits.map((limit) => (
                <div key={limit.name}>
                  <dt>{lookup(language, `limit.${limit.name}`, limit.name)}</dt>
                  <dd>{limitOf(limit.value) === undefined ? t("usage.noLimit") : formatFigure(limit.name, limit.value)}</dd>
                </div>
              ))}
            </dl>
          </section>
        )}
      </div>
    </>
  )
}
