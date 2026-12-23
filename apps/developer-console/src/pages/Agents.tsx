/**
 * Agents (`/agents`): the agents that can use the account and its API keys, one row each, and in the inspector's place
 * an open row, "Connect agent" or "New API key". The address holds all of it (`pages/agents/address.ts`).
 *
 * The panels stay mounted while the rows are read again: "New API key" shows a key that is shown once.
 */
import { lazy, Suspense, useCallback } from "react"

import { edition } from "#edition"
import { managesTeam } from "../api.ts"
import { useStrings } from "../i18n.ts"
import { useMcpSignIn } from "../features.ts"
import { Skeleton } from "../ui.tsx"
import { useAddress, useOpen } from "../x/open.ts"
import { PageBar } from "../x/PageBar.tsx"
import type { PageProps } from "../x/types.ts"
import { AGENT_TABS, closePlacePatch, placeOf, readAgentFilters } from "./agents/address.ts"
import { AgentInspector } from "./agents/AgentInspector.tsx"
import { AgentList } from "./agents/AgentList.tsx"
import type { ConnectPanelProps, NewKeyProps } from "./agents/contract.ts"
import { rowOfKey, rowOfRef } from "./agents/sources.ts"
import { AGENTS_STRINGS } from "./agents/strings.ts"
import { useAgentSources } from "./agents/use-agent-sources.ts"
import "./agents/agents.css"

const SharedConnectPanel = lazy(() => import("./agents/ConnectPanel.tsx").then((module) => ({ default: module.ConnectPanel })))
const NewKey = lazy(() => import("./agents/NewKey.tsx").then((module) => ({ default: module.NewKey })))

/** The shared panel for an edition that has none of its own (`Edition.ConnectPanel`). */
function DefaultConnectPanel(props: ConnectPanelProps) {
  const signIn = useMcpSignIn(props.api)
  const issue = edition.issueAgentKey
  return <SharedConnectPanel {...props} signIn={signIn === true} allowKey={managesTeam(props.session)} {...(issue === undefined ? {} : { issue })} />
}

export function Agents(page: PageProps) {
  const { api, session, space } = page
  const s = useStrings(AGENTS_STRINGS)
  const { params, set } = useAddress()
  const { open } = useOpen()
  const sources = useAgentSources(api, session)
  const { reload } = sources
  const place = placeOf(params)
  const read = sources.state === "ready" ? sources.read : undefined
  const row = read === undefined || place?.panel !== "record" ? undefined : rowOfRef(read.rows, place.ref)

  const close = useCallback(() => { set(closePlacePatch) }, [set])
  const changed = useCallback(() => { void reload() }, [reload])
  const openAgent = useCallback<NewKeyProps["onOpenAgent"]>((what) => {
    void reload().then((fresh) => {
      const found = fresh?.rows.find((item) => ("connectionId" in what ? item.connection?.id === what.connectionId : item === rowOfKey(fresh.rows, what.keyId)))
      if (found?.open !== undefined) open({ kind: found.open, id: found.id })
    })
  }, [open, reload])

  const panel = { ...page, spaceId: space?.id, onClose: close, onIssued: changed, onOpenAgent: openAgent }
  const ConnectPanel = edition.ConnectPanel ?? DefaultConnectPanel
  return (
    <div className="x-agt-page">
      <PageBar title={s("title")} />
      {read !== undefined && <AgentList {...page} read={read} filters={readAgentFilters(params)} openRow={row} onChanged={changed} />}
      <Suspense fallback={<Skeleton height={160} />}>
        {place?.panel === "connect" && <ConnectPanel {...panel} start={place.start} />}
        {/* Another key to start from is another form. */}
        {place?.panel === "newKey" && <NewKey key={place.replace ?? place.from ?? "new"} {...panel} replace={place.replace} from={place.from} />}
      </Suspense>
      {read !== undefined && row !== undefined && (
        <AgentInspector
          key={row.id} {...page} row={row} read={read} tab={AGENT_TABS.find((tab) => tab === params.get("tab")) ?? "overview"}
          onClose={close} onChanged={changed}
        />
      )}
    </div>
  )
}
