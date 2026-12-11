import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { edition } from "#edition"
import { isAwaitingApproval, managesTeam, type Api, type IssuedKey, type Session, type Space } from "../api.ts"
import { useMcpSignIn } from "../features.ts"
import { useI18n, type Language } from "../i18n.ts"
import { pendingNote } from "../processing.ts"
import { useProcessing, type ProcessingSource } from "../progress.tsx"
import { quickstartSteps } from "../snippets.ts"
import { useSpaces } from "../space-store.ts"
import { CodeBlock, docsUrl, ErrorNote, PageHeader, PagePending, Rich, useErrorText } from "../ui.tsx"
import { DEFAULT_CAPABILITIES, TokenReveal } from "./KeyPanels.tsx"

const NO_ENTRIES: ProcessingSource["snapshot"] = { entries: [], more: {} }
const IGNORE = (): void => undefined

/**
 * 检索那一步下面的一行：这个 Space 还有文件在处理时，说清楚检索结果暂时不完整。数来自处理进度，和概览、引导是同一份。
 */
function ProcessingNote({ api, space, onChecked }: { readonly api: Api; readonly space: Space; readonly onChecked: () => void }) {
  const { t } = useI18n()
  const source = useMemo((): ProcessingSource => ({ space, snapshot: NO_ENTRIES, mergeEntries: IGNORE }), [space])
  const processing = useProcessing(api, source)
  useEffect(() => { if (processing.checked) onChecked() }, [processing.checked, onChecked])
  const note = processing.checked ? pendingNote(processing.summary) : undefined
  if (note === undefined) return null
  return <p className="note small" role="status">{t(note.key, { n: note.n })}</p>
}

/**
 * Where "Next" leads, in both editions: the developer docs' own pages. Their quickstart covers hosted and self-hosted
 * side by side. The second link differs: on Cloud the authentication page (console sign-in, accounts and keys); locally
 * the self-hosting page, since a local engine has no sign-in or accounts. Not a page under the site's `/docs`: it sends
 * every `/docs` address to the docs home.
 */
function nextLinks(language: Language): { readonly guide: string; readonly second: { readonly href: string; readonly label: "quickstart.next.selfHost" | "quickstart.next.auth" }; readonly reference: string } {
  const second = edition.name === "local"
    ? { href: docsUrl(language, "/self-hosting"), label: "quickstart.next.selfHost" as const }
    : { href: docsUrl(language, "/authentication"), label: "quickstart.next.auth" as const }
  return { guide: docsUrl(language, "/quickstart"), second, reference: docsUrl(language, "/api") }
}

export function Quickstart({ api, session }: { readonly api: Api; readonly session: Session }) {
  const { t, language } = useI18n()
  const next = nextLinks(language)
  const errorText = useErrorText()
  // 和侧栏、概览同一份 Space 列表：读过的浏览器第一帧就有，没读过的等它读完。
  const shared = useSpaces(api)
  const spacesKnown = shared.spaces !== undefined || shared.error !== undefined
  const signIn = useMcpSignIn(api)
  const [issued, setIssued] = useState<IssuedKey | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const space = shared.spaces?.find((item) => item.is_default) ?? shared.spaces?.[0]
  // 连接面板、步骤和检索那一步的处理提示一起出现，“下一步”的链接不再被挤下去。
  const [noteChecked, setNoteChecked] = useState(false)
  const onNoteChecked = useCallback(() => { setNoteChecked(true) }, [])
  const revealed = useRef(false)
  if (spacesKnown && signIn !== undefined && (space === undefined || noteChecked)) revealed.current = true
  const shown = revealed.current

  const create = async () => {
    setBusy(true)
    setError("")
    try {
      setIssued(await api.createKey({
        actor_id: session.principal_id,
        name: t("quickstart.keyName"),
        grant_capabilities: DEFAULT_CAPABILITIES,
      }))
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  const steps = space === undefined
    ? undefined
    : quickstartSteps({ apiUrl: api.baseUrl, spaceId: space.id, ...(issued?.token === undefined ? {} : { token: issued.token }) })

  const shell = t("code.shell")
  return (
    <>
      <PageHeader title={t("quickstart.title")} subtitle={t("quickstart.subtitle")} />
      {!shown && <PagePending rows={4} />}
      <div hidden={!shown}>
        {/* The edition's panel: a prompt to copy on Mirabase Cloud, a key for one agent and one Space locally. */}
        <edition.AgentConnect api={api} session={session} allowKey={edition.name === "hosted" || managesTeam(session)} />
        {space !== undefined && <p className="note"><Rich text={t("quickstart.space", { name: space.name, id: space.id })} /></p>}
        <ol className="steps">
          <li>
            <div className="step">
              <h2>{t("quickstart.step1")}</h2>
              <p>{t("quickstart.step1.body")}</p>
              {issued === undefined
                ? (
                  <button type="button" className="button button-primary" disabled={busy} onClick={() => { void create() }}>
                    {t("quickstart.create")}
                  </button>
                )
                : <TokenReveal issued={issued} awaitingApproval={isAwaitingApproval(session)} />}
              <ErrorNote>{error}</ErrorNote>
            </div>
          </li>
          {steps === undefined
            ? shared.spaces !== undefined && <li><div className="step"><p className="muted">{t("quickstart.noSpace")}</p></div></li>
            : (
              <>
                <li>
                  <div className="step">
                    <h2>{t("quickstart.step2")}</h2>
                    <p>{t("quickstart.step2.body")}</p>
                    <CodeBlock code={steps.setup} label={shell} />
                  </div>
                </li>
                <li>
                  <div className="step">
                    <h2>{t("quickstart.step3")}</h2>
                    <p><Rich text={t("quickstart.step3.body")} /></p>
                    <CodeBlock code={steps.write} label={shell} />
                  </div>
                </li>
                <li>
                  <div className="step">
                    <h2>{t("quickstart.step4")}</h2>
                    <p>{t("quickstart.step4.body")}</p>
                    <CodeBlock code={steps.read} label={shell} />
                  </div>
                </li>
                <li>
                  <div className="step">
                    <h2>{t("quickstart.step5")}</h2>
                    <p>{t("quickstart.step5.body")}</p>
                    {space !== undefined && <ProcessingNote api={api} space={space} onChecked={onNoteChecked} />}
                    <CodeBlock code={steps.search} label={shell} />
                  </div>
                </li>
              </>
            )}
        </ol>
        <ErrorNote>{shared.spaces === undefined && shared.error !== undefined ? errorText(shared.error) : ""}</ErrorNote>
        <section className="stack" aria-labelledby="quickstart-next">
          <h2 id="quickstart-next" className="section-title">{t("quickstart.next")}</h2>
          <ul className="links">
            <li><a href={next.guide} target="_blank" rel="noreferrer">{t("quickstart.next.guide")}</a></li>
            <li><a href={next.second.href} target="_blank" rel="noreferrer">{t(next.second.label)}</a></li>
            <li><a href={next.reference} target="_blank" rel="noreferrer">{t("quickstart.next.reference")}</a></li>
          </ul>
        </section>
      </div>
    </>
  )
}
