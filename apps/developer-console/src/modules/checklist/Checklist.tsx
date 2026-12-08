import { useState, type ReactNode } from "react"

import { useI18n } from "../../i18n.ts"
import { browserStorage } from "../../mcp-toolsets.ts"
import { inProgress, progressOf, STEP_LABEL, STEPS, type OnboardingStep } from "../../onboarding.ts"
import { StatusLabel } from "../../ui.tsx"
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
  } catch { /* 记不住只是加载时多占或少占一行 */ }
}

/**
 * The get-started checklist. Once the Space has data it is one line (progress, then the next step as a button) that expands
 * to the six steps; an empty Space shows the steps open.
 */
export function ChecklistModule({ progress, started, upNext, doneCount, collapsible, onStep }: {
  readonly progress: ReturnType<typeof progressOf>
  readonly started: boolean
  readonly upNext: OnboardingStep
  readonly doneCount: number
  readonly collapsible: boolean
  readonly onStep: (step: OnboardingStep) => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const shown = !collapsible || open
  const meta = (
    <span className="onboard-meta">
      <span className="onboard-pips" aria-hidden="true">{STEPS.map((step) => <i key={step} className={progress[step] ? "is-on" : undefined} />)}</span>
      <span className="onboard-count">{t("onboard.progress", { n: doneCount, total: STEPS.length })}</span>
    </span>
  )
  // The next step, named, in the same place and drawn the same way in every state, like the status line's "what to do
  // next" link. A boxed button here read as a second "you are here" beside the sidebar's current page, and on an empty
  // Space it competed with Add source.
  const next = (
    <span className="onboard-line-action">
      <span className="onboard-next-key">{t("onboard.state.next")}</span>
      <button type="button" className="overview-next" onClick={() => { onStep(upNext) }}>{t(STEP_LABEL[upNext])} →</button>
    </span>
  )
  return (
    <ModuleFrame
      id="checklist" className={collapsible ? "onboard is-line" : "onboard"}
      title={onboardTitle(collapsible, open, () => { setOpen((now) => !now) }, t)}
      meta={meta}
      action={next}
    >
      <div id="onboard-steps" className="onboard-body" hidden={!shown}>
        <ol>
          {STEPS.map((step, index) => {
            const active = inProgress(progress, step, started)
            const state = progress[step] ? "done" : active ? "active" : step === upNext ? "next" : "todo"
            return (
              <li key={step} className={state === "todo" ? undefined : `is-${state}`}>
                <button type="button" onClick={() => { onStep(step) }}>
                  <span className="onboard-step">
                    <span className="onboard-number">{String(index + 1).padStart(2, "0")}</span>
                    <StatusLabel tone={state === "done" ? "ok" : state === "todo" ? "pending" : state}>
                      {t(state === "active" ? "onboard.inProgress" : `onboard.state.${state}`)}
                    </StatusLabel>
                  </span>
                  <span className="onboard-name">{t(STEP_LABEL[step])}</span>
                </button>
              </li>
            )
          })}
        </ol>
      </div>
    </ModuleFrame>
  )
}

/** The checklist's title; a disclosure button when the checklist is one line. */
function onboardTitle(collapsible: boolean, open: boolean, toggle: () => void, t: ReturnType<typeof useI18n>["t"]): ReactNode {
  if (!collapsible) return t("onboard.title")
  return <button type="button" className="onboard-toggle" aria-expanded={open} aria-controls="onboard-steps" onClick={toggle}>{t("onboard.title")}</button>
}
