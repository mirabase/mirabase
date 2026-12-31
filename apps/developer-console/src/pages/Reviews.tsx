/**
 * Reviews: the file changes waiting for a decision. An agent whose Space membership says "propose changes" does not
 * change another member's file; its write is kept as a proposal until someone who may edit that file directly
 * approves or rejects it. Approving creates a new version of the file; rejecting leaves the file as it is.
 *
 * Shared by both editions. The list is of the Space in view, or of every Space (`scope=all`); a proposal opens with its difference from the version it was
 * made against. Deciding takes `knowledge:write` (and, on the engine, being the Space's owner or an editor who is not
 * limited to proposals): a caller without it sees the same list without the two buttons. A decision that arrives late
 * (someone else decided first, or the file changed: 409) says so and reads the list again. Where proposals cannot
 * be read with this sign-in at all (a console session the engine sends to an API key), the page says so. Mirabase Cloud
 * does not list this page yet: its console sessions cannot read proposals.
 *
 * The engine lets only a reviewer decide: `knowledge:write` plus owning the Space or editing it directly. The console
 * checks the capability and tells the proposal's own author why there are no buttons; any other refusal is shown as a
 * translated sentence after the click. Authors and deciders are named, never shown as principal ids.
 */
import { useCallback, useEffect, useRef, useState } from "react"

import { createAccessApi, PROPOSAL_STATUSES, PROPOSALS_PER_SPACE, type AccessKey, type Principal, type Proposal, type ProposalDiff, type ProposalStatus, type ReviewDecision } from "../access-api.ts"
import { NoticeBar, useCapabilities, type Notice } from "../actions.tsx"
import { ApiError, type Space } from "../api.ts"
import { UnifiedDiff } from "../diff.tsx"
import { lookup, useI18n } from "../i18n.ts"
import { NextLink } from "../modules/kit/AppLink.tsx"
import { principalName } from "../principal-name.ts"
import { REVIEW_SPACES, setOpenReviews } from "../review-count.ts"
import { formatBytes } from "../snippets.ts"
import { loadSpaces, useSpaces } from "../space-store.ts"
import { ActionsHeader, ErrorNote, ErrorState, PageHeader, PagePending, Skeleton, StateBlock, Time, useErrorText } from "../ui.tsx"
import { Also } from "../x/Also.tsx"
import { asksAll, useAddress } from "../x/open.ts"
import { ScopeSwitch, SeeAll } from "../x/ScopeSwitch.tsx"
import type { PageProps } from "../x/types.ts"

/** The height held for a diff being read: that of a change of a few lines. */
const DIFF_WAIT = 103

type Row = { readonly proposal: Proposal; readonly space: Space }
type Detail = {
  readonly row: Row
  readonly proposal: Proposal
  readonly diff: ProposalDiff | undefined
  readonly diffError: string
}
type People = { readonly principals: readonly Principal[]; readonly keys: readonly AccessKey[] }

/** The sign-in cannot use the proposal routes at all: a console session, which the engine sends to an API key. */
const keyOnly = (error: unknown): boolean => error instanceof ApiError && error.status === 403 && error.code === "api_key_required"

/** Open proposals oldest first (the longest waiting at the top); decided ones newest decision first. */
export function sortProposals(rows: readonly Row[], status: ProposalStatus): readonly Row[] {
  if (status === "open") return rows.toSorted((a, b) => a.proposal.created_at.localeCompare(b.proposal.created_at))
  const at = (row: Row) => row.proposal.reviewed_at ?? row.proposal.created_at
  return rows.toSorted((a, b) => at(b).localeCompare(at(a)))
}

export function Reviews({ api, session, space, spaces: spacesState }: PageProps) {
  const { t, language } = useI18n()
  const { params } = useAddress()
  const all = asksAll(params)
  const errorText = useErrorText()
  const capabilities = useCapabilities(api)
  const { spaces, error: spacesError } = useSpaces(api)
  const [status, setStatus] = useState<ProposalStatus>("open")
  const [rows, setRows] = useState<readonly Row[] | undefined>(undefined)
  const [truncated, setTruncated] = useState(false)
  const [failure, setFailure] = useState<{ readonly keyOnly: boolean; readonly error: unknown } | undefined>(undefined)
  const [people, setPeople] = useState<People | undefined>(undefined)
  const [detail, setDetail] = useState<Detail | undefined>(undefined)
  const [opening, setOpening] = useState("")
  const [decisionError, setDecisionError] = useState("")
  const [deciding, setDeciding] = useState(false)
  const [notice, setNotice] = useState<Notice | undefined>(undefined)
  // Another list: the rows and the open proposal of the one before go at once.
  const [listed, setListed] = useState(all)
  if (listed !== all) {
    setListed(all)
    setRows(undefined)
    setDetail(undefined)
  }
  const closeNotice = useCallback(() => { setNotice(undefined) }, [])
  const round = useRef(0)
  const detailHeading = useRef<HTMLHeadingElement>(null)

  const current = space?.id
  // One Space, or every one with the Space in view first: only so many are read.
  const shown = all || (space === undefined && spacesState === "none") ? spaces?.toSorted((a, b) => Number(b.id === current) - Number(a.id === current)) : space === undefined ? undefined : [space]
  const spaceIds = shown?.map((item) => item.id).join(",")
  const latestSpaces = useRef(shown)
  latestSpaces.current = shown
  const load = useCallback(async () => {
    const listed = latestSpaces.current
    if (listed === undefined) return
    const mine = round.current + 1
    round.current = mine
    const access = createAccessApi(api)
    try {
      const pages = await Promise.all(listed.slice(0, REVIEW_SPACES).map(async (space) => ({ space, page: await access.proposals(space.id, status) })))
      if (round.current !== mine) return
      const lists = pages.map(({ space, page }) => page.items.map((proposal) => ({ proposal, space })))
      setTruncated(pages.some(({ page }) => page.truncated))
      const found = sortProposals(lists.flat(), status)
      setFailure(undefined)
      setRows(found)
      // The sidebar counts the Space in view, whatever is listed here.
      if (status === "open") setOpenReviews(found.filter((row) => row.space.id === current).length)
    } catch (caught) {
      if (round.current !== mine) return
      setFailure({ keyOnly: keyOnly(caught), error: caught })
      if (status === "open") setOpenReviews(undefined)
    }
    // `spaceIds` stands for the list of Spaces: the array is a new object on every read.
  }, [api, status, spaceIds, current])
  useEffect(() => { void load() }, [load])

  // Who wrote and who decided, by name: the principals and their keys (`principal-name.ts`). A key that may not list
  // principals reads "Unknown author" instead of an id.
  useEffect(() => {
    const access = createAccessApi(api)
    Promise.all([access.principals(), access.keys()])
      .then(([principals, keys]) => { setPeople({ principals: principals.items, keys: keys.items }) }, () => { setPeople({ principals: [], keys: [] }) })
  }, [api])
  const personName = (principalId: string | undefined): string => {
    if (principalId === undefined) return t("reviews.unknownAuthor")
    if (principalId === session.principal_id) return t("reviews.you")
    const principal = people?.principals.find((item) => item.id === principalId)
    const named = principalName(principalId, people?.keys ?? [], principal?.display_name)
    if (named !== undefined) return named
    if (principal === undefined) return t("reviews.unknownAuthor")
    return t(principal.kind === "agent" ? "members.unnamed.agent" : "members.unnamed.human")
  }

  // The opened proposal takes the focus (and so the view): a click on a row far down does not look like nothing.
  const openedId = detail?.proposal.id
  useEffect(() => {
    if (openedId === undefined) return
    detailHeading.current?.focus({ preventScroll: true })
    detailHeading.current?.scrollIntoView?.({ block: "nearest" })
  }, [openedId])

  const view = async (row: Row) => {
    const access = createAccessApi(api)
    setOpening(row.proposal.id)
    setDecisionError("")
    // Open at once, with what the list knows: the page moves on the click, not when the diff arrives.
    setDetail({ row, proposal: row.proposal, diff: undefined, diffError: "" })
    try {
      const proposal = await access.proposal(row.proposal.id)
      let diff: ProposalDiff | undefined
      let diffError = ""
      try {
        diff = await access.proposalDiff(row.proposal.id)
      } catch (caught) {
        diffError = errorText(caught)
      }
      // Closed in the meantime: it stays closed.
      setDetail((now) => (now?.row === row ? { row, proposal, diff, diffError } : now))
    } catch (caught) {
      setDetail((now) => (now?.row === row ? undefined : now))
      setFailure({ keyOnly: keyOnly(caught), error: caught })
    } finally {
      setOpening("")
    }
  }

  const decide = async (decision: ReviewDecision) => {
    if (detail === undefined || deciding) return
    const path = detail.proposal.path ?? t("reviews.noPath")
    setDeciding(true)
    setDecisionError("")
    try {
      await createAccessApi(api).decide(detail.proposal.id, decision)
      setDetail(undefined)
      setNotice({ text: t(decision === "approve" ? "reviews.approved" : "reviews.rejected", { path }) })
    } catch (caught) {
      // Already decided, or the file moved on (409): the list is read again below.
      setDecisionError(caught instanceof ApiError && caught.status === 409 ? t("reviews.conflict") : errorText(caught))
    } finally {
      setDeciding(false)
    }
    await load()
  }

  const header = <PageHeader route="/reviews" />
  if (failure?.keyOnly === true) {
    return <>{header}<StateBlock tone="limited" title={t("reviews.keyRequired.title")} /></>
  }
  // Proposals of other Spaces are one step away, whether there are any or not.
  const more = !all && (spaces?.length ?? 0) > 1
  const mayDecide = capabilities === undefined || capabilities.includes("knowledge:write")
  const pathOf = (proposal: Proposal) => proposal.path ?? t("reviews.noPath")
  // The heading is in capitals; the path in it keeps its own case.
  const [beforePath = "", afterPath = ""] = t("reviews.detailTitle", { path: "\n" }).split("\n")
  const decided = status !== "open"
  // The Space list itself could not be read: without it there are no proposals to ask for.
  const spacesFailed = spaces === undefined && spacesError !== undefined
  const reading = detail !== undefined && opening === detail.proposal.id
  const own = detail !== undefined && detail.proposal.author_principal_id === session.principal_id
  const choose = (next: ProposalStatus) => {
    if (next === status) return
    setRows(undefined)
    setDetail(undefined)
    setStatus(next)
  }
  return (
    <>
      {header}
      {space !== undefined && (all || (spaces?.length ?? 0) > 1) && <div><ScopeSwitch name={space.name} all={all} /></div>}
      <div className="segments" role="radiogroup" aria-label={t("reviews.status")}>
        {PROPOSAL_STATUSES.map((item) => (
          <button key={item} type="button" role="radio" aria-checked={status === item} onClick={() => { choose(item) }}>{t(`reviews.status.${item}`)}</button>
        ))}
      </div>
      {spacesFailed && <ErrorState error={spacesError} onRetry={() => { void loadSpaces(api, { force: true }).catch(() => undefined) }} />}
      {failure !== undefined && <ErrorState error={failure.error} onRetry={() => { void load() }} />}
      {!mayDecide && <p className="note" role="status">{t("reviews.needWrite", { capability: lookup(language, "cap.knowledge:write", t("common.unknown")) })}</p>}
      {detail !== undefined && (
        <section className="panel stack" data-proposal={detail.proposal.id} aria-labelledby="review-detail">
          <h2 id="review-detail" ref={detailHeading} tabIndex={-1}>{beforePath}<span className="as-typed">{pathOf(detail.proposal)}</span>{afterPath}</h2>
          <p className="muted">
            {detail.row.space.name}<Also>{t(`reviews.status.${detail.proposal.status}`)}</Also><Also>{personName(detail.proposal.author_principal_id)}</Also><Also><Time value={detail.proposal.created_at} /></Also>
            {detail.proposal.size_bytes !== undefined && <Also>{formatBytes(detail.proposal.size_bytes, language)}</Also>}
          </p>
          <ErrorNote>{detail.diffError}</ErrorNote>
          {reading && <Skeleton height={DIFF_WAIT} />}
          {detail.diff !== undefined && (
            <UnifiedDiff
              diff={detail.diff}
              messages={{ identical: t("reviews.diff.identical"), omitted: (reason) => lookup(language, `reviews.diff.${reason}`, t("reviews.diff.unavailable")), label: t("reviews.diff.label") }}
            />
          )}
          <ErrorNote>{decisionError}</ErrorNote>
          {detail.proposal.status === "open" && mayDecide && own && <p className="muted small">{t("reviews.ownProposal")}</p>}
          <div className="row">
            {detail.proposal.status === "open" && mayDecide && !own && (
              <>
                <button type="button" className="button button-primary" disabled={deciding || reading} aria-busy={deciding || undefined} onClick={() => { void decide("approve") }}>{t("reviews.approve")}</button>
                <button type="button" className="button button-danger-quiet" disabled={deciding || reading} onClick={() => { void decide("reject") }}>{t("reviews.reject")}</button>
              </>
            )}
            <button type="button" className="button button-quiet" disabled={deciding} onClick={() => { setDetail(undefined); setDecisionError("") }}>{t("common.close")}</button>
          </div>
        </section>
      )}
      {rows === undefined && failure === undefined && !spacesFailed && <PagePending />}
      {rows !== undefined && rows.length === 0 && failure === undefined && (
        status === "open"
          ? <StateBlock title={t("reviews.emptyOpen")} action={more ? <SeeAll /> : <NextLink href="/spaces">{t("reviews.openSpaces")}</NextLink>} />
          : <StateBlock title={t("reviews.empty")} {...(more ? { action: <SeeAll /> } : {})} />
      )}
      {rows !== undefined && rows.length > 0 && (
        <div className="table-wrap table-cards reviews-table">
          <table>
            <thead>
              <tr>
                <th>{t("reviews.col.file")}</th>
                {all && <th>{t("reviews.col.space")}</th>}
                <th>{t("reviews.col.author")}</th>
                <th>{t("reviews.col.proposed")}</th>
                {decided && <th>{t("reviews.col.decidedBy")}</th>}
                {decided && <th>{t("reviews.col.decided")}</th>}
                <ActionsHeader />
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.proposal.id} data-proposal-row={row.proposal.id} className={row.proposal.id === openedId ? "is-selected" : undefined} aria-current={row.proposal.id === openedId ? "true" : undefined}>
                  <td className="cell-title"><code>{pathOf(row.proposal)}</code></td>
                  {all && <td data-label={t("reviews.col.space")}>{row.space.name}</td>}
                  <td data-label={t("reviews.col.author")}>{personName(row.proposal.author_principal_id)}</td>
                  <td className="nowrap" data-label={t("reviews.col.proposed")}><Time value={row.proposal.created_at} /></td>
                  {decided && <td data-label={t("reviews.col.decidedBy")}>{row.proposal.reviewed_by_principal_id === undefined ? "" : personName(row.proposal.reviewed_by_principal_id)}</td>}
                  {decided && <td className="nowrap" data-label={t("reviews.col.decided")}>{row.proposal.reviewed_at === undefined ? "" : <Time value={row.proposal.reviewed_at} />}</td>}
                  <td className="actions">
                    <button
                      type="button" className="button button-small button-quiet" disabled={opening !== ""}
                      aria-label={t("reviews.viewOf", { path: pathOf(row.proposal) })} onClick={() => { void view(row) }}
                    >
                      {t("reviews.view")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {all && spaces !== undefined && spaces.length > REVIEW_SPACES && <p className="muted small">{t("reviews.spacesCut", { n: REVIEW_SPACES })}</p>}
      {truncated && <p className="muted small">{t("reviews.perSpaceCut", { n: PROPOSALS_PER_SPACE })}</p>}
      <NoticeBar notice={notice} onClose={closeNotice} />
    </>
  )
}
