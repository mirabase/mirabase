import { randomUUID } from "node:crypto"

import { runAcrossAllTenants, runInTenantScope } from "@mirabase/database"

import { isEventClassifierConfigured, isFactExtractorConfigured, isInsightProviderConfigured } from "../adapters/llm.js"
import type { Engine } from "../engine.js"
import { withEngineTenant } from "../engine.js"
import { sideStageSkipReason, type SideStage, type SideStageSkipReason } from "../ingest/side-stage-policy.js"
import { autoClassifyEnabled, scheduleEntryClassification } from "../ingest/stage-classify.js"
import { autoCuesEnabled, scheduleEntryCues, versionNeedsGeneratedCues } from "../ingest/stage-cue.js"
import { autoSummarizeEnabled, scheduleEntrySummarization } from "../ingest/stage-summarize.js"
import { memoryEntrySql } from "../memory/applicability-cue-embeddings.js"

/**
 * Backfill of summaries and classifications for content that is already published.
 *
 * The two side stages are queued only at the moment a version is published, so content published before a stage
 * existed, or while it could not run, never gets one; new content heals through retries, existing content only
 * through this backfill.
 *
 * **It only queues and calls no model in this process**: each published entry that lacks a summary or a
 * classification gets one side-stage job of the same shape as at publish time, with `run_after` spread by
 * `ratePerMinute`. The serving workers process them at their normal pace, so throttling, retries, rate-limit backoff
 * and tenant scope are the runtime's own.
 *
 * **Dry run by default**: it counts and writes nothing; `apply: true` queues. The skip rules are the runtime's
 * (`ingest/side-stage-policy.ts`), so the backfill never queues a summary job that is bound to be skipped (owner note
 * mirrors, bare links, short notes).
 */

/**
 * `cue` (`ingest/stage-cue.ts`) is backfilled only when asked for by name: memories published before the stage existed,
 * or while no model was configured, have no generated "applies when" cues. A memory for which the model returned no cue
 * has no rows either, so every run asks about it again.
 */
export type SideStageBackfillStage = SideStage | "cue"

export type SideStageBackfillOptions = {
  readonly stages: readonly SideStageBackfillStage[]
  /** 本次最多排多少条（每个阶段分别计数）。 */
  readonly limit: number
  /** 每分钟放出多少条任务；决定 `run_after` 的错开间隔。 */
  readonly ratePerMinute: number
  /** false（默认）= dry-run：只数不写。 */
  readonly apply: boolean
  /**
   * 只看这一个租户。
   * 缺省 = 全部租户。
   */
  readonly tenant?: string
}

export type SideStageBackfillStageReport = {
  readonly stage: SideStageBackfillStage
  /** 开关关着时整段不排（与发布时同一条规则）。 */
  readonly enabled: boolean
  /** 本进程的环境里有没有配模型。回填只排队，真正跑的是 worker 的环境。 */
  readonly providerConfiguredHere: boolean
  readonly candidates: number
  readonly scheduled: number
  readonly skipped: Readonly<Record<SideStageSkipReason, number>>
  readonly sampleEntryIds: readonly string[]
  /** 最后一条任务大约在多少秒之后才会被放出来。 */
  readonly spreadSeconds: number
}

export type SideStageBackfillReport = {
  readonly dryRun: boolean
  readonly runId: string
  readonly stages: readonly SideStageBackfillStageReport[]
}

type CandidateRow = {
  /** 游标用文本：timestamptz 过一遍 JS Date 会丢掉微秒，keyset 翻页就排不掉最后一行。 */
  readonly created_at: string
  readonly tenant: string
  readonly entry_id: string
  readonly version_id: string
  readonly source_type: string
  readonly content: string | null
}

const PAGE_SIZE = 200

/**
 * 每条候选只取正文的前这么多字。跳过判据只看类型、是不是整段一个链接、
 * 够不够 300 / 8 字，一个前缀足够判；原来每页取 200 篇**全文**，长文库上 `--limit 1` 的 dry-run
 * 也要同时攥着几百 MB 正文。前缀只在"开头 4096 字都是同一个不带空白的 URL"时可能误判成裸链接。
 */
export const CANDIDATE_CONTENT_HEAD_CHARS = 4_096

/**
 * 缺概要 = `entries.summary IS NULL`；缺分类 = 这条条目一行分类结论都没有
 * （`event_tags`，也就是 `GET /entries/{id}/classification` 会 404 的那些）。
 * 只看"当前版本已发布、没删、没被取代"的条目：其余的概要与分类没有读者。
 */
function candidateSql(stage: SideStageBackfillStage, withTenant: boolean): string {
  const missing = stage === "summarize"
    ? "e.summary IS NULL"
    : stage === "classify"
      ? "NOT EXISTS (SELECT 1 FROM event_tags tag WHERE tag.tenant = e.tenant AND tag.entry_id = e.id)"
      // Missing cues: a memory whose current version has no cue rows, the writer's or generated ones.
      : `${memoryEntrySql("e")} AND NOT EXISTS (SELECT 1 FROM memory_cue_embeddings cue WHERE cue.version_id = e.current_version_id)`
  return `SELECT e.created_at::text AS created_at, e.tenant, e.id AS entry_id,
                 e.current_version_id AS version_id, e.source_type, d.content
            FROM entries e
            JOIN versions v ON v.id = e.current_version_id AND v.status = 'published'
            LEFT JOIN LATERAL (
              SELECT left(content, ${CANDIDATE_CONTENT_HEAD_CHARS}) AS content
                FROM documents WHERE version_id = v.id ORDER BY created_at DESC LIMIT 1
            ) AS d ON TRUE
           WHERE e.deleted = FALSE AND e.superseded_by IS NULL AND ${missing}
             ${withTenant ? "AND e.tenant = $4" : ""}
             AND (e.created_at, e.id) > ($1::timestamptz, $2::text)
           ORDER BY e.created_at, e.id
           LIMIT $3`
}

async function backfillStage(
  engine: Engine,
  stage: SideStageBackfillStage,
  options: SideStageBackfillOptions,
  runId: string,
): Promise<SideStageBackfillStageReport> {
  const enabled = stage === "summarize" ? autoSummarizeEnabled(engine.env)
    : stage === "classify" ? autoClassifyEnabled(engine.env) : autoCuesEnabled(engine.env)
  const providerConfiguredHere = stage === "summarize" ? isInsightProviderConfigured(engine.summarizer)
    : stage === "classify" ? isEventClassifierConfigured(engine.classifier) : isFactExtractorConfigured(engine.distiller)
  const skipped: Record<SideStageSkipReason, number> = { owner_note_mirror: 0, document_attachment: 0, account_memory: 0, bare_url: 0, too_short: 0 }
  const sampleEntryIds: string[] = []
  const intervalSeconds = 60 / options.ratePerMinute
  let candidates = 0
  let scheduled = 0
  let cursor: { readonly createdAt: string; readonly id: string } = { createdAt: "-infinity", id: "" }

  while (enabled && candidates < options.limit) {
    // 扫描天然跨租户（与其余后台全表扫描同一个口子）；写入各自收窄回条目的租户。
    const page = await runAcrossAllTenants("side-stage-backfill", () =>
      engine.db.query<CandidateRow>(
        candidateSql(stage, options.tenant !== undefined),
        [cursor.createdAt, cursor.id, PAGE_SIZE, ...(options.tenant === undefined ? [] : [options.tenant])],
      ),
    )
    if (page.rows.length === 0) break
    for (const row of page.rows) {
      cursor = { createdAt: row.created_at, id: row.entry_id }
      // The skip rules are those of summaries and classifications (account memories among them); the cue stage runs
      // for every memory, and only for those whose writer gave no cues.
      const reason = stage === "cue" ? undefined : sideStageSkipReason(stage, { sourceType: row.source_type, content: row.content ?? "" })
      if (reason !== undefined) {
        skipped[reason] += 1
        continue
      }
      if (candidates >= options.limit) break
      const scoped = withEngineTenant(engine, row.tenant)
      // Writer cues without rows: a version indexed before the cue table existed. The stage would do nothing for it.
      if (stage === "cue" && !(await runInTenantScope(row.tenant, () =>
        versionNeedsGeneratedCues(scoped.db, { tenant: row.tenant, entryId: row.entry_id, versionId: row.version_id })))) continue
      const delaySeconds = Math.floor(candidates * intervalSeconds)
      candidates += 1
      if (sampleEntryIds.length < 10) sampleEntryIds.push(row.entry_id)
      if (!options.apply) continue
      const job = {
        tenant: row.tenant,
        entryId: row.entry_id,
        versionId: row.version_id,
        delaySeconds,
        rescheduleKey: `backfill:${runId}`,
      }
      await runInTenantScope(row.tenant, () =>
        scoped.db.transaction((tx) =>
          stage === "summarize" ? scheduleEntrySummarization(tx, job)
            : stage === "classify" ? scheduleEntryClassification(tx, job) : scheduleEntryCues(tx, job),
        ),
      )
      scheduled += 1
    }
    if (page.rows.length < PAGE_SIZE) break
  }

  return {
    stage,
    enabled,
    providerConfiguredHere,
    candidates,
    scheduled,
    skipped,
    sampleEntryIds,
    spreadSeconds: Math.max(0, Math.floor((candidates - 1) * intervalSeconds)),
  }
}

export async function runSideStageBackfill(
  engine: Engine,
  options: SideStageBackfillOptions,
): Promise<SideStageBackfillReport> {
  if (!Number.isInteger(options.limit) || options.limit <= 0) throw new RangeError("limit must be a positive integer")
  if (!Number.isFinite(options.ratePerMinute) || options.ratePerMinute <= 0) {
    throw new RangeError("ratePerMinute must be a positive number")
  }
  const runId = randomUUID()
  const stages: SideStageBackfillStageReport[] = []
  for (const stage of options.stages) stages.push(await backfillStage(engine, stage, options, runId))
  return { dryRun: !options.apply, runId, stages }
}
