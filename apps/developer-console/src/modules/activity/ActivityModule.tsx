import type { ReactNode } from "react"

import { edition } from "#edition"
import { useI18n } from "../../i18n.ts"
import type { FeedItem } from "../../overview-model.ts"
import { formatDateTime, Skeleton, StatusLabel, type StatusTone } from "../../ui.tsx"
import { AppLink } from "../kit/AppLink.tsx"
import { LOADING, ModuleFrame, READY } from "../kit/ModuleFrame.tsx"

/** The most rows the list shows. */
export const ACTIVITY_ROWS = 8
/** Rows held while loading: fewer than the most the list shows, so a short list does not collapse far. */
const SKELETON_ROWS = 6

const OUTCOME_TONE: Readonly<Record<"allowed" | "denied" | "failed", StatusTone>> = { allowed: "ok", denied: "warning", failed: "error" }

type T = ReturnType<typeof useI18n>["t"]

/** One row of recent activity: when, what, and the outcome; the whole row opens the record it is about. */
function ActivityRow({ item }: { readonly item: FeedItem }) {
  const { t, language } = useI18n()
  const body = (
    <>
      <time dateTime={item.at}>{formatDateTime(item.at, language)}</time>
      {activitySubject(item, t)}
      {activityOutcome(item, t)}
    </>
  )
  if (item.href === undefined) return <li>{body}</li>
  return <li className="is-link"><AppLink href={item.href} className="activity-link">{body}</AppLink></li>
}

function activitySubject(item: FeedItem, t: T): ReactNode {
  if (item.kind === "event") return <code>{item.event.action}</code>
  const label = t(item.kind === "failed" ? "activity.failedSource" : "activity.newMemory")
  const text = item.kind === "failed" ? (item.entry.file?.path ?? item.entry.title) : item.memory.text
  return <span className="activity-subject"><span className="activity-kind">{label}</span><span className="activity-text">{text}</span></span>
}

function activityOutcome(item: FeedItem, t: T): ReactNode {
  if (item.kind === "event") return <StatusLabel tone={OUTCOME_TONE[item.event.outcome]}>{t(`outcome.${item.event.outcome}`)}</StatusLabel>
  if (item.kind === "failed") return <StatusLabel tone="error">{t("outcome.failed")}</StatusLabel>
  return <StatusLabel tone={item.memory.status === "candidate" ? "next" : "ok"}>{t(item.memory.status === "candidate" ? "legend.candidate" : "legend.memory")}</StatusLabel>
}

const SKELETON = (
  <ul className="activity">
    {Array.from({ length: SKELETON_ROWS }, (_unused, index) => (
      <li key={index}><Skeleton width={96} /><Skeleton width={index % 3 === 0 ? 176 : 128} /><Skeleton width={48} /></li>
    ))}
  </ul>
)

/**
 * Recent activity: requests made with API keys, sources that failed and memories that were added, newest first. Each
 * row opens the record it is about. Empty, it says what will be listed and where to start.
 *
 * `withAction`: only a Space that already has content offers Open quickstart here. A Space with nothing in it offers it
 * once, beside Add source; deciding by "has content" (known as soon as the board is read) rather than by "empty" (known
 * only after the processing summary) keeps the link from showing and then vanishing.
 */
export function ActivityModule({ loading, feed, withAction }: { readonly loading: boolean; readonly feed: readonly FeedItem[]; readonly withAction: boolean }) {
  const { t } = useI18n()
  const status = loading
    ? LOADING
    : feed.length === 0
      ? { kind: "empty" as const, title: t("activity.empty"), body: t("activity.empty.body"), action: withAction && edition.hasRoute("/quickstart") ? <AppLink href="/quickstart" className="button button-quiet">{t("activity.empty.action")}</AppLink> : undefined }
      : READY
  return (
    <ModuleFrame id="activity" title={t("activity.title")} className="activity-section" status={status} skeleton={SKELETON}>
      <ul className="activity">{feed.map((item) => <ActivityRow key={item.key} item={item} />)}</ul>
    </ModuleFrame>
  )
}
