import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"

import { edition } from "#edition"
import { isAgentKeyName } from "../agents-model.ts"
import { managesTeam, type Api, type Session } from "../api.ts"
import { BoardNotice, useBoard, useOnboarding, type Board } from "../board.tsx"
import { useI18n } from "../i18n.ts"
import { doneCount, nextStep, progressOf, reachedAt, stepsFor, type OnboardingStep } from "../onboarding.ts"
import { activityFeed, indexStatusOf, nextActionOf, pendingStateOf, type IndexStatus, type NextAction } from "../overview-model.ts"
import { factsOf, total } from "../processing.ts"
import { useProcessing } from "../progress.tsx"
import { IconButton, PageHeader, RefreshMark, Skeleton, StateBlock, StatusLabel } from "../ui.tsx"
import { SpaceMeta } from "../picker.tsx"
import { ACTIVITY_ROWS } from "../modules/activity/ActivityModule.tsx"
import { chainCells, useContextRequests, useKnowledgeMap } from "../modules/chain/chain-data.ts"
import {
  hideChecklist, ProcessingSummaryLine, readChecklistHidden, readOnboarded, rememberOnboarded, SHOW_CHECKLIST_EVENT, useAgentConnected,
} from "../modules/checklist/Checklist.tsx"
import { AppLink, NextLink } from "../modules/kit/AppLink.tsx"
import { arrangeModules } from "../modules/layout.ts"
import { ModuleLayout } from "../modules/ModuleLayout.tsx"
import { OVERVIEW_MODULES, OVERVIEW_PLACEMENT, type OverviewContext } from "../modules/overview/registry.tsx"

export { ChainStrip, type ChainCell } from "../modules/chain/ChainStrip.tsx"

/**
 * The status beside the Space: the short form of the processing summary ("Ready 99/104"), the failed count next to it
 * in the error tone (only that segment), and the one action the status leads to. An empty Space shows "No files" and
 * no action: the checklist holds the next step.
 */
function IndexLine({ status, known, action }: { readonly status: IndexStatus; readonly known: boolean; readonly action: NextAction }) {
  const { t } = useI18n()
  if (!known) return <span className="overview-index"><Skeleton width={120} height={16} /></span>
  const n = (value: number) => value.toLocaleString("en-US")
  return (
    <span className="overview-index">
      <StatusLabel tone={status.total === 0 ? "pending" : status.pending > 0 ? "active" : "ok"}>
        {status.total === 0 ? t("overview.index.none") : t("proc.short", { n: n(status.indexed), total: n(status.total) })}
      </StatusLabel>
      {status.failed > 0 && <span className="overview-index-failed">{t("proc.seg.failed", { n: n(status.failed) })}</span>}
      {status.total > 0 && action.kind === "link" && <NextLink href={action.href} className="overview-next">{t(action.label)}</NextLink>}
    </span>
  )
}

/** The Space under the title (`SpaceMeta`): a labelled picker when there are several. */
function spaceMeta(board: Board, loading: boolean): ReactNode {
  return <SpaceMeta spaces={loading && board.spaces.length === 0 ? undefined : board.spaces} current={board.space} onChange={board.setSpace} />
}

/** Whether this person hid the checklist; the palette's "Show setup checklist" brings it back on this page too. */
function useChecklistHidden(principalId: string): readonly [boolean, () => void] {
  const [hidden, setHidden] = useState(() => readChecklistHidden(principalId))
  useEffect(() => {
    const show = () => { setHidden(false) }
    window.addEventListener(SHOW_CHECKLIST_EVENT, show)
    return () => { window.removeEventListener(SHOW_CHECKLIST_EVENT, show) }
  }, [])
  return [hidden, () => { hideChecklist(principalId); setHidden(true) }]
}

/**
 * 概览：页头（所在的 Space、处理状态和下一步）下面是一组模块，按 `modules/overview/registry.tsx` 的位置排：上面一整行是
 * 上手和这个 Space（接入 Agent、空 Space 的说明、清单、从文件到上下文、记忆图谱），中间是最近动态，旁边一栏是账号速览
 * （Space、Key、用量），最下面留给整宽的模块。这里只读数据、算出每个模块要的东西，模块自己画，也自己管加载、空和出错。
 */
export function Overview({ api, session, demo, features }: { readonly api: Api; readonly session: Session; readonly demo: boolean; readonly features?: ReadonlySet<string> | undefined }) {
  const { t } = useI18n()
  const board = useBoard(api)
  // Keys, the setup dialog, request logs and recent activity are a team Owner's or Admin's; a Member reads none of them.
  const manages = managesTeam(session)
  // The first-use checklist and its dialog are the edition's: one without accounts has neither, and reads no milestones.
  const Wizard = edition.Onboarding
  const guided = manages && Wizard !== undefined
  const onboarding = useOnboarding(api, guided)
  const [wizard, setWizard] = useState<OnboardingStep | undefined>(undefined)
  const [hidden, hide] = useChecklistHidden(session.principal_id)

  // 处理进度：一进来就问服务端要总数（看板只加载了前 300 个），还在处理时接着轮询。
  const processing = useProcessing(api, board)
  // 处理的数变了，记忆多半也变了：记忆的条数跟着重读一次（只读记忆，不重读整个看板）。
  const settled = processing.summary.counts.ready + processing.summary.counts.failed + processing.summary.counts.searchable
  const lastSettled = useRef(settled)
  useEffect(() => {
    if (settled === lastSettled.current) return
    lastSettled.current = settled
    board.refreshMemories()
  }, [settled, board])
  const facts = factsOf(processing.summary)
  const { map, pending: mapPending } = useKnowledgeMap(api, board.space?.id, features)
  const [tick, setTick] = useState(0)
  const requests = useContextRequests(api, manages, tick)
  const agentConnected = useAgentConnected(api, guided && onboarding.loaded && reachedAt(onboarding.state, "agent") === undefined, tick)

  // Each step is done by its milestone or by what the account visibly holds: files in the Space, context
  // retrievals in the last 7 days, a connected agent.
  const files = Math.max(total(processing.summary.counts), board.snapshot.entries.length)
  const progress = progressOf({
    state: onboarding.state, liveKeys: board.liveKeys, files,
    contextRequests: requests.state === "ready" ? requests.total.n : 0,
    // An active MCP connection, or a live key issued for an agent ("Create key for an agent").
    agentConnected: agentConnected === true || board.keys.some((key) => key.revoked_at === undefined && isAgentKeyName(key.name)),
  })
  // Whether the checklist shows is decided once everything it counts is read; after that a reload (refresh, polling)
  // keeps the last answer, so the checklist does not vanish and come back.
  const checklistSettled = guided && onboarding.loaded && !board.loading && processing.checked && requests.state !== "loading" && agentConnected !== undefined
  const everSettled = useRef(false)
  const lastNext = useRef<OnboardingStep | undefined>(undefined)
  if (checklistSettled) {
    everSettled.current = true
    lastNext.current = nextStep(progress)
  }
  const upNext = everSettled.current ? lastNext.current : undefined

  const loading = board.loading
  const failed = !loading && board.error !== ""
  const noSpace = !loading && !failed && board.space === undefined
  // 清单：读完之后才知道显不显示。读的时候先占位，除非上次来时已经全部做完（记在本机，只管占位）。
  const checklistKnown = guided && everSettled.current
  const [onboarded] = useState(() => readOnboarded(session.principal_id))
  useEffect(() => {
    if (checklistKnown) rememberOnboarded(session.principal_id, upNext === undefined || hidden)
  }, [checklistKnown, upNext, hidden, session.principal_id])
  const refresh = () => {
    board.reload()
    onboarding.reload()
    setTick((n) => n + 1)
  }

  const status = indexStatusOf(processing.summary.counts)
  // One reveal: the blocks under the title depend on what the Space holds, how far processing is and how far the
  // checklist is. One placeholder holds the place until all three are known and the blocks are drawn together; a Space
  // opened before in this tab draws at once from what was kept. Once shown for a Space they stay through a refresh.
  const bodyReady = !loading && (failed || noSpace || board.denied || processing.checked) && (!guided || failed || noSpace || checklistKnown || onboarded || hidden)
  const revealed = useRef(new Set<string>())
  if (bodyReady) revealed.current.add(board.space?.id ?? "")
  const shown = bodyReady || revealed.current.has(board.space?.id ?? "")
  // The checklist and the connect panel belong to the account, not the Space: once drawn they stay while another Space
  // loads, and only the Space's own blocks wait behind the placeholder below.
  const accountShown = shown || revealed.current.size > 0
  const empty = !loading && !failed && !noSpace && !board.denied && processing.checked
    && board.snapshot.entries.length === 0 && board.snapshot.memories.length === 0 && status.total === 0
  const hasData = !loading && !failed && !noSpace && (board.snapshot.entries.length > 0 || board.snapshot.memories.length > 0)
  const action = nextActionOf(status, pendingStateOf(board.snapshot.entries), edition.fileWrites)
  const feed = useMemo(
    () => activityFeed(board.events, board.snapshot.entries, board.snapshot.memories, ACTIVITY_ROWS),
    [board.events, board.snapshot.entries, board.snapshot.memories],
  )
  const keyNames = useMemo(() => new Map(board.keys.map((key) => [key.id, key.name])), [board.keys])

  const context: OverviewContext = {
    api, session, demo, board, manages, loading, failed, noSpace, empty, hasData, shown, accountShown,
    checklist: {
      // A Member's checklist (the steps they can do themselves) exists wherever the edition has one.
      available: Wizard !== undefined && !hidden && (!manages || upNext !== undefined),
      steps: stepsFor(manages),
      progress: manages ? progress : undefined,
      upNext: manages ? upNext : undefined,
      doneCount: doneCount(progress),
      writeStatus: total(processing.summary.counts) > 0 ? <ProcessingSummaryLine counts={processing.summary.counts} /> : undefined,
      onHide: hide,
    },
    cells: chainCells({ t, loading, facts, map, mapPending, board, requests }),
    feed, keyNames, openStep: guided ? setWizard : undefined, tick,
  }
  const arrangement = arrangeModules(OVERVIEW_PLACEMENT, OVERVIEW_MODULES, context)

  return (
    <div className="dash">
      <PageHeader
        route="/"
        space={(
          <div className="overview-meta">
            {spaceMeta(board, loading)}
            {!failed && !noSpace && board.space !== undefined && (
              <IndexLine status={status} known={shown && processing.checked && !loading} action={action} />
            )}
          </div>
        )}
        action={<IconButton label={t("overview.refresh")} busy={loading} onClick={refresh}><RefreshMark /></IconButton>}
      />
      {loading && <p className="visually-hidden" role="status">{t("overview.loading")}</p>}
      {demo && <p className="note note-warning" role="status">{t("overview.demo")}</p>}
      {failed
        ? (
          // The board's error is already one translated sentence (`useErrorText`): never the server's own text.
          <StateBlock
            tone="error" title={t("overview.error.title")}
            action={<button type="button" className="button button-quiet" onClick={refresh}>{t("common.retry")}</button>}
          >
            {board.error}
            {/* A code the console has no sentence for: one muted line, for support. */}
            {board.errorCode !== undefined && <span className="error-code"> {t("error.codeLine", { code: board.errorCode })}</span>}
          </StateBlock>
        )
        : <BoardNotice board={board} />}
      {noSpace && (
        <StateBlock title={t("quickstart.noSpace")} action={<AppLink href="/spaces" className="button button-quiet">{t("overview.noSpace.action")}</AppLink>}>
          {t("overview.noSpace.body")}
        </StateBlock>
      )}

      <ModuleLayout arrangement={arrangement} label={t("module.rail")} />

      {wizard !== undefined && Wizard !== undefined && (
        <Wizard
          api={api} session={session} board={board} onboarding={onboarding} progress={progress} processing={processing}
          lit={[files > 0, facts.searchable.n > 0, board.memoryTally.n > 0, requests.state === "ready" && requests.total.n > 0]}
          step={wizard} onStep={setWizard} onClose={() => { setWizard(undefined); onboarding.reload() }}
        />
      )}
    </div>
  )
}
