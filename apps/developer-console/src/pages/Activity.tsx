/**
 * Activity (`/activity`): the requests of the account, what changed in it, and the processing queue where the edition
 * has one. The address holds the view, the filters and the open request (`pages/activity/address.ts`).
 */
import { managesTeam } from "../api.ts"
import { useStrings } from "../i18n.ts"
import { StateBlock } from "../ui.tsx"
import { useAddress, useOpen } from "../x/open.ts"
import { PageBar } from "../x/PageBar.tsx"
import type { PageProps } from "../x/types.ts"
import { readActivity } from "./activity/address.ts"
import { ChangesView } from "./activity/ChangesView.tsx"
import { QueueView } from "./activity/QueueView.tsx"
import { RequestInspector } from "./activity/RequestInspector.tsx"
import { RequestList } from "./activity/RequestList.tsx"
import { ACTIVITY_STRINGS } from "./activity/strings.ts"
import "./activity/activity.css"

export function Activity(page: PageProps) {
  const s = useStrings(ACTIVITY_STRINGS)
  const { params } = useAddress()
  const { ref } = useOpen()
  const filters = readActivity(params)
  const openId = ref?.kind === "request" ? ref.id : undefined
  if (!managesTeam(page.session)) {
    return <><PageBar title={s("title")} /><StateBlock tone="limited" title={s("denied")} /></>
  }
  return (
    <div className="x-act-page">
      <PageBar title={s("title")} />
      {filters.view === "requests" && <RequestList {...page} filters={filters} openId={openId} />}
      {filters.view === "changes" && <ChangesView {...page} />}
      {filters.view === "queue" && <QueueView {...page} />}
      {openId !== undefined && <RequestInspector key={openId} {...page} id={openId} tab={ref?.tab} />}
    </div>
  )
}
