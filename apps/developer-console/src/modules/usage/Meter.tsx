import type { UsageFigure } from "../../api.ts"
import { lookup, useI18n } from "../../i18n.ts"
import { formatFigure } from "../../snippets.ts"

/** One figure of usage against its limit: the name, used / limit, and a bar when there is a limit. */
export function Meter({ figure }: { readonly figure: UsageFigure }) {
  const { t, language } = useI18n()
  const { limit, used, metric } = figure
  const share = limit === undefined || limit === 0 ? 0 : Math.min(used / limit, 1)
  const high = share >= 0.9
  return (
    <div className="meter">
      <div className="meter-label">
        <span>{lookup(language, `metric.${metric}`, metric)}</span>
        <span className="meter-value">
          {formatFigure(metric, used)} / {limit === undefined ? t("usage.noLimit") : formatFigure(metric, limit)}
        </span>
      </div>
      {limit !== undefined && (
        <div
          className="meter-track"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(share * 100)}
          aria-label={lookup(language, `metric.${metric}`, metric)}
        >
          <div className={`meter-fill ${high ? "meter-high" : ""}`} style={{ width: `${share * 100}%` }} />
        </div>
      )}
    </div>
  )
}
