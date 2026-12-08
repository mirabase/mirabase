/**
 * Pure rules for the Knowledge page: counting honestly, keeping a fact's dates apart, grouping an Inspect result,
 * summarising the Space's processing, and reading a dossier. No requests, no React.
 */
import {
  COUNT_CAP,
  type AggregateRequest, type AttentionKind, type ColumnType, type ContextItem, type ContextPack, type Coverage, type DossierJob,
  type DossierRelation, type FactDates, type KnowledgeMap, type KnowledgeTopic, type SpaceProcessing, type TableItem,
} from "./knowledge-api.ts"

// ---- counts ----

/**
 * A count from the server. When it reached the cap (`capped`, or above it) it is a lower bound ("10,000+"), never a
 * total.
 */
export function countText(n: number, capped = false): string {
  const atCap = capped || n > COUNT_CAP
  return `${Math.min(n, COUNT_CAP).toLocaleString("en-US")}${atCap ? "+" : ""}`
}

/** A count the server does not cap (the processing summary): the number as it is. */
export function exactText(n: number): string {
  return n.toLocaleString("en-US")
}

/**
 * What the topic map draws for a topic. A topic of facts (`facts` present) is sized by its facts and ringed by its
 * source files; a topic from an engine that grouped files is sized by its files and ringed by its independent sources.
 */
export function topicMeasure(topic: Pick<KnowledgeTopic, "facts" | "files" | "sources">): { readonly basis: "facts" | "files"; readonly size: number; readonly depth: number } {
  return topic.facts === undefined
    ? { basis: "files", size: topic.files, depth: topic.sources }
    : { basis: "facts", size: topic.facts, depth: topic.files }
}

/**
 * The legend of the topic map: what area and rings stand for. Fact topics only when every topic has a fact count; a map
 * that mixes in topics from an engine that grouped files says what those are drawn by.
 */
export function topicLegendKey(topics: readonly Pick<KnowledgeTopic, "facts">[]): "kn.topics.legendFacts" | "kn.topics.legend" {
  return topics.every((topic) => topic.facts !== undefined) ? "kn.topics.legendFacts" : "kn.topics.legend"
}

/** A map count by its field name (`facts.count`): "10,000+" when the server listed it in `capped`. */
export function mapCount(map: Pick<KnowledgeMap, "capped">, field: string, n: number): string {
  return countText(n, map.capped?.includes(field) === true)
}

/**
 * The line under a paged list. `total` is a server count (the map's, or the processing summary's), never what is
 * loaded: 50 loaded of 312 says so; with no total and more pages it is "50+".
 */
export function loadedLine(loaded: number, total: number | undefined, more: boolean): { readonly key: "kn.list.all" | "kn.list.some" | "kn.list.atLeast"; readonly values: Readonly<Record<string, string>> } {
  const shown = loaded.toLocaleString("en-US")
  if (total === undefined) return more ? { key: "kn.list.atLeast", values: { n: `${shown}+` } } : { key: "kn.list.all", values: { n: shown } }
  if (!more && loaded >= Math.min(total, COUNT_CAP)) return { key: "kn.list.all", values: { n: shown } }
  return { key: "kn.list.some", values: { n: shown, total: countText(total) } }
}

// ---- text ----

/** At most `max` code points; the cut is marked with an ellipsis and never splits a surrogate pair. */
export function truncateQuote(text: string, max = 120): string {
  const points = [...text.trim()]
  return points.length <= max ? points.join("") : `${points.slice(0, max).join("").trimEnd()}…`
}

// ---- dates (§7.2) ----

export type DateLine = { readonly key: "stated" | "occurred" | "written"; readonly value: string }

/**
 * The date lines of a fact, in order. The stated date only when the quote itself states it; the write time is only
 * ever labelled as when it was written, never as a date the fact holds from.
 */
export function factDateLines(dates: FactDates): readonly DateLine[] {
  return [
    ...(dates.stated_date === undefined ? [] : [{ key: "stated" as const, value: dates.stated_date }]),
    ...(dates.occurred_at === undefined ? [] : [{ key: "occurred" as const, value: dates.occurred_at }]),
    ...(dates.written_at === undefined ? [] : [{ key: "written" as const, value: dates.written_at }]),
  ]
}

// ---- Inspect ----

/** The first words of the server's computed-table item (`COMPUTED_TABLE_MARKER` in the engine). */
export const COMPUTED_TABLE_PREFIX = "Computed by the server from the complete table"

export type InspectGroups = {
  readonly facts: readonly ContextItem[]
  readonly tables: readonly ContextItem[]
  readonly passages: readonly ContextItem[]
}

/** Facts (memory items, passages carrying a distilled statement), tables (computed or whole tables), passages. */
export function groupInspect(pack: Pick<ContextPack, "items">): InspectGroups {
  const facts: ContextItem[] = []
  const tables: ContextItem[] = []
  const passages: ContextItem[] = []
  for (const item of pack.items) {
    if (item.selected_by === "computed_table" || item.selected_by === "whole_table" || item.text.startsWith(COMPUTED_TABLE_PREFIX)) tables.push(item)
    else if (item.source === "memory" || item.memory !== undefined) facts.push(item)
    else passages.push(item)
  }
  return { facts, tables, passages }
}

/** `selected_by` is a fixed word, sometimes with a number (`clause:2`, `need:1`, `coverage:3`). */
export function selectionOf(selectedBy: string): { readonly reason: string; readonly n?: number } {
  const match = /^(clause|need|coverage):(\d+)$/u.exec(selectedBy)
  return match === null ? { reason: selectedBy } : { reason: match[1] ?? selectedBy, n: Number(match[2]) }
}

/** Where an Inspect item came from: its path, its web address, or its title. */
export function originOf(item: Pick<ContextItem, "path" | "url" | "title">): string {
  return item.path ?? item.url ?? item.title
}

// ---- the map ----

export type SpaceState = "empty" | "off" | "quota" | "extracting" | "ready"

/** Which empty state, if any, the facts section shows (§3.3). */
export function spaceState(map: Pick<KnowledgeMap, "sources" | "coverage" | "facts">): SpaceState {
  if (map.sources.files === 0) return "empty"
  if (map.coverage.extraction !== "on") return "off"
  if (map.coverage.paused_until !== undefined) return "quota"
  if (map.facts.count === 0 && map.coverage.pending > 0) return "extracting"
  return "ready"
}

/** A tab's count on the map. `duplicate` counts groups of identical documents, not documents. */
export function attentionCount(map: Pick<KnowledgeMap, "attention">, kind: AttentionKind): number {
  return kind === "duplicate" ? map.attention.duplicate_groups : map.attention[kind]
}

export function attentionTotal(map: Pick<KnowledgeMap, "attention">): number {
  const { failed, duplicate_groups: duplicate, superseded, not_extracted: notExtracted } = map.attention
  return failed + duplicate + superseded + notExtracted
}

/** Source kinds with at least one source, most first. */
export function kindRows(map: Pick<KnowledgeMap, "sources">): readonly { readonly kind: string; readonly count: number }[] {
  return Object.entries(map.sources.kinds).filter(([, count]) => count > 0)
    .map(([kind, count]) => ({ kind, count })).sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind))
}

/** Extracted of expected, as the overview writes it, or `undefined` when nothing is to be extracted. */
export function extractedShare(coverage: Coverage): { readonly extracted: number; readonly of: number } | undefined {
  return coverage.sources === 0 ? undefined : { extracted: coverage.extracted, of: coverage.sources }
}

// ---- processing (GET /v2/spaces/{id}/processing, session-readable) ----

/**
 * The thin strip: still processing (queued or started), failed, memory extraction pending. All server counts. A
 * source can be searchable and still wait for extraction, so the numbers are never added up. The page polls while
 * any of them is moving.
 */
export function stripCounts(processing: SpaceProcessing): { readonly processing: number; readonly failed: number; readonly extracting: number; readonly busy: boolean } {
  const busy = processing.counts.queued + processing.counts.processing
  return { processing: busy, failed: processing.counts.failed, extracting: processing.memory.pending, busy: busy > 0 || processing.counts.searchable > 0 || processing.memory.pending > 0 }
}

export const PIPELINE_ROWS = ["queued", "extracting", "indexing", "enriching", "ready", "failed"] as const
export type PipelineRow = (typeof PIPELINE_ROWS)[number]

/** Every source in exactly one row, in pipeline order. Rows add up to the Space's total. */
export function pipelineRows(processing: SpaceProcessing): readonly { readonly row: PipelineRow; readonly count: number }[] {
  const { stages, counts } = processing
  const value: Readonly<Record<PipelineRow, number>> = {
    queued: stages.queued, extracting: stages.extracting, indexing: stages.indexing, enriching: stages.enriching, ready: counts.ready, failed: counts.failed,
  }
  return PIPELINE_ROWS.map((row) => ({ row, count: value[row] }))
}

export function processingTotal(processing: SpaceProcessing): number {
  const { counts } = processing
  return counts.queued + counts.processing + counts.searchable + counts.ready + counts.failed
}

// ---- dossier ----

/** `340 ms`, `2.4 s`, `1 min 12 s`. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${String(Math.max(0, Math.round(ms)))} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`
  const seconds = Math.round(ms / 1000)
  return `${String(Math.floor(seconds / 60))} min ${String(seconds % 60)} s`
}

/** The order processing runs in. Stages the console does not know go last, in the order they came. */
const STAGE_ORDER = ["parse", "index", "publish", "projection", "relate", "classify", "summarize", "distill"] as const

export function orderedJobs(jobs: readonly DossierJob[]): readonly DossierJob[] {
  const order = (job: DossierJob) => {
    const at = (STAGE_ORDER as readonly string[]).indexOf(job.stage)
    return at < 0 ? STAGE_ORDER.length : at
  }
  return jobs.map((job, index) => ({ job, index })).sort((a, b) => order(a.job) - order(b.job) || a.index - b.index).map(({ job }) => job)
}

/**
 * A processor label as the server gives it (`embedding:1024`, `ocr`, `transcription`): the part before the colon
 * names what it does, the part after is a figure (dimensions). Never a vendor or model name.
 */
export function processorParts(label: string): { readonly name: string; readonly figure?: string } {
  const at = label.indexOf(":")
  return at < 0 ? { name: label } : { name: label.slice(0, at), figure: label.slice(at + 1) }
}

const RELATION_ORDER: readonly DossierRelation["rule"][] = [
  "superseded_by", "supersedes", "same_bytes", "copy_of", "copied_to", "derived_from", "attachment_of", "has_attachment", "shared_facts", "same_session",
]

/** Strongest ties first (what replaced it, exact copies), weakest last (same session). */
export function orderedRelations(relations: readonly DossierRelation[]): readonly DossierRelation[] {
  return [...relations].sort((a, b) => RELATION_ORDER.indexOf(a.rule) - RELATION_ORDER.indexOf(b.rule))
}

/** Labels in `key=value` form, sorted by key. Values that are lists are joined with commas. */
export function labelPairs(labels: Readonly<Record<string, unknown>>): readonly string[] {
  return Object.keys(labels).sort().map((key) => {
    const value = labels[key]
    return `${key}=${Array.isArray(value) ? value.map(String).join(",") : String(value ?? "")}`
  })
}

// ---- tables ----

/** A sensible first aggregate for a table: the sum of its first number column, or a row count. */
export function defaultAggregate(table: Pick<TableItem, "sheet">, types: readonly ColumnType[] | undefined, sheetIndex: number): AggregateRequest {
  const column = types?.find((type) => type.type === "number")?.name
  const sheet = table.sheet ?? sheetIndex
  return column === undefined ? { op: "count", sheet } : { op: "sum", column, sheet }
}

/** The sheet index in a table id (`table:<entry_id>:<index>`). */
export function sheetIndexOf(id: string): number {
  const index = Number(id.slice(id.lastIndexOf(":") + 1))
  return Number.isInteger(index) && index >= 0 ? index : 0
}

/** The first `max` column names, and how many more there are. */
export function columnsShown(names: readonly string[], max = 8): { readonly shown: readonly string[]; readonly more: number } {
  return { shown: names.slice(0, max), more: Math.max(0, names.length - max) }
}

/** A plain `YYYY-MM-DD` date in the interface language, read as a calendar day (no time zone shift). */
export function formatPlainDate(date: string, language: string): string {
  const parsed = /^\d{4}-\d{2}-\d{2}$/u.test(date) ? new Date(`${date}T00:00:00Z`) : new Date(date)
  if (Number.isNaN(parsed.getTime())) return date
  return parsed.toLocaleDateString(language === "zh" ? "zh-CN" : "en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" })
}
