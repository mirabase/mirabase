/**
 * The parts of a source's dossier, read from `GET /v2/entries/{id}/dossier`: who stored
 * each version, its metadata, how it was processed and what came out, its dates, the sources related to it and why,
 * and who used it. Processors are named by what they do (`ocr`, `embedding:1024`), never by vendor or model.
 *
 * The parts are laid out by the Source chain drawer (`SourceChain.tsx`), in chain order; `DossierView` is all of them
 * in the dossier's own order.
 */
import { lookup, useI18n } from "../i18n.ts"
import type { Dossier as DossierData, DossierJob, DossierUsageGroup, DossierVersion } from "../knowledge-api.ts"
import { formatDuration, formatPlainDate, labelPairs, orderedJobs, orderedRelations, processorParts } from "../knowledge-model.ts"
import { formatBytes } from "../snippets.ts"
import { formatDateTime } from "../ui.tsx"

/** A client as the dossier writes it: `claude-code 2.3.1`, `Console`. */
function clientText(group: Pick<DossierVersion, "client" | "client_name" | "client_version">, language: "zh" | "en"): string | undefined {
  const name = group.client_name ?? (group.client === undefined ? undefined : lookup(language, `kn.client.${group.client}`, group.client))
  if (name === undefined) return undefined
  return group.client_version === undefined ? name : `${name} ${group.client_version}`
}

/** A processor by what it does; embedding names its dimensions. */
export function processorLabel(label: string, language: "zh" | "en"): string {
  const { name, figure } = processorParts(label)
  const text = lookup(language, `kn.proc.${name}`, name)
  return figure === undefined ? text : `${text} (${figure})`
}

export function Versions({ storedBy }: { readonly storedBy: DossierData["stored_by"] }) {
  const { t, language } = useI18n()
  return (
    <section className="kn-d-section" aria-labelledby="kn-d-who">
      <h4 id="kn-d-who">{t("kn.d.who")}<span className="kn-count">{storedBy.versions.toLocaleString("en-US")}</span></h4>
      <ol className="kn-d-list">
        {storedBy.data.map((version, index) => {
          const client = clientText(version, language)
          return (
            <li key={version.version_id}>
              <p className="kn-d-line">
                <strong>{version.key_name ?? client ?? t("kn.d.unattributed")}</strong>
                {index === 0 && <span className="kn-tag">{t("kn.d.currentVersion")}</span>}
                <span className="kn-tag kn-tag-quiet">{lookup(language, `kn.op.${version.operation}`, version.operation)}</span>
              </p>
              <p className="small muted kn-d-meta">
                <time dateTime={version.written_at}>{formatDateTime(version.written_at, language)}</time>
                {version.key_name !== undefined && client !== undefined && <span>{client}</span>}
                {version.session_id !== undefined && <span>{t("kn.d.session")} <code>{version.session_id}</code></span>}
              </p>
            </li>
          )
        })}
      </ol>
      {storedBy.truncated === true && <p className="small muted">{t("kn.d.moreVersions")}</p>}
    </section>
  )
}

export function Meta({ meta }: { readonly meta: DossierData["metadata"] }) {
  const { t, language } = useI18n()
  const labels = labelPairs(meta.labels)
  return (
    <section className="kn-d-section" aria-labelledby="kn-d-meta">
      <h4 id="kn-d-meta">{t("kn.d.meta")}</h4>
      <dl className="kn-d-dl">
        <dt>{t("kn.d.type")}</dt><dd>{meta.media_type}</dd>
        {meta.size_bytes !== undefined && <><dt>{t("kn.d.size")}</dt><dd>{formatBytes(meta.size_bytes)}</dd></>}
        {meta.url !== undefined && <><dt>URL</dt><dd><code className="kn-break">{meta.url}</code></dd></>}
        {meta.occurred_at !== undefined && <><dt>{t("kn.d.occurred")}</dt><dd>{formatPlainDate(meta.occurred_at.slice(0, 10), language)}</dd></>}
        <dt>{t("kn.d.labels")}</dt>
        <dd>{labels.length === 0 ? <span className="muted">{t("kn.d.none")}</span> : <span className="kn-d-labels">{labels.map((pair) => <code key={pair} className="kn-break">{pair}</code>)}</span>}</dd>
        {meta.memory_exclude && <><dt>{t("kn.d.memory")}</dt><dd>{t("kn.d.excluded")}</dd></>}
      </dl>
    </section>
  )
}

/** The step marks of the dossier (`styles.css`) by job status. */
const STEP_MARK: Readonly<Record<DossierJob["status"], string>> = { queued: "pending", running: "running", succeeded: "done", failed: "failed", cancelled: "skipped" }

function Job({ job }: { readonly job: DossierJob }) {
  const { t, language } = useI18n()
  return (
    <li className={`kn-d-step is-${STEP_MARK[job.status]}`}>
      <span className="kn-d-step-mark" aria-hidden="true" />
      <div className="kn-d-step-body">
        <p className="kn-d-line">
          <span>{lookup(language, `kn.stage.${job.stage}`, job.stage)}</span>
          <span className="kn-d-status">{t(`kn.job.${job.status}`)}</span>
          {job.elapsed_ms !== undefined && <span className="small muted">{formatDuration(job.elapsed_ms)}</span>}
          {job.attempts > 1 && <span className="small muted">{t("kn.d.attempts", { n: job.attempts })}</span>}
        </p>
        {job.processors.length > 0 && (
          <p className="small muted">{job.processors.map((processor) => (
            processor.errors > 0 ? `${processorLabel(processor.processor, language)} · ${t("kn.d.errors", { n: processor.errors })}` : processorLabel(processor.processor, language)
          )).join(" · ")}</p>
        )}
        {job.error !== undefined && <p className="small kn-alert">{lookup(language, `failure.${job.error.code}`, job.error.message)} ({job.error.code})</p>}
      </div>
    </li>
  )
}

export function Processing({ processing }: { readonly processing: DossierData["processing"] }) {
  const { t, language } = useI18n()
  const { outputs } = processing
  const n = (value: number) => value.toLocaleString("en-US")
  const produced = [
    t("kn.d.chunks", { n: n(outputs.chunks) }),
    ...(outputs.pages === undefined ? [] : [t("kn.d.pages", { n: n(outputs.pages) })]),
    ...(outputs.ocr === true ? [t("kn.d.ocr")] : []),
    ...(outputs.audio_seconds === undefined ? [] : [t("kn.d.minutes", { n: n(Math.round(outputs.audio_seconds / 60)) })]),
    ...(outputs.embedding_dimensions === undefined ? [] : [t("kn.d.dimensions", { n: n(outputs.embedding_dimensions) })]),
    ...(typeof outputs.outline === "number" ? [t("kn.d.outline", { n: n(outputs.outline) })] : []),
    ...(outputs.language === undefined ? [] : [outputs.language]),
  ]
  return (
    <section className="kn-d-section" aria-labelledby="kn-d-proc">
      <h4 id="kn-d-proc">{t("kn.d.processing")}</h4>
      <dl className="kn-d-dl">
        <dt>{t("kn.d.state")}</dt><dd>{t(`kn.state.${processing.knowledge_state}`)}</dd>
        <dt>{t("kn.d.produced")}</dt><dd>{produced.join(" · ")}</dd>
        <dt>{t("kn.d.summary")}</dt><dd>{t(`kn.summary.${outputs.summary}`)}</dd>
        <dt>{t("kn.d.facts")}</dt>
        <dd>{t("kn.d.factCounts", { n: n(outputs.facts.count), confirmed: n(outputs.facts.confirmed), candidate: n(outputs.facts.candidate), superseded: n(outputs.facts.superseded) })}</dd>
        {processing.distill_coverage !== undefined && (
          <><dt>{t("kn.d.coverage")}</dt><dd>{t("kn.d.windows", { done: n(processing.distill_coverage.windows_distilled), total: n(processing.distill_coverage.windows_total) })}</dd></>
        )}
        {outputs.tables !== undefined && outputs.tables.length > 0 && (
          <><dt>{t("kn.d.tables")}</dt><dd>{outputs.tables.map((table, index) => (
            <span key={`${table.sheet ?? ""}-${String(index)}`} className="kn-d-chip">
              {table.sheet === undefined ? "" : `${table.sheet} · `}{t("kn.tables.size", { rows: n(table.rows), columns: n(table.columns) })}
              {!table.header_detected && <span className="muted"> · {t("kn.tables.noHeader")}</span>}
            </span>
          ))}</dd></>
        )}
      </dl>
      {processing.jobs.length > 0 && <ol className="kn-d-steps">{orderedJobs(processing.jobs).map((job) => <Job key={job.job_id} job={job} />)}</ol>}
      {processing.jobs_truncated === true && <p className="small muted">{t("kn.d.moreJobs")}</p>}
      {processing.memory?.state === "skipped" && processing.memory.reason !== undefined && (
        <p className="small muted">{t("kn.d.memorySkipped", { reason: lookup(language, `kn.skip.${processing.memory.reason}`, processing.memory.reason) })}</p>
      )}
    </section>
  )
}

export function Time({ time }: { readonly time: DossierData["time"] }) {
  const { t, language } = useI18n()
  const stated = "withheld" in time.stated ? undefined : time.stated
  const dates = stated === undefined ? [] : [...new Set([...(stated.document_date === undefined ? [] : [stated.document_date]), ...stated.in_text])]
  return (
    <section className="kn-d-section" aria-labelledby="kn-d-time">
      <h4 id="kn-d-time">{t("kn.d.time")}</h4>
      <dl className="kn-d-dl">
        {time.written_at !== undefined && <><dt>{t("kn.d.firstWritten")}</dt><dd>{formatDateTime(time.written_at, language)}</dd></>}
        {time.modified_at !== undefined && <><dt>{t("kn.d.modified")}</dt><dd>{formatDateTime(time.modified_at, language)}</dd></>}
        {time.occurred_at !== undefined && <><dt>{t("kn.d.occurred")}</dt><dd>{formatPlainDate(time.occurred_at.slice(0, 10), language)}</dd></>}
        <dt>{t("kn.d.stated")}</dt>
        <dd>{stated === undefined
          ? <span className="muted">{t("kn.d.withheld")}</span>
          : dates.length === 0
            ? <span className="muted">{t("kn.d.noStated")}</span>
            : dates.map((date) => <span key={date} className="kn-d-chip">{formatPlainDate(date, language)}{date === stated.document_date && <span className="muted"> ({t("kn.d.documentDate")})</span>}</span>)}
        </dd>
        {time.facts.superseded > 0 && <><dt>{t("kn.d.replacedFacts")}</dt><dd>{time.facts.superseded.toLocaleString("en-US")}</dd></>}
      </dl>
    </section>
  )
}

export function Related({ relations, truncated, onOpen }: { readonly relations: DossierData["relations"]; readonly truncated: boolean; readonly onOpen: (entryId: string, label: string) => void }) {
  const { t, language } = useI18n()
  return (
    <section className="kn-d-section" aria-labelledby="kn-d-rel">
      <h4 id="kn-d-rel">{t("kn.d.related")}</h4>
      {relations.length === 0
        ? <p className="small muted">{t("kn.d.noRelated")}</p>
        : (
          <ul className="kn-d-list">
            {orderedRelations(relations).map((relation) => {
              const label = relation.path ?? relation.url ?? relation.title
              return (
                <li key={`${relation.rule}-${relation.entry_id}`} className="kn-d-rel">
                  <span className="kn-tag">{lookup(language, `kn.why.${relation.rule}`, relation.rule)}</span>
                  <button type="button" className="kn-source" title={label} onClick={() => { onOpen(relation.entry_id, label) }}>{label}</button>
                  {relation.shared_statements !== undefined && <span className="small muted">{t("kn.d.factsN", { n: relation.shared_statements })}</span>}
                </li>
              )
            })}
          </ul>
        )}
      {truncated && <p className="small muted">{t("kn.d.moreRelated")}</p>}
    </section>
  )
}

function UsageGroups({ groups }: { readonly groups: readonly DossierUsageGroup[] }) {
  const { t, language } = useI18n()
  if (groups.length === 0) return null
  return (
    <ol className="kn-d-list">
      {groups.map((group, index) => {
        const client = clientText(group, language)
        return (
          <li key={`${group.key_name ?? ""}-${client ?? ""}-${String(index)}`}>
            <p className="kn-d-line"><strong>{group.key_name ?? client ?? t("kn.d.unattributed")}</strong><span className="small muted">{t("kn.d.uses", { n: group.count.toLocaleString("en-US") })}</span></p>
            <p className="small muted kn-d-meta">
              <time dateTime={group.last_at}>{t("kn.d.lastAt", { time: formatDateTime(group.last_at, language) })}</time>
              {group.key_name !== undefined && client !== undefined && <span>{client}</span>}
            </p>
          </li>
        )
      })}
    </ol>
  )
}

export function Usage({ usage }: { readonly usage: DossierData["usage"] }) {
  const { t, language } = useI18n()
  const n = (value: number) => value.toLocaleString("en-US")
  return (
    <section className="kn-d-section" aria-labelledby="kn-d-use">
      <h4 id="kn-d-use">{t("kn.d.usage")}</h4>
      <p className="small muted">{t(usage.scope === "all" ? "kn.d.usageAll" : "kn.d.usageOwn", { days: n(usage.window_days) })}</p>
      <dl className="kn-d-dl">
        <dt>{t("kn.d.reads")}</dt><dd>{n(usage.reads.total)}</dd>
        <dt>{t("kn.d.retrievals")}</dt><dd>{n(usage.retrievals.total)}{usage.retrievals.scan_capped === true && <span className="muted"> · {t("kn.d.scanned", { n: n(usage.retrievals.scanned) })}</span>}</dd>
        {usage.memory_served !== undefined && (
          <><dt>{t("kn.d.served")}</dt><dd>{n(usage.memory_served.count)}{usage.memory_served.last_served_at !== undefined && <span className="muted"> · {t("kn.d.lastAt", { time: formatDateTime(usage.memory_served.last_served_at, language) })}</span>}</dd></>
        )}
      </dl>
      <UsageGroups groups={[...usage.reads.by, ...usage.retrievals.by]} />
    </section>
  )
}

/** The dossier body, given the data: rendered on its own in the tests. */
export function DossierView({ dossier, onOpen }: { readonly dossier: DossierData; readonly onOpen: (entryId: string, label: string) => void }) {
  const { t } = useI18n()
  return (
    <>
      <p className="kn-drawer-kind">{t("kn.dossier.title")}</p>
      <h3 className="kn-drawer-title" tabIndex={-1}>{dossier.metadata.title}</h3>
      {dossier.metadata.path !== undefined && <p className="small muted kn-break"><code>{dossier.metadata.path}</code></p>}
      <Versions storedBy={dossier.stored_by} />
      <Meta meta={dossier.metadata} />
      <Processing processing={dossier.processing} />
      <Time time={dossier.time} />
      <Related relations={dossier.relations} truncated={dossier.relations_truncated === true} onOpen={onOpen} />
      <Usage usage={dossier.usage} />
    </>
  )
}
