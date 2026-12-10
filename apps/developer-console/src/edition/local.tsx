/**
 * The local edition: the console `mirabase web` serves on this machine, for a self-hosted engine (or Mirabase Cloud,
 * with a Cloud key). See `edition/types.ts` and `edition/local-transport.ts`.
 *
 * There is no account here. The serving process holds one API key; the "session" the shared pages expect is that key's
 * own identity (`GET /v2/whoami`), with the rights of an Owner, because a self-hosted root key is the tenant's
 * administrator. Pages of the account system (sign-in, team, billing, connected apps) are not in this build.
 */
import { useCallback, useEffect, useState } from "react"

import { ApiError, createApi, type Session } from "../api.ts"
import { useI18n } from "../i18n.ts"
import { LocalAgentConnect } from "../pages/LocalAgentConnect.tsx"
import { Processing } from "../pages/Processing.tsx"
import { BootShell, StateBlock, Topbar } from "../ui.tsx"
import { localFetch, localPage, localRequest, type LocalStatus } from "./local-transport.ts"
import type { ConsoleProps, Edition, EditionPageProps } from "./types.ts"

/** The pages of this edition: what is connected, the files, the memories, what an agent receives, keys, the queue, logs. */
const LOCAL_ROUTES: ReadonlySet<string> = new Set(["/", "/files", "/memory", "/context", "/keys", "/spaces", "/processing", "/logs"])

type Problem = "noKey" | "badKey" | "unreachable" | "other"
type Boot =
  | { readonly state: "loading" }
  | { readonly state: "failed"; readonly problem: Problem; readonly detail: string }
  | { readonly state: "ready"; readonly session: Session }

function Console({ api, Shell, onSessionLost }: ConsoleProps) {
  const { t } = useI18n()
  const [boot, setBoot] = useState<Boot>({ state: "loading" })

  const start = useCallback(async () => {
    setBoot({ state: "loading" })
    try {
      const status = await localRequest<LocalStatus>(localPage, "/api/status")
      if (!status.connected) {
        setBoot({ state: "failed", problem: "noKey", detail: "" })
        return
      }
      const who = await api.whoami()
      setBoot({
        state: "ready",
        session: {
          account_id: who.tenant_id, tenant_id: who.tenant_id, principal_id: who.principal.id, role: "owner",
          providers: [], current_terms_version: "", terms_accepted: true, created_at: "",
        },
      })
    } catch (error) {
      const status = error instanceof ApiError ? error.status : -1
      const problem: Problem = status === 401 || status === 403 ? "badKey" : status === 0 || status === 502 ? "unreachable" : "other"
      setBoot({ state: "failed", problem, detail: error instanceof Error ? error.message : "" })
    }
  }, [api])

  useEffect(() => { void start() }, [start])
  // The engine refused the key mid-session (revoked, or the engine was replaced): read the state again.
  useEffect(() => onSessionLost(() => { void start() }), [onSessionLost, start])

  if (boot.state === "loading") return <BootShell />
  if (boot.state === "failed") {
    return (
      <div className="app">
        <Topbar />
        <main className="content" id="main">
          <StateBlock
            tone="error" title={t(`local.${boot.problem}.title`)}
            action={<button type="button" className="button button-primary" onClick={() => { void start() }}>{t("common.retry")}</button>}
          >
            {t(`local.${boot.problem}.body`, { url: localPage.apiUrl })}{boot.problem === "other" && boot.detail !== "" ? ` ${boot.detail}` : ""}
          </StateBlock>
        </main>
      </div>
    )
  }
  const again = () => { void start() }
  return <Shell session={boot.session} onSignOut={again} onSession={again} onClosed={again} />
}

function Page({ api, route }: EditionPageProps) {
  return route === "/processing" ? <Processing api={api} /> : null
}

export const edition: Edition = {
  name: "local",
  apiUrl: localPage.apiUrl,
  demo: false,
  createApi: (onSessionLost) => createApi(localPage.apiUrl, localFetch(localPage), onSessionLost),
  start: () => true,
  hasRoute: (path) => LOCAL_ROUTES.has(path),
  Console,
  usePageFilter: () => () => true,
  Page,
  Onboarding: undefined,
  AgentConnect: LocalAgentConnect,
  // `mirabase web` forwards with its key: uploads, folders and edits go through it (`local-transport.ts`).
  fileWrites: true,
  signOut: false,
  accountLabel: localPage.apiUrl.replace(/^https?:\/\//u, ""),
}
