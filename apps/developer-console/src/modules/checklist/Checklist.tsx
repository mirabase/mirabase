import { Fragment, useEffect, useState, type ReactNode } from "react"

import type { Api } from "../../api.ts"
import { useI18n, type MessageKey } from "../../i18n.ts"
import { browserStorage } from "../../mcp-toolsets.ts"
import { STEP_LABEL, type OnboardingStep, type Progress } from "../../onboarding.ts"
import { processingSummaryText, type Counts } from "../../processing.ts"
import { StatusLabel } from "../../ui.tsx"
import { NextLink } from "../kit/AppLink.tsx"
import { ModuleFrame } from "../kit/ModuleFrame.tsx"

/**
 * Whether this person finished the checklist on an earlier visit, kept on this device. It only decides whether the
 * page holds room for the checklist while it loads, so the rows below do not jump; what is shown is the server's state.
 */
const onboardedKey = (principalId: string): string => `mirabase-console-onboarded:${principalId}`
export function readOnboarded(principalId: string): boolean {
  try { return browserStorage()?.getItem(onboardedKey(principalId)) === "1" } catch { return false }
}
export function rememberOnboarded(principalId: string, done: boolean): void {
  try {
    if (done) browserStorage()?.setItem(onboardedKey(principalId), "1")
    else browserStorage()?.removeItem(onboardedKey(principalId))
  } catch { /* Not remembered: the page holds one row more or less while it loads. */ }
}

/** "Hide checklist", remembered per person on this device. "Show setup checklist" in the command palette undoes it. */
const HIDDEN_PREFIX = "mirabase-console-checklist-hidden:"
/** Sent on `window` when the palette asks for the checklist again, so an Overview on screen shows it at once. */
export const SHOW_CHECKLIST_EVENT = "mirabase:show-checklist"

export function readChecklistHidden(principalId: string): boolean {
  try { return browserStorage()?.getItem(`${HIDDEN_PREFIX}${principalId}`) === "1" } catch { return false }
}
export function hideChecklist(principalId: string): void {
  try { browserStorage()?.setItem(`${HIDDEN_PREFIX}${principalId}`, "1") } catch { /* Hidden for this page only. */ }
}
/** Brings the checklist back for everyone signed in on this device (the palette does not know who is signed in). */
export function showSetupChecklist(): void {
  const storage = browserStorage()
  try {
    if (storage !== undefined) {
      for (const key of Object.keys(storage)) if (key.startsWith(HIDDEN_PREFIX)) storage.removeItem(key)
    }
  } catch { /* Nothing to clear. */ }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(SHOW_CHECKLIST_EVENT))
}

/**
 * Whether an agent is connected (an active MCP connection), read only while the agent step has no milestone: accounts
 * that connected before milestones existed still finish the checklist. `undefined` until known; a failed read is
 * "not connected" (when unsure, no tick).
 */
export function useAgentConnected(api: Api, enabled: boolean, tick: number): boolean | undefined {
  const [found, setFound] = useState<boolean | undefined>(undefined)
  useEffect(() => {
    if (!enabled) return undefined
    let stopped = false
    api.mcpConnections().then(
      (page) => { if (!stopped) setFound(page.data.some((connection) => connection.status === "active")) },
      () => { if (!stopped) setFound(false) },
    )
    return () => { stopped = true }
  }, [api, enabled, tick])
  return enabled ? found : false
}

/** The named link into the console that follows a finished step. */
export const STEP_LINK: Readonly<Partial<Record<OnboardingStep, { readonly href: string; readonly label: MessageKey }>>> = {
  write: { href: "/files", label: "onboard.link.write" },
  context: { href: "/context", label: "onboard.link.context" },
  agent: { href: "/connections", label: "onboard.link.agent" },
}

type StepState = "done" | "next" | "todo"

/**
 * The get-started checklist: the four steps of the one onboarding sequence. On an empty Space the steps are
 * open and the next step is the page's one solid button. Once the Space has data the checklist is one line (progress
 * and the next step as a named link) with "Show steps". "Hide checklist" removes it until the palette brings it back;
 * when all steps are done the Overview leaves it out.
 *
 * A Member (`progress` undefined: milestones are an Owner's or Admin's) sees the two steps they can do themselves as
 * named links, and one line saying who creates API keys, always open (no "Show steps").
 */
export function ChecklistModule({ steps, progress, upNext, collapsible: foldable, writeStatus, onStep, onHide }: {
  readonly steps: readonly OnboardingStep[]
  readonly progress: Progress | undefined
  readonly upNext: OnboardingStep | undefined
  readonly collapsible: boolean
  /** The processing line under "Write a file" (files in the Space), when there are files. */
  readonly writeStatus?: ReactNode
  /** Opens the setup dialog at a step; `undefined` for a Member (no dialog). */
  readonly onStep: ((step: OnboardingStep) => void) | undefined
  readonly onHide: () => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  // A Member's checklist has no progress and no next step, so folded it would be an empty row: it is always open
  // (two named links and one line).
  const collapsible = foldable && progress !== undefined
  const shown = !collapsible || open
  const done = progress === undefined ? 0 : steps.filter((step) => progress[step]).length
  const meta = progress === undefined
    ? undefined
    : (
      <span className="onboard-meta">
        <span className="onboard-pips" aria-hidden="true">{steps.map((step) => <i key={step} className={progress[step] ? "is-on" : undefined} />)}</span>
        <span className="onboard-count">{t("onboard.progress", { n: done, total: steps.length })}</span>
      </span>
    )
  // The next step: on an empty Space the one solid button of the page; once there is data a named link, drawn the
  // same way as the status line's link. Then the text buttons that open or hide the checklist.
  const next = upNext === undefined || onStep === undefined
    ? null
    : collapsible
      ? (
        <span className="onboard-line-action">
          <span className="onboard-next-key">{t("onboard.state.next")}</span>
          <button type="button" className="overview-next" onClick={() => { onStep(upNext) }}>{t(STEP_LABEL[upNext])}<span aria-hidden="true"> →</span></button>
        </span>
      )
      : <button type="button" className="button button-primary button-small" onClick={() => { onStep(upNext) }}>{t(STEP_LABEL[upNext])}</button>
  const action = (
    <span className="onboard-actions">
      {next}
      {collapsible && (
        <button type="button" className="button button-link onboard-toggle" aria-expanded={open} aria-controls="onboard-steps" onClick={() => { setOpen((now) => !now) }}>
          {t(open ? "onboard.hideSteps" : "onboard.showSteps")}
        </button>
      )}
      <button type="button" className="button button-link onboard-hide" onClick={onHide}>{t("onboard.hide")}</button>
    </span>
  )
  return (
    <ModuleFrame id="checklist" className={collapsible ? "onboard is-line" : "onboard"} title={t("onboard.title")} meta={meta} action={action}>
      <div id="onboard-steps" className="onboard-body" hidden={!shown}>
        <ol data-steps={steps.length}>
          {steps.map((step, index) => {
            const state: StepState | undefined = progress === undefined ? undefined : progress[step] ? "done" : step === upNext ? "next" : "todo"
            const link = STEP_LINK[step]
            const number = String(STEPS_NUMBER[step]).padStart(2, "0")
            const head = (
              <>
                <span className="onboard-step">
                  <span className="onboard-number">{number}</span>
                  {state !== undefined && (
                    <StatusLabel tone={state === "done" ? "ok" : state === "todo" ? "pending" : "next"}>{t(`onboard.state.${state}`)}</StatusLabel>
                  )}
                </span>
                <span className="onboard-name">{t(STEP_LABEL[step])}</span>
              </>
            )
            return (
              <li key={step} className={state === undefined || state === "todo" ? undefined : `is-${state}`} data-step={index + 1}>
                {onStep === undefined
                  ? <div className="onboard-head">{head}</div>
                  : <button type="button" className="onboard-head" onClick={() => { onStep(step) }}>{head}</button>}
                {step === "write" && writeStatus !== undefined && <span className="onboard-status">{writeStatus}</span>}
                {link !== undefined && (state === "done" || progress === undefined) && (
                  <span className="onboard-link"><NextLink href={link.href}>{t(link.label)}</NextLink></span>
                )}
              </li>
            )
          })}
        </ol>
        {progress === undefined && <p className="onboard-note small muted">{t("onboard.memberNote")}</p>}
      </div>
    </ModuleFrame>
  )
}

/** The step's number in the one sequence: a Member's list starts at 03, the same numbers as everyone else's. */
const STEPS_NUMBER: Readonly<Record<OnboardingStep, number>> = { key: 1, write: 2, context: 3, agent: 4 }

/**
 * The processing summary as one line: "104 files: 99 ready · 2 searchable · 1 failed", only the Failed
 * segment in the error tone. Used under "Write a file" in the checklist, the setup dialog and Quickstart.
 */
export function ProcessingSummaryLine({ counts }: { readonly counts: Counts }) {
  const { language } = useI18n()
  const summary = processingSummaryText(counts, language)
  return (
    <span className="processing-summary" role="status">
      {summary.lead}
      {summary.segments.map((segment, index) => (
        <Fragment key={segment.state}>
          {index > 0 && " · "}
          <span className={segment.state === "failed" ? "is-failed" : undefined}>{segment.text}</span>
        </Fragment>
      ))}
    </span>
  )
}
