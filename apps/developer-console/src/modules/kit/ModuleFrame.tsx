import type { ReactNode } from "react"

import { useI18n } from "../../i18n.ts"
import { Skeleton, StateBlock } from "../../ui.tsx"

/**
 * What a module has to show right now. Every module goes through the same four states, so a page of modules reads the
 * same way while it loads, when something is empty and when a read fails.
 *
 * - `loading`: the module's own skeleton (or three grey lines) holds its place; the frame is `aria-busy`.
 * - `error`: the reason, and Try again when the module can read again.
 * - `empty`: what will appear here and the one action that gets it there; `tone: "limited"` when it is empty only for
 *   this person (their role does not show it), not for the account.
 * - `ready`: the module's content.
 */
export type ModuleStatus =
  | { readonly kind: "ready" }
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly title: string; readonly message?: string | undefined; readonly retry?: (() => void) | undefined }
  | { readonly kind: "empty"; readonly title: string; readonly body?: ReactNode; readonly action?: ReactNode; readonly tone?: "limited" }

export const READY: ModuleStatus = { kind: "ready" }
export const LOADING: ModuleStatus = { kind: "loading" }

/**
 * The frame every module sits in: a `/ TITLE` header with an optional count and the module's one primary action on the
 * right, then the body for the current state. The module decides what it shows; the frame decides how a module looks
 * and behaves while loading, empty or failed, so modules can be added to a page without touching the others.
 */
export function ModuleFrame({ id, title, count, meta, action, status = READY, skeleton, className, children }: {
  /** Stable name: `data-module` on the frame and the heading's id. */
  readonly id: string
  /** Text, or a control that is the title (a disclosure). */
  readonly title: ReactNode
  /** A short figure beside the title (“3”, “1,000+”). */
  readonly count?: string | undefined
  /** A line of state between the title and the action (progress pips, the next step). */
  readonly meta?: ReactNode
  /** The module's one primary action, in the header. Kept while loading so the layout does not jump. */
  readonly action?: ReactNode
  readonly status?: ModuleStatus
  /** The module's own loading placeholder, shaped like its content. */
  readonly skeleton?: ReactNode
  readonly className?: string | undefined
  readonly children?: ReactNode
}) {
  const headingId = `module-${id}-title`
  return (
    <section
      className={className === undefined ? "module" : `module ${className}`} data-module={id} data-state={status.kind}
      aria-labelledby={headingId} aria-busy={status.kind === "loading" ? true : undefined}
    >
      <header className="module-head">
        <h2 id={headingId} className="section-title module-title">
          {title}
          {count !== undefined && <span className="module-count">{count}</span>}
        </h2>
        {meta}
        {action !== undefined && <div className="module-action">{action}</div>}
      </header>
      <ModuleBody status={status} skeleton={skeleton}>{children}</ModuleBody>
    </section>
  )
}

function ModuleBody({ status, skeleton, children }: { readonly status: ModuleStatus; readonly skeleton: ReactNode; readonly children: ReactNode }) {
  const { t } = useI18n()
  switch (status.kind) {
    case "loading":
      return <div className="module-skeleton" aria-hidden="true">{skeleton ?? <div className="module-skeleton-lines"><Skeleton /><Skeleton width="72%" /><Skeleton width="48%" /></div>}</div>
    case "error":
      return (
        <StateBlock
          tone="error" title={status.title}
          action={status.retry === undefined ? undefined : <button type="button" className="button button-quiet" onClick={status.retry}>{t("common.retry")}</button>}
        >
          {status.message}
        </StateBlock>
      )
    case "empty":
      return <StateBlock tone={status.tone ?? "empty"} title={status.title} action={status.action}>{status.body}</StateBlock>
    case "ready":
      return <>{children}</>
  }
}
