/**
 * The context compiler, made visible: one strip per request showing which layer each item came from, at which detail,
 * and what share of the token budget it took, with the routing rules in plain words. "Why the agent read this."
 * Used by the Inspect result, the Retrieval playground (context mode) and the request log's trace.
 */
import { useState } from "react"

import { lookup } from "../i18n.ts"
import { selectionOf } from "../knowledge-model.ts"
import { KIND_MARK, kindOf, layerTotals, packShares, ruleParts, type ItemKind, type Pack, type PackRoute } from "./context-layers.ts"
import { Disclosure } from "./Disclosure.tsx"
import { useLayerText } from "./strings.ts"
import "./layers.css"

const num = (value: number): string => Math.round(value).toLocaleString("en-US")

function Rules({ rules }: { readonly rules: readonly string[] }) {
  const { l, lookupL } = useLayerText()
  if (rules.length === 0) return null
  return (
    <div className="cx-rules">
      <h4 className="cx-subtitle">{l("cx.rules")}</h4>
      <ul>
        {rules.map((rule) => {
          const { key, values } = ruleParts(rule)
          const text = Object.entries(values).reduce((out, [name, value]) => out.replaceAll(`{${name}}`, value), lookupL(key, rule))
          return <li key={rule}><span>{text}</span>{text !== rule && <code className="cx-code">{rule}</code>}</li>
        })}
      </ul>
    </div>
  )
}

function SourceRows({ sources }: { readonly sources: NonNullable<PackRoute["sources"]> }) {
  const { l } = useLayerText()
  return (
    <div className="cx-sources">
      <h4 className="cx-subtitle">{l("cx.sources")}</h4>
      <ul>
        {sources.map((source) => (
          <li key={source.source}>
            <span className="cx-source-name">{source.source}</span>
            <span className="cx-source-bar" aria-hidden="true"><span style={{ width: `${Math.min(100, (source.used / Math.max(source.budget, 1)) * 100).toFixed(1)}%` }} /></span>
            <span className="small num">{l("cx.source.line", { used: num(source.used), budget: num(source.budget), picked: source.picked, omitted: source.omitted })}</span>
            <code className="cx-code">{source.why}</code>
          </li>
        ))}
      </ul>
    </div>
  )
}

/**
 * A pack with items: the strip, the items with their layer and detail, then sources and rules. Pointing at an item (or
 * its slice of the bar), focusing it, or tapping it on a touch screen lights both.
 */
export function ContextStrip({ pack }: { readonly pack: Pack }) {
  const { l, language } = useLayerText()
  const [active, setActive] = useState<string | undefined>(undefined)
  const shares = packShares(pack)
  const totals = layerTotals(shares)
  const pct = (value: number) => `${((value / shares.budget) * 100).toFixed(2)}%`
  const summary = [
    ...(["files", "knowledge", "memory"] as const).map((layer) => `${l(`cx.layer.${layer}`)} ${num(totals[layer])}`),
    `${l("cx.other")} ${num(shares.other)}`, `${l("cx.unused")} ${num(shares.unused)}`,
  ].join(" · ")
  return (
    <section className="cx" aria-label={l("cx.title")}>
      <h3 className="cx-title">{l("cx.title")}<span className="small num muted">{l("cx.tokens", { used: num(pack.tokens_used), budget: num(pack.budget_tokens) })}</span></h3>
      <div className="cx-bar" role="img" aria-label={summary}>
        {shares.items.map((share) => (
          <span
            key={share.item.citation_id} className="cx-seg" data-kind={share.kind} data-detail={share.item.detail}
            data-active={active === share.item.citation_id || undefined} style={{ flexBasis: pct(share.tokens) }}
            onMouseEnter={() => { setActive(share.item.citation_id) }} onMouseLeave={() => { setActive(undefined) }}
            onPointerUp={(event) => { if (event.pointerType !== "mouse") setActive(share.item.citation_id) }}
          >
            {share.share >= 0.035 && <span className="cx-seg-mark">{KIND_MARK[share.kind]}</span>}
          </span>
        ))}
        {shares.other > 0 && <span className="cx-seg cx-seg-other" style={{ flexBasis: pct(shares.other) }} />}
        {shares.unused > 0 && <span className="cx-seg cx-seg-unused" style={{ flexBasis: pct(shares.unused) }} />}
      </div>
      <p className="cx-summary small" aria-hidden="true">
        {(["files", "knowledge", "memory"] as const).map((layer) => (
          <span key={layer}><span className="cx-key" data-layer={layer} />{l(`cx.layer.${layer}`)} <span className="num">{num(totals[layer])}</span></span>
        ))}
        <span><span className="cx-key" data-layer="other" />{l("cx.other")} <span className="num">{num(shares.other)}</span></span>
        <span><span className="cx-key" data-layer="unused" />{l("cx.unused")} <span className="num">{num(shares.unused)}</span></span>
      </p>
      <ol className="cx-items">
        {shares.items.map((share) => {
          const { reason, n } = selectionOf(share.item.selected_by)
          const why = `${reason === "knowledge" ? l("cx.by.knowledge") : lookup(language, `kn.by.${reason}`, reason)}${n === undefined ? "" : ` ${String(n)}`}`
          return (
            <li
              key={share.item.citation_id} tabIndex={0} data-active={active === share.item.citation_id || undefined}
              onMouseEnter={() => { setActive(share.item.citation_id) }} onMouseLeave={() => { setActive(undefined) }}
              onFocus={() => { setActive(share.item.citation_id) }} onBlur={() => { setActive(undefined) }}
              onPointerUp={(event) => { if (event.pointerType !== "mouse") setActive(share.item.citation_id) }}
            >
              <span className="cx-cite">[{share.item.citation_id}]</span>
              <span className="cx-kind" data-kind={share.kind}><span className="cx-kind-mark" aria-hidden="true">{KIND_MARK[share.kind]}</span>{l(`cx.kind.${share.kind}`)}</span>
              <span className="kn-tag kn-tag-quiet">{l(`cx.detail.${share.item.detail as "full" | "pointer" | "card"}`)}</span>
              <span className="cx-why">{why}</span>
              <span className="cx-name">{share.item.path ?? share.item.title ?? ""}</span>
              <span className="cx-tokens num" title={l("cx.estimate")}><abbr title={l("cx.estimate")}>≈</abbr>{num(share.tokens)}</span>
            </li>
          )
        })}
      </ol>
      {((pack.route.sources?.length ?? 0) > 0 || pack.route.rules_fired.length > 0) && (
        <Disclosure label={l("cx.details")}>
          <div className="cx-foot">
            {pack.route.sources !== undefined && pack.route.sources.length > 0 && <SourceRows sources={pack.route.sources} />}
            <Rules rules={pack.route.rules_fired} />
          </div>
        </Disclosure>
      )}
    </section>
  )
}

/** A trace without items (request log): the sources' exact use of the budget and the rules. */
export function TraceStrip({ sources, rules, used, budget }: {
  readonly sources: PackRoute["sources"]
  readonly rules: readonly string[]
  readonly used?: number | undefined
  readonly budget?: number | undefined
}) {
  const { l } = useLayerText()
  const total = Math.max(budget ?? 0, used ?? 0, 1)
  const kindOfSource = (source: string): ItemKind => kindOf({ source, selected_by: "" })
  return (
    <section className="cx" aria-label={l("cx.title")}>
      {sources !== undefined && sources.length > 0 && (
        <>
          <div className="cx-bar" role="img" aria-label={sources.map((source) => `${source.source} ${num(source.used)}`).join(" · ")}>
            {sources.map((source) => (
              <span key={source.source} className="cx-seg" data-kind={kindOfSource(source.source)} style={{ flexBasis: `${((source.used / total) * 100).toFixed(2)}%` }}>
                {source.used / total >= 0.035 && <span className="cx-seg-mark">{KIND_MARK[kindOfSource(source.source)]}</span>}
              </span>
            ))}
            <span className="cx-seg cx-seg-unused" style={{ flexGrow: 1 }} />
          </div>
        </>
      )}
      {((sources?.length ?? 0) > 0 || rules.length > 0) && (
        <Disclosure label={l("cx.details")}>
          <div className="cx-foot">
            {sources !== undefined && sources.length > 0 && <SourceRows sources={sources} />}
            <Rules rules={rules} />
          </div>
        </Disclosure>
      )}
    </section>
  )
}

export type { Pack }
