import type { Transaction } from "@mirabase/database"
import { z } from "zod"

import {
  CONFLICT_MODES,
  ExtractionInstructionsSchema,
  ExtractionTypesSchema,
  presentExtractionSettings,
  storedConflictMode,
  storedExtractionSettings,
} from "../memory-model/extraction-settings.js"

/**
 * A Space's extraction settings on `/v2` (`extraction` of a Space, core migration `extraction-settings`): standing
 * instructions for distillation and the Space's own fact types. Shapes, limits and sanitising are in
 * `memory-model/extraction-settings.ts`; distillation reads the column itself (`ingest/stage-distill.ts`).
 *
 * Like `external_id`, the column is read and written only on `/v2` and only with statements of its own
 * (`space-external-id.ts` reads it together with `external_id`): the Space statements shared with `/v1` do not name it.
 */

/** The response shape: what `storedExtractionSettings` returns, spelled as a strict schema for the Space response. */
const AttributeViewSchema = z.object({
  name: z.string(),
  type: z.enum(["string", "number", "integer", "boolean", "date"]),
  description: z.string().optional(),
  enum: z.array(z.string()).optional(),
  required: z.boolean().optional(),
}).strict()

export const SpaceExtractionViewSchema = z.object({
  instructions: z.string().optional(),
  types: z.array(z.object({
    name: z.string(),
    description: z.string(),
    attributes: z.array(AttributeViewSchema).optional(),
  }).strict()).optional(),
  conflicts: z.enum(CONFLICT_MODES).optional(),
}).strict()

/**
 * `extraction` in the body of `PATCH /v2/spaces/{id}`. `null` clears everything. In the object, a key left out keeps
 * what is stored and `null` (or an empty list of types) clears that part; `types` replaces the whole list. `conflicts`
 * is cleared by `off` too.
 */
export const SpaceExtractionUpdateSchema = z.object({
  instructions: ExtractionInstructionsSchema.nullable().optional(),
  types: ExtractionTypesSchema.nullable().optional(),
  conflicts: z.enum(["off", ...CONFLICT_MODES]).nullable().optional(),
}).strict().nullable()

export type SpaceExtractionUpdate = z.infer<typeof SpaceExtractionUpdateSchema>

/**
 * The settings as a Space response carries them; undefined when there is nothing for this caller.
 *
 * The owner sees everything. A `reader` (anyone else who can read the Space) sees the type definitions only: they
 * decide the `custom_type` and `attributes` of the memories that reader can read and of what that reader writes. The
 * instructions are not shown to a reader; that they exist is not shown either. `conflicts` is shown to everyone: it
 * decides what may happen to the memories they write.
 */
export function spaceExtractionView(stored: unknown, viewer: "owner" | "reader"): z.infer<typeof SpaceExtractionViewSchema> | undefined {
  const settings = storedExtractionSettings(stored)
  const visible = settings === undefined || viewer === "owner" ? settings : presentExtractionSettings({ types: settings.types })
  const conflicts = storedConflictMode(stored)
  if (visible === undefined && conflicts === undefined) return undefined
  return SpaceExtractionViewSchema.parse({ ...visible, ...(conflicts === undefined ? {} : { conflicts }) })
}

/**
 * Applies an update to a Space the caller has locked (`updateVisibleSpace`).
 *
 * Cleared settings are stored as `{}`, not NULL: distillation tells "had settings once" from "never had any" by that,
 * and only for the former does it reset the custom type of the facts it writes (`memory/fact-custom-fields.ts`), so a
 * Space that never used the feature sends no statement for it.
 */
export async function updateSpaceExtraction(tx: Transaction, tenant: string, spaceId: string, update: SpaceExtractionUpdate): Promise<void> {
  const stored = update === null ? undefined : (await tx.query<{ readonly extraction_settings: unknown }>(
    "SELECT extraction_settings FROM collections WHERE tenant = $1 AND id = $2",
    [tenant, spaceId],
  )).rows[0]?.extraction_settings
  const current = storedExtractionSettings(stored)
  const next = update === null ? undefined : presentExtractionSettings({
    instructions: Object.hasOwn(update, "instructions") ? update.instructions ?? undefined : current?.instructions,
    types: Object.hasOwn(update, "types") ? update.types ?? undefined : current?.types,
  })
  const conflicts = update !== null && Object.hasOwn(update, "conflicts") ? update.conflicts : storedConflictMode(stored)
  await tx.query(
    "UPDATE collections SET extraction_settings = $3::jsonb WHERE tenant = $1 AND id = $2",
    [tenant, spaceId, JSON.stringify({ ...next, ...(conflicts === undefined || conflicts === null || conflicts === "off" ? {} : { conflicts }) })],
  )
}
