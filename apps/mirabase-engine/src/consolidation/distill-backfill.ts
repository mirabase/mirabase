import { randomUUID } from "node:crypto"

import { runAcrossAllTenants, runInTenantScope } from "@mirabase/database"

import { FACT_EXTRACTION_SYSTEM_PROMPT } from "../adapters/fact-extraction-prompt.js"
import { isFactExtractorConfigured } from "../adapters/llm.js"
import type { Engine } from "../engine.js"
import { withEngineTenant } from "../engine.js"
import { sideStageSkipReason, type SideStageSkipReason } from "../ingest/side-stage-policy.js"
import { CANDIDATE_CONTENT_HEAD_CHARS } from "../processing/side-stage-backfill.js"
import { autoDistillEnabled, distillSpacingSeconds, documentMemory, scheduleEntryDistillation } from "../ingest/stage-distill.js"

/**
 * 发布后记忆提炼（`distill`）的存量回填。
 *
 * 提炼只在**发布那一刻**排队，这个阶段上线之前发布的条目一条都没有提炼过。回填给它们补排
 * 一条与发布时同形的提炼任务，`run_after` 按 `ratePerMinute` 全局错开（同一租户之内另按
 * `MIRABASE_DISTILL_TENANT_RATE_PER_HOUR` 错开，排队函数自己管），由常驻 worker 处理——
 * 并发上限、重试、限流退避、租户作用域全都沿用运行时那一套，回填不另起一套。
 *
 * **默认 dry-run**：只数、不写；`apply: true` 才落任务。候选的判据与运行时一致，只挑真的
 * 会问模型的条目：
 * - 可召回（当前版本已发布、没删、没被取代）、还没有提炼结论（`entry_distillations` 没有行）；
 * - 旁挂跳过规则（主人备注镜像、裸链接、碎片短笔记）同一份（`ingest/side-stage-policy.ts`）；
 * - 归因允许变成记忆：本人写的（personal、不是 consumed），或可信确认的记忆条目。
 *   外部材料问了也一条都留不下，不排；**没有分类结论的不排**，报成 `unclassified`——先跑
 *   `side-stage-backfill --stages classify` 把分类补上，再跑这一条。
 * - 租户的提炼没在暂停（`ingest/distill-pause.ts`）：暂停中的租户整段跳过，计进 `paused` 并在
 *   `pausedTenants` 里点名——本月额度已到八成，回填不替它花；暂停期间发布的内容运行时已排到
 *   到期那一刻，恢复后自动接上，更早的存量等恢复之后再回填。
 *
 * 用量估算只算输入侧（系统提示词 + 至多 2000 字正文 + 提示词框架，约 2 字符一个 token），
 * 输出侧取决于模型，报告里不猜。
 */

export type DistillBackfillOptions = {
  /** 本次最多排多少条。 */
  readonly limit: number
  /** 每分钟放出多少条任务（全局）；决定 `run_after` 的错开间隔。 */
  readonly ratePerMinute: number
  /** false（默认）= dry-run：只数不写。 */
  readonly apply: boolean
  /**
   * 开放 API 线上按路径写的文件，以及经 `ingest` 写的文本和网页（文档记忆，`ingest/stage-distill.ts` 的 `documentMemory`）已经提炼过的也排一次
   * 它们原来过归因闸、提示词不同，多半没有记忆或记忆是“用户……”的中文句子。重排后指纹不同的才问模型，
   * 指纹相同的照旧不花钱。不给就只排没提炼过的。
   */
  readonly redistillDocumentFiles?: boolean
}

export type DistillBackfillSkipReason = SideStageSkipReason | "not_personal" | "unclassified" | "paused"

export type DistillBackfillReport = {
  readonly dryRun: boolean
  readonly runId: string
  /** 开关关着时整段不排（与发布时同一条规则）。 */
  readonly enabled: boolean
  /** 本进程的环境里有没有配模型。回填只排队，真正跑的是 worker 的环境。 */
  readonly providerConfiguredHere: boolean
  readonly candidates: number
  readonly scheduled: number
  readonly skipped: Readonly<Record<DistillBackfillSkipReason, number>>
  /** 提炼暂停中、整段没排的租户（按字典序）；它们本来会排的条目计在 `skipped.paused`。 */
  readonly pausedTenants: readonly string[]
  readonly sampleEntryIds: readonly string[]
  /** 每条候选一次模型调用（重试另计，上界 3 次）。 */
  readonly estimatedModelCalls: number
  /** 输入侧的粗估 token（见文件头注释）。 */
  readonly estimatedPromptTokens: number
  /** 最后一条任务大约在多少秒之后才会被放出来（只算全局错开）。 */
  readonly spreadSeconds: number
}

type CandidateRow = {
  /** 游标用文本：timestamptz 过一遍 JS Date 会丢掉微秒，keyset 翻页就排不掉最后一行。 */
  readonly created_at: string
  readonly tenant: string
  readonly entry_id: string
  readonly version_id: string
  readonly source_type: string
  readonly content: string | null
  readonly personal: boolean | null
  readonly paused: boolean
}

const PAGE_SIZE = 200
/**
 * 候选只取正文前缀：跳过判据与下面的
 * 2000 字估算都用不到更多，原来每页取 200 篇全文。
 */
/** 与 `consolidation/content-attribution.ts` 的 `eventText` 同一个截断。 */
const EVENT_TEXT_LIMIT = 2_000
/** 提示词框架（日期、时区、事件 JSON 的键与归因）的大约字符数。 */
const PROMPT_FRAME_CHARS = 400

const CANDIDATE_SQL = `
SELECT e.created_at::text AS created_at, e.tenant, e.id AS entry_id,
       e.current_version_id AS version_id, e.source_type, d.content,
       CASE
         WHEN e.tier = 'memory' AND e.memory_confirmed THEN TRUE
         WHEN $4 AND e.source_type = 'file' THEN TRUE
         WHEN $6 AND e.source_type IN ('note', 'web') AND e.tier = 'knowledge' AND e.memory_kind IS NULL THEN TRUE
         WHEN tag.entry_id IS NULL THEN NULL
         ELSE tag.user_relation = 'personal' AND tag.content_role <> 'consumed'
       END AS personal,
       COALESCE(pause.paused_until > now(), FALSE) AS paused
  FROM entries e
  JOIN versions v ON v.id = e.current_version_id AND v.status = 'published'
  LEFT JOIN LATERAL (
    SELECT left(content, ${CANDIDATE_CONTENT_HEAD_CHARS}) AS content
      FROM documents WHERE version_id = v.id ORDER BY created_at DESC LIMIT 1
  ) AS d ON TRUE
  LEFT JOIN event_tags tag
    ON tag.tenant = e.tenant AND tag.entry_id = e.id AND tag.analysis_version >= 2
  LEFT JOIN tenant_distill_settings pause ON pause.tenant = e.tenant
 WHERE e.deleted = FALSE AND e.superseded_by IS NULL AND e.memory_exclude = FALSE
   AND (NOT EXISTS (
     SELECT 1 FROM entry_distillations done WHERE done.tenant = e.tenant AND done.entry_id = e.id
   ) OR ($5 AND (($4 AND e.source_type = 'file')
          OR ($6 AND e.source_type IN ('note', 'web') AND e.tier = 'knowledge' AND e.memory_kind IS NULL))))
   AND (e.created_at, e.id) > ($1::timestamptz, $2::text)
 ORDER BY e.created_at, e.id
 LIMIT $3`

function candidateSkipReason(row: CandidateRow): DistillBackfillSkipReason | undefined {
  const reason = sideStageSkipReason("distill", { sourceType: row.source_type, content: row.content ?? "" })
  if (reason !== undefined) return reason
  if (row.personal === null) return "unclassified"
  if (!row.personal) return "not_personal"
  // 放在最后：`paused` 只数本来真会排的条目。
  if (row.paused) return "paused"
  return undefined
}

function promptTokens(content: string): number {
  const text = Math.min(content.length, EVENT_TEXT_LIMIT)
  return Math.ceil((FACT_EXTRACTION_SYSTEM_PROMPT.length + text + PROMPT_FRAME_CHARS) / 2)
}

export async function runDistillBackfill(engine: Engine, options: DistillBackfillOptions): Promise<DistillBackfillReport> {
  if (!Number.isInteger(options.limit) || options.limit <= 0) throw new RangeError("limit must be a positive integer")
  if (!Number.isFinite(options.ratePerMinute) || options.ratePerMinute <= 0) {
    throw new RangeError("ratePerMinute must be a positive number")
  }
  const runId = randomUUID()
  const enabled = autoDistillEnabled(engine.env)
  const spacingSeconds = distillSpacingSeconds(engine.env)
  const intervalSeconds = 60 / options.ratePerMinute
  // Files on the developer API are document memory: no attribution decides them (`documentMemory`).
  const documentFiles = documentMemory(engine.env, { source_type: "file" })
  // Texts and web pages written through `/v2` `ingest` too.
  const documentTexts = documentMemory(engine.env, { source_type: "note" })
  const skipped: Record<DistillBackfillSkipReason, number> = {
    owner_note_mirror: 0, document_attachment: 0, account_memory: 0, bare_url: 0, too_short: 0, not_personal: 0, unclassified: 0, paused: 0,
  }
  const pausedTenants = new Set<string>()
  const sampleEntryIds: string[] = []
  let candidates = 0
  let scheduled = 0
  let estimatedPromptTokens = 0
  let cursor: { readonly createdAt: string; readonly id: string } = { createdAt: "-infinity", id: "" }

  while (enabled && candidates < options.limit) {
    // 扫描天然跨租户（与其余后台全表扫描同一个口子）；写入各自收窄回条目的租户。
    const page = await runAcrossAllTenants("distill-backfill", () =>
      engine.db.query<CandidateRow>(CANDIDATE_SQL, [cursor.createdAt, cursor.id, PAGE_SIZE, documentFiles, options.redistillDocumentFiles === true, documentTexts]),
    )
    if (page.rows.length === 0) break
    for (const row of page.rows) {
      cursor = { createdAt: row.created_at, id: row.entry_id }
      const reason = candidateSkipReason(row)
      if (reason !== undefined) {
        skipped[reason] += 1
        if (reason === "paused") pausedTenants.add(row.tenant)
        continue
      }
      if (candidates >= options.limit) break
      const delaySeconds = Math.floor(candidates * intervalSeconds)
      candidates += 1
      estimatedPromptTokens += promptTokens(row.content ?? "")
      if (sampleEntryIds.length < 10) sampleEntryIds.push(row.entry_id)
      if (!options.apply) continue
      const scoped = withEngineTenant(engine, row.tenant)
      await runInTenantScope(row.tenant, () =>
        scoped.db.transaction((tx) =>
          scheduleEntryDistillation(tx, {
            tenant: row.tenant,
            entryId: row.entry_id,
            versionId: row.version_id,
            delaySeconds,
            spacingSeconds,
            rescheduleKey: `backfill:${runId}`,
          }),
        ),
      )
      scheduled += 1
    }
    if (page.rows.length < PAGE_SIZE) break
  }

  return {
    dryRun: !options.apply,
    runId,
    enabled,
    providerConfiguredHere: isFactExtractorConfigured(engine.distiller),
    candidates,
    scheduled,
    skipped,
    pausedTenants: [...pausedTenants].sort(),
    sampleEntryIds,
    estimatedModelCalls: candidates,
    estimatedPromptTokens,
    spreadSeconds: Math.max(0, Math.floor((candidates - 1) * intervalSeconds)),
  }
}
