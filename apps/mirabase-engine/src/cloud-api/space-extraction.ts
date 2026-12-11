import type { Transaction } from "@mirabase/database"
import { z } from "zod"

import {
  ExtractionInstructionsSchema,
  ExtractionTypesSchema,
  presentExtractionSettings,
  storedExtractionSettings,
  type SpaceExtractionSettings,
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
}).strict()

/**
 * `extraction` in the body of `PATCH /v2/spaces/{id}`. `null` clears everything. In the object, a key left out keeps
 * what is stored and `null` (or an empty list of types) clears that part; `types` replaces the whole list.
 */
export const SpaceExtractionUpdateSchema = z.object({
  instructions: ExtractionInstructionsSchema.nullable().optional(),
  types: ExtractionTypesSchema.nullable().optional(),
}).strict().nullable()

export type SpaceExtractionUpdate = z.infer<typeof SpaceExtractionUpdateSchema>

/**
 * The settings as a Space response carries them; undefined when there is nothing for this caller.
 *
 * The owner sees everything. A `reader` (anyone else who can read the Space) sees the type definitions only: they
 * decide the `custom_type` and `attributes` of the memories that reader can read and of what that reader writes. The
 * instructions are not shown to a reader; that they exist is not shown either.
 */
export function spaceExtractionView(stored: unknown, viewer: "owner" | "reader"): z.infer<typeof SpaceExtractionViewSchema> | undefined {
  const settings = storedExtractionSettings(stored)
  const visible = settings === undefined || viewer === "owner" ? settings : presentExtractionSettings({ types: settings.types })
  return visible === undefined ? undefined : SpaceExtractionViewSchema.parse(visible)
}

/**
 * Applies an update to a Space the caller has locked (`updateVisibleSpace`) and returns what is now in effect.
 *
 * Cleared settings are stored as `{}`, not NULL: distillation tells "had settings once" from "never had any" by that,
 * and only for the former does it reset the custom type of the facts it writes (`memory/fact-custom-fields.ts`), so a
 * Space that never used the feature sends no statement for it.
 */
export async function updateSpaceExtraction(
  tx: Transaction,
  tenant: string,
  spaceId: string,
  update: SpaceExtractionUpdate,
): Promise<SpaceExtractionSettings | undefined> {
  const current = update === null ? undefined : storedExtractionSettings((await tx.query<{ readonly extraction_settings: unknown }>(
    "SELECT extraction_settings FROM collections WHERE tenant = $1 AND id = $2",
    [tenant, spaceId],
  )).rows[0]?.extraction_settings)
  const next = update === null ? undefined : presentExtractionSettings({
    instructions: Object.hasOwn(update, "instructions") ? update.instructions ?? undefined : current?.instructions,
    types: Object.hasOwn(update, "types") ? update.types ?? undefined : current?.types,
  })
  await tx.query(
    "UPDATE collections SET extraction_settings = $3::jsonb WHERE tenant = $1 AND id = $2",
    [tenant, spaceId, JSON.stringify(next ?? {})],
  )
  return next
}
