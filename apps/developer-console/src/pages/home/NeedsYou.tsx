/**
 * Needs you: one question at a time, with what it rests on and its answers; beside it what waits behind it
 * (`needs-model.ts` decides what and in which order). The question stays until it is answered or put off, whatever
 * arrives meanwhile. The block is as high as what it shows: one line where nothing waits.
 *
 * Confirm, Reject and Reprocess are the verbs of the Memory and Files pages, read through the registry, so they do
 * here what they do there. A decision is held a few seconds (`shell/held.ts`); the page bar has its Undo. With the
 * focus on the question Y confirms, N rejects and E corrects a memory. The focus is not taken when the page loads.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"

import type { Api, Space } from "../../api.ts"
import { formatNumber, localeOf, useI18n, useStrings } from "../../i18n.ts"
import { failureReasonText } from "../../processing.ts"
import { placeHref } from "../../routes.ts"
import { onDecision, useSettled } from "../../shell/held.ts"
import { useKeys } from "../../shell/keys.ts"
import { notify } from "../../shell/notice-store.ts"
import { useStored } from "../../shell/store.ts"
import type { Entry, Memory } from "../../space-data.ts"
import { addTallies, exactly, tallyText, type Tally } from "../../tally.ts"
import { ageText } from "../../time.ts"
import { ConfirmFoot } from "../../x/ConfirmFoot.tsx"
import { onLinkClick, recordHref, spaceHref } from "../../x/open.ts"
import { shownPath } from "../../x/paths.ts"
import { useVerbContext, verbSetOf, VERBS, type Verb, type VerbScope, type VerbSet } from "../../x/registry.ts"
import type { Capabilities } from "../../x/types.ts"
import { usePhone } from "../../x/use-phone.ts"
import { useVerbRun } from "../../x/VerbButtons.tsx"
import { arrive, fly } from "../../motion.ts"
import { needRows, NEEDS_CAP, type NeedRow, type NeedsInput } from "./needs-model.ts"
import { useOpenLabel } from "./open-label.ts"
import { HOME_STRINGS } from "./strings.ts"
import { failedRequestsHref, withIgnored, withoutIgnored } from "./verbs.ts"
import { plainKeyName } from "../../principal-name.ts"

const NO_IGNORED: readonly string[] = []
const NONE: readonly string[] = []
const MEMORY_ANSWERS: readonly string[] = ["confirm", "reject", "correct"]
/** What waits is listed up to here; the last line then counts the rest. */
const WAITING = 4
const WAITING_PHONE = 2
/** A question longer than this is set smaller. */
const LONG = 72

/** The answers that run registry verbs, the first one solid: drawn disabled until the verbs are read. */
function Answers<T extends { readonly id: string }>({ kind, ids, set, onAnswer }: {
  readonly kind: "memory" | "file"
  readonly ids: readonly string[]
  readonly set: VerbSet<T>
  readonly onAnswer?: () => void
}) {
  const { t } = useI18n()
  const box = useRef<HTMLSpanElement>(null)
  const { asking, busy, start, confirm, cancel } = useVerbRun(set)
  if (asking !== undefined) {
    return <ConfirmFoot text={asking.text} danger={asking.verb.danger === true} onConfirm={confirm} onCancel={cancel} returnTo={() => box.current?.closest<HTMLElement>("[data-question]")} />
  }
  const list: readonly Verb<T>[] = set.items.length === 1 ? set.menu : set.bulk
  // A verb that cannot run on this record (reprocessing a file that will fail again) is not drawn here: the
  // record says why.
  const shown: readonly { readonly id: string; readonly label: string; readonly verb: Verb<T> | undefined }[] = set.ready
    ? ids.flatMap((id) => {
      const verb = list.find((item) => item.id === id)
      return verb === undefined || set.reasonOf(verb) !== undefined ? [] : [{ id, label: t(verb.label), verb }]
    })
    : ids.flatMap((id) => {
      const info = VERBS[kind].find((item) => item.id === id)
      return info === undefined ? [] : [{ id, label: t(info.label), verb: undefined }]
    })
  return (
    <span ref={box} className="x-home-verbs" aria-busy={!set.ready || busy !== undefined}>
      {shown.map(({ id, label, verb }, at) => (
        <button
          key={id} type="button" className="x-button" data-primary={at === 0 ? "true" : undefined} data-verb={id} disabled={verb === undefined || busy !== undefined}
          onClick={() => { if (verb !== undefined) { onAnswer?.(); start(verb) } }}
        >
          {label}
        </button>
      ))}
    </span>
  )
}

function GoTo({ href, main = false, children }: { readonly href: string; readonly main?: boolean; readonly children: ReactNode }) {
  return <a className="x-button" data-primary={main ? "true" : undefined} href={href} onClick={onLinkClick}>{children}</a>
}

export type NeedsYouProps = {
  readonly api: Api
  readonly space: Space
  readonly caps: Capabilities
  readonly input: Omit<NeedsInput, "spaceId" | "ignored" | "decided" | "drawn" | "now" | "cap">
  /** The path of the file a memory came from, where Home knows it. */
  readonly pathOf: (entryId: string) => string | undefined
  /** Some of the checks (keys, requests, alerts) could not be read. */
  readonly partial: string | undefined
  readonly checking: boolean
  readonly onRetry: () => void
  /** A verb ran on a record: the lists of Home are read again. */
  readonly onChanged: () => void
}

/** What a row asks: its kind where the question does not say it, the question in one sentence, what it rests on, and the answers. */
type Asked = { readonly kind?: string; readonly bad?: boolean; readonly text: string; readonly evidence?: ReactNode; readonly answers: ReactNode }

export function NeedsYou({ api, space, caps, input, pathOf, partial, checking, onRetry, onChanged }: NeedsYouProps) {
  const { t, language } = useI18n()
  const s = useStrings(HOME_STRINGS)
  const openLabel = useOpenLabel()
  const phone = usePhone()
  const [ignored, setIgnored] = useStored<readonly string[]>(`ignored.${space.id}`, NO_IGNORED)
  const settled = useSettled()
  const decided = useMemo(() => new Set([...settled].filter(([, state]) => state.state !== "failed").map(([id]) => id)), [settled])
  // The question in view and the memories listed with it stay while newer ones arrive.
  const drawn = useRef<readonly Memory[]>([])
  const now = new Date()
  const rows = needRows({ ...input, spaceId: space.id, ignored, decided, drawn: drawn.current.filter((memory) => !decided.has(memory.id)), now, cap: NEEDS_CAP })
  drawn.current = rows.flatMap((row) => (row.type === "memory" ? [row.memory] : []))
  const answeredMemory = useRef<Memory | undefined>(undefined)
  // Put off with Later: behind all others, in the order they were put off.
  const [later, setLater] = useState<readonly string[]>(NONE)
  const [chosen, setChosen] = useState<string | undefined>(undefined)
  const order = [...rows.filter((row) => !later.includes(row.key)), ...later.flatMap((key) => rows.filter((row) => row.key === key))]
  const current = order.find((row) => row.key === chosen) ?? order[0]
  useEffect(() => { if (current?.key !== chosen) setChosen(current?.key) }, [current?.key, chosen])
  // Undo asks the question again.
  useEffect(() => onDecision((held, state) => {
    const memory = answeredMemory.current
    if (state !== "undone" || memory === undefined || !(held.ids ?? [held.id.slice(held.id.indexOf(":") + 1)]).includes(memory.id)) return
    drawn.current = [memory, ...drawn.current.filter((item) => item.id !== memory.id)]
    setChosen(`memory:${memory.id}`)
  }), [])
  const waiting = order.filter((row) => row !== current)
  // A line that stands for several counts as that many.
  const sizeOf = (row: NeedRow): Tally => {
    if (row.type === "moreReview" || row.type === "moreFailed" || row.type === "moreAlerts") return row.n
    return exactly(row.type === "moreKeys" || row.type === "otherKeys" || row.type === "moreAgents" || row.type === "moreSpaces" ? row.n : 1)
  }
  const total = (list: readonly NeedRow[]): string => tallyText(addTallies(...list.map(sizeOf)), language)

  const scope = useMemo<VerbScope>(() => ({ api, spaceId: space.id, caps, done: () => { onChanged() } }), [api, space.id, caps, onChanged])
  const memoryVerbs = useVerbContext<Memory>("memory", scope)
  const fileVerbs = useVerbContext<Entry>("file", scope)
  const setOf = (memory: Memory): VerbSet<Memory> => verbSetOf("memory", memoryVerbs.verbs, [memory], memoryVerbs.ctx)

  const block = useRef<HTMLDivElement>(null)
  const mark = useRef<HTMLElement>(null)
  // The answered question leaves for the row it was about. Where the square starts is read before the question goes.
  const answered = (row: NeedRow) => {
    if (row.type !== "memory") return
    answeredMemory.current = row.memory
    fly(mark.current, document.querySelector(`[data-testid="feed"] [data-key="${CSS.escape(row.key)}"] .x-home-row-mark`))
  }
  const answering = useRef(false)
  const before = useRef(current?.key)
  useEffect(() => {
    if (before.current === current?.key) return
    before.current = current?.key
    arrive(block.current === null ? [] : [...block.current.children], 12)
    // The answer's button is gone with the question: who was on it is on the next one.
    if (answering.current) block.current?.focus({ preventScroll: true })
    answering.current = false
  }, [current?.key])
  const withFocus = () => { answering.current = block.current?.contains(document.activeElement) === true }

  const decide = (id: "confirm" | "reject" | "correct"): false | undefined => {
    if (current?.type !== "memory") return false
    const set = setOf(current.memory)
    const verb = set.menu.find((item) => item.id === id)
    if (verb === undefined || set.reasonOf(verb) !== undefined) return false
    withFocus()
    if (id !== "correct") answered(current)
    void set.run(verb)
    return undefined
  }
  useKeys("list", { y: () => decide("confirm"), n: () => decide("reject"), e: () => decide("correct") })

  const number = (n: number): string => formatNumber(n, language)
  const ignore = (entry: Entry) => {
    const next = withIgnored(ignored, entry.id)
    withFocus()
    setIgnored(next)
    notify({ text: s("home.ignored", { path: shownPath(entry.file?.path ?? entry.title) }), undo: () => { setIgnored(withoutIgnored(next, entry.id)) } })
  }
  const putOff = (row: NeedRow) => {
    withFocus()
    setLater((keys) => [...keys.filter((key) => key !== row.key), row.key])
    setChosen(waiting[0]?.key)
  }

  const ask = (row: NeedRow): Asked => {
    switch (row.type) {
      case "memory": {
        const { memory } = row
        const path = memory.entry_id === undefined ? undefined : pathOf(memory.entry_id)
        const age = ageText(memory.created_at, language, now)
        return {
          kind: s("home.kind.memory"), text: memory.text,
          evidence: <><a className="x-home-evidence" href={recordHref({ kind: "memory", id: memory.id }, space.id)} onClick={onLinkClick}>{path !== undefined ? <span className="x-mono">{shownPath(path)}</span> : memory.origin === "conversation" ? s("home.fromConversation") : t("x.open")}</a><span>{age}</span></>,
          answers: <Answers key={row.key} kind="memory" ids={MEMORY_ANSWERS} set={setOf(memory)} onAnswer={() => { withFocus(); answered(row) }} />,
        }
      }
      case "moreReview":
        return { kind: s("home.kind.memory"), text: s("home.needs.moreReview", { n: tallyText(row.n, language) }), answers: <GoTo main href={`${spaceHref("/memory", space.id)}&status=candidate`}>{s("home.review")}</GoTo> }
      case "failed": {
        const { entry } = row
        return {
          bad: true, text: s("home.needs.failed", { path: shownPath(entry.file?.path ?? entry.title) }), evidence: failureReasonText(entry.knowledge.error?.code, language),
          answers: (
            <>
              <Answers key={row.key} kind="file" ids={["reprocess"]} set={verbSetOf("file", fileVerbs.verbs, [entry], fileVerbs.ctx)} onAnswer={withFocus} />
              <GoTo href={recordHref({ kind: "file", id: entry.id }, space.id)}>{t("x.open")}</GoTo>
              <button type="button" className="x-button" onClick={() => { ignore(entry) }}>{s("home.ignore")}</button>
            </>
          ),
        }
      }
      case "moreFailed":
        return {
          bad: true, text: s("home.needs.moreFailed", { n: tallyText(row.n, language) }),
          answers: (
            <>
              <Answers key={row.key} kind="file" ids={["reprocess"]} set={verbSetOf("file", fileVerbs.verbs, row.entries, fileVerbs.ctx)} onAnswer={withFocus} />
              <GoTo href={`${spaceHref("/files", space.id)}&state=failed`}>{t("x.open")}</GoTo>
            </>
          ),
        }
      case "key": {
        const used = row.apiKey.last_used_at
        return {
          kind: s("home.kind.key"), text: row.days === 0 ? s("home.needs.keyToday", { name: plainKeyName(row.apiKey.name) }) : s("home.needs.key", { name: plainKeyName(row.apiKey.name), n: row.days }),
          evidence: used === undefined ? s("home.needs.neverUsed") : s("home.needs.lastUsed", { time: ageText(used, language, now) }),
          answers: <GoTo main href={recordHref({ kind: "key", id: row.apiKey.id }, space.id)}>{openLabel("agents.keys")}</GoTo>,
        }
      }
      // Not `kind=key`: a key that an agent uses is listed under Agents.
      case "moreKeys":
        return { kind: s("home.kind.key"), text: s("home.needs.moreKeys", { n: number(row.n) }), answers: <GoTo main href={placeHref("agents", { expiring: "1" })}>{openLabel("agents.keys")}</GoTo> }
      case "otherKeys":
        return { kind: s("home.kind.key"), text: s("home.needs.otherKeys", { n: number(row.n) }), answers: <GoTo main href={placeHref("agents", { scope: "all", expiring: "1" })}>{openLabel("agents.keys")}</GoTo> }
      case "agent":
        return {
          kind: s("home.kind.agent"), bad: true, text: s("home.needs.agent", { agent: row.agent, n: tallyText(row.n, language) }), evidence: s(`home.needs.agent.${row.cause}`),
          answers: <GoTo main href={failedRequestsHref(row.cause, row.oneKey ? row.sample : undefined)}>{openLabel("activity")}</GoTo>,
        }
      case "moreAgents":
        return { kind: s("home.kind.agent"), bad: true, text: s("home.needs.moreAgents", { n: number(row.n) }), answers: <GoTo main href={failedRequestsHref(row.cause)}>{openLabel("activity")}</GoTo> }
      case "alert": {
        const paused = row.alert.kind === "balance_depleted" || row.alert.kind === "debt"
        return {
          kind: s("home.kind.account"), bad: paused, text: s(`home.alert.${row.alert.kind}`), evidence: paused ? s("home.alert.paused") : ageText(row.alert.created_at, language, now),
          answers: <GoTo main href={placeHref("settings.usage")}>{openLabel("settings.usage")}</GoTo>,
        }
      }
      case "moreAlerts":
        return { kind: s("home.kind.account"), text: s("home.needs.moreAlerts", { n: tallyText(row.n, language) }), answers: <GoTo main href={placeHref("settings.usage")}>{openLabel("settings.usage")}</GoTo> }
      case "usage":
        return {
          kind: s("home.kind.account"), text: s("home.needs.usage", { n: number(row.percent) }),
          evidence: s("home.needs.resets", { date: new Date(row.resets).toLocaleDateString(localeOf(language), { month: "short", day: "numeric", timeZone: "UTC" }) }),
          answers: <GoTo main href={placeHref("settings.usage")}>{openLabel("settings.usage")}</GoTo>,
        }
      case "space": {
        const values = { space: row.name, n: tallyText(row.failed, language), m: tallyText(row.review, language) }
        const key = row.failed.n > 0 && row.review.n > 0 ? "home.needs.space" : row.failed.n > 0 ? "home.needs.spaceFailed" : "home.needs.spaceReview"
        return { kind: s("home.kind.space"), text: s(key, values), answers: <GoTo main href={spaceHref("/", row.spaceId)}>{t("x.open")}</GoTo> }
      }
      case "moreSpaces":
        return { kind: s("home.kind.space"), text: s("home.needs.moreSpaces", { n: number(row.n) }), answers: <GoTo main href={placeHref("settings.spaces")}>{t("x.open")}</GoTo> }
      case "reviews":
        return { kind: s("home.kind.reviews"), text: s("home.needs.reviews", { n: number(row.n) }), answers: <GoTo main href={spaceHref("/reviews", space.id)}>{openLabel("reviews")}</GoTo> }
    }
  }

  const asked = current === undefined ? undefined : ask(current)
  const square = <i ref={mark} className="x-home-square" data-tone={asked?.bad === true ? "bad" : undefined} />
  const max = phone ? WAITING_PHONE : WAITING
  const listed = waiting.slice(0, waiting.length > max ? max - 1 : max)
  const rest = waiting.slice(listed.length)
  return (
    <section className="x-home-needs" data-block="needs" aria-labelledby="x-home-needs">
      <h2 id="x-home-needs" className="visually-hidden">{s("home.needs")}</h2>
      <div ref={block} className="x-home-question" data-testid="question" data-question={current?.key ?? ""} data-type={current?.type} data-keys="list" tabIndex={current?.type === "memory" ? 0 : -1} aria-labelledby="x-home-question">
        {asked === undefined ? (
          <>
            <p id="x-home-question" className="x-home-ask-text" role="status">{partial ?? (checking ? t("common.loading") : s("home.nothing"))}</p>
            {partial && <p className="x-home-answers"><button type="button" className="x-button" onClick={onRetry}>{t("common.retry")}</button></p>}
          </>
        ) : (
          <>
            {asked.kind !== undefined && <p className="x-home-kind">{square}{asked.kind}</p>}
            <p id="x-home-question" className="x-home-ask-text" data-long={asked.text.length > LONG ? "true" : undefined} title={asked.text}>{asked.kind === undefined && square}{asked.text}</p>
            {asked.evidence !== undefined && <p className="x-home-evidence-line">{asked.evidence}</p>}
            <div className="x-home-answers">
              {asked.answers}
              {current !== undefined && waiting.length > 0 && <button type="button" className="x-button x-home-bare" onClick={() => { putOff(current) }}>{s("home.later")}</button>}
            </div>
          </>
        )}
      </div>
      <div className="x-home-waiting">
        {waiting.length > 0 && <p className="x-lab">{s("home.more", { n: total(waiting) })}</p>}
        <ul data-testid="waiting">
          {listed.map((row) => {
            const { text, bad } = ask(row)
            return (
              <li key={row.key} data-type={row.type}>
                <button type="button" title={text} onClick={() => { setChosen(row.key); setLater((keys) => keys.filter((key) => key !== row.key)); block.current?.focus({ preventScroll: true }) }}>
                  <i className="x-home-square" data-tone={bad === true ? "bad" : undefined} /><span>{text}</span>
                </button>
              </li>
            )
          })}
          {rest.length > 0 && <li className="x-home-rest" data-type="rest">{s("home.others", { n: total(rest) })}</li>}
        </ul>
        {partial && asked !== undefined && (
          <p className="x-home-partial">
            <span>{partial}</span>
            <button type="button" className="x-button x-home-bare" data-size="small" onClick={onRetry}>{t("common.retry")}</button>
          </p>
        )}
      </div>
    </section>
  )
}
