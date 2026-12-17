import type { ReactNode } from "react"

import { edition } from "#edition"
import type { Api, Session } from "../../api.ts"
import type { Board } from "../../board.tsx"
import type { OnboardingStep, Progress } from "../../onboarding.ts"
import type { FeedItem } from "../../overview-model.ts"
import { Skeleton } from "../../ui.tsx"
import { AccessModule } from "../access/AccessModule.tsx"
import { ActivityModule } from "../activity/ActivityModule.tsx"
import { ChainModule } from "../chain/ChainStrip.tsx"
import type { ChainCell } from "../chain/ChainStrip.tsx"
import { ChecklistModule } from "../checklist/Checklist.tsx"
import { EmptySpaceModule } from "../empty-space/EmptySpace.tsx"
import { GraphModule } from "../graph/GraphModule.tsx"
import { KeysModule } from "../keys/KeysModule.tsx"
import type { ModuleDef, Placement } from "../layout.ts"
import { SpacesModule } from "../spaces/SpacesModule.tsx"
import { UsageModule } from "../usage/UsageModule.tsx"

/** What the Overview knows when it draws its modules. Read-only: a module asks the Overview to act through the callbacks. */
export type OverviewContext = {
  readonly api: Api
  readonly session: Session
  readonly demo: boolean
  readonly board: Board
  /** A team Owner or Admin: keys, setup steps, request logs and recent activity are theirs. */
  readonly manages: boolean
  readonly loading: boolean
  /** The board could not be read: the Overview shows one error and no modules that depend on it. */
  readonly failed: boolean
  readonly noSpace: boolean
  /** The Space has nothing in it yet (read to the end). */
  readonly empty: boolean
  readonly hasData: boolean
  /**
   * The Space's own modules can be drawn: what it holds, how far processing is and how far the checklist is are all
   * known (or were, for this Space, earlier in this tab). Until then one placeholder holds their place, so they arrive
   * together instead of one by one.
   */
  readonly shown: boolean
  /**
   * Some Space has been shown in this tab: the modules that belong to the account, not the Space (connect an agent, the
   * checklist, the rail), stay while another Space loads.
   */
  readonly accountShown: boolean
  readonly checklist: {
    /** The checklist is drawn: the edition has one, this person did not hide it, and (for an Owner or Admin) a step is left. */
    readonly available: boolean
    /** The steps this role works through (a Member's start at "Retrieve context"). */
    readonly steps: readonly OnboardingStep[]
    /** `undefined` for a Member: the milestones are an Owner's or Admin's. */
    readonly progress: Progress | undefined
    /** `undefined`: nothing left to do, or not known yet. */
    readonly upNext: OnboardingStep | undefined
    readonly doneCount: number
    /** The processing line under "Write a file". */
    readonly writeStatus: ReactNode
    readonly onHide: () => void
  }
  readonly cells: readonly ChainCell[]
  readonly feed: readonly FeedItem[]
  /** Key names by key id, for recent activity. */
  readonly keyNames: ReadonlyMap<string, string>
  /** Opens the setup dialog at a step; `undefined` for a Member and in an edition without one. */
  readonly openStep: ((step: OnboardingStep) => void) | undefined
  /** Goes up by one on Refresh: modules that read on their own read again. */
  readonly tick: number
}

/**
 * Where each module of the Overview goes. Top: setting up and the Space itself, the whole width. Main: what happened.
 * Rail: the account at a glance. Bottom: room for a module that needs the whole width below everything else.
 *
 * `connections-graph` is reserved: the graph of which Agents, keys and connected apps reach which Space, and whether
 * they read or also write. It has its place here and no module yet; registering one under this id in
 * `OVERVIEW_MODULES` puts it on the page without touching any other module.
 */
export const OVERVIEW_PLACEMENT = {
  agent: { region: "top", order: 10 },
  "empty-space": { region: "top", order: 20 },
  checklist: { region: "top", order: 30 },
  pending: { region: "top", order: 35 },
  chain: { region: "top", order: 40 },
  graph: { region: "top", order: 50 },
  activity: { region: "main", order: 10 },
  access: { region: "main", order: 20 },
  spaces: { region: "rail", order: 10 },
  keys: { region: "rail", order: 20 },
  usage: { region: "rail", order: 30 },
  "connections-graph": { region: "bottom", order: 10 },
} as const satisfies Readonly<Record<string, Placement>>

export type OverviewModuleId = keyof typeof OVERVIEW_PLACEMENT

/** The board was read and has a Space: the modules that show what is in it can draw. */
const hasSpace = (context: OverviewContext): boolean => !context.failed && !context.noSpace

/** Before the first reveal: one quiet placeholder where the Space's blocks will go, so nothing arrives piece by piece. */
function OverviewPending() {
  return (
    <div className="overview-pending" aria-hidden="true">
      <div className="overview-pending-head"><Skeleton width={120} height={16} /><Skeleton width={96} height={16} /></div>
      <div className="overview-pending-row">
        {Array.from({ length: 4 }, (_unused, index) => <span key={index}><Skeleton width={72} height={12} /><Skeleton width={96} height={40} /></span>)}
      </div>
      <Skeleton height={240} />
    </div>
  )
}

export const OVERVIEW_MODULES: Readonly<Partial<Record<OverviewModuleId, ModuleDef<OverviewContext, ReactNode>>>> = {
  // An Owner or Admin gets the connect panel when connecting an agent is the next step; a Member, who has no setup
  // dialog, gets the sign-in prompt (drawn only where MCP sign-in is on).
  agent: {
    // In an edition without a checklist (local) the panel shows while the Space is empty, as the way to start.
    shown: (c) => c.accountShown && hasSpace(c) && (!c.manages || (edition.Onboarding === undefined ? c.empty : c.checklist.upNext === "agent")),
    render: (c) => <edition.AgentConnect api={c.api} session={c.session} allowKey={c.manages && !c.demo} />,
  },
  "empty-space": {
    shown: (c) => c.shown && c.empty,
    render: (c) => (
      <EmptySpaceModule
        manages={c.manages} keyReady={c.checklist.progress?.key === true}
        onWrite={c.openStep === undefined ? undefined : () => { c.openStep?.("write") }}
      />
    ),
  },
  checklist: {
    shown: (c) => c.accountShown && c.checklist.available && !c.failed,
    render: (c) => (
      <ChecklistModule
        steps={c.checklist.steps} progress={c.checklist.progress} upNext={c.checklist.upNext} collapsible={c.hasData}
        writeStatus={c.checklist.writeStatus} onStep={c.openStep} onHide={c.checklist.onHide}
      />
    ),
  },
  // The one placeholder for the Space's own modules (chain, graph, the empty Space) until they can be drawn together.
  pending: { shown: (c) => !c.shown && hasSpace(c), render: () => <OverviewPending /> },
  chain: { shown: (c) => c.shown && hasSpace(c) && !c.empty, render: (c) => <ChainModule cells={c.cells} /> },
  graph: { shown: (c) => c.shown && c.hasData, render: (c) => <GraphModule board={c.board} /> },
  // The main column and the rail are drawn with the first reveal and then stay: while another Space loads, activity
  // holds its room in its own loading state, so the rail beside it does not move across the page and back.
  activity: {
    shown: (c) => c.accountShown && c.manages && hasSpace(c),
    render: (c) => <ActivityModule loading={c.loading || !c.shown} feed={c.feed} withAction={c.hasData} keyNames={c.keyNames} />,
  },
  // As before, not while the Space on the page is read again; it does stay while another Space loads (`!c.shown`).
  access: { shown: (c) => c.accountShown && !c.manages && !c.failed && (!c.loading || !c.shown), render: () => <AccessModule /> },
  spaces: { shown: (c) => c.accountShown && hasSpace(c), render: (c) => <SpacesModule board={c.board} /> },
  keys: { shown: (c) => c.accountShown && c.manages && hasSpace(c), render: (c) => <KeysModule keys={c.board.keys} complete={c.board.keysComplete} loading={c.loading} /> },
  usage: { shown: (c) => c.accountShown && !c.failed, render: (c) => <UsageModule api={c.api} tick={c.tick} /> },
}
