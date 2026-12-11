import type { Engine } from "../engine.js"
import type { CustomAttributes } from "../memory-model/extraction-settings.js"

/**
 * The custom type of a fact (`facts.custom_type`, `facts.custom_attributes`, core migration `extraction-settings`).
 *
 * The two columns are written here and nowhere else. The fact upsert (`ingestFacts`) does not name them, so every path
 * that writes a fact back from its stored row (review, correction, revival, retirement) leaves them as they are, and a
 * deployment where no Space defines a type sends exactly the statements it sent before.
 */

type TypedFact = { readonly id: string; readonly customType?: string; readonly attributes?: CustomAttributes }

/**
 * Sets the custom fields of the facts one distillation yields to what that distillation gave them: a fact without a
 * type loses the one an earlier run gave it. Called only for a Space that has (or had) extraction settings; one
 * statement for the batch, and it touches only rows whose value changes.
 *
 * `engine` is the tenant view in the caller's transaction, as for `ingestFacts`.
 */
export async function replaceFactCustomFields(engine: Engine, facts: readonly TypedFact[]): Promise<void> {
  if (facts.length === 0) return
  const rows = facts.map((fact) => ({
    id: fact.id,
    ...(fact.customType === undefined ? {} : { custom_type: fact.customType }),
    ...(fact.customType === undefined || fact.attributes === undefined ? {} : { custom_attributes: fact.attributes }),
  }))
  await engine.db.query(
    `/* fact-custom-fields */ UPDATE facts AS f
        SET custom_type = v.custom_type, custom_attributes = v.custom_attributes
       FROM jsonb_to_recordset($2::jsonb) AS v(id text, custom_type text, custom_attributes jsonb)
      WHERE f.tenant = $1 AND f.id = v.id
        AND (f.custom_type IS DISTINCT FROM v.custom_type OR f.custom_attributes IS DISTINCT FROM v.custom_attributes)`,
    [engine.tenant, JSON.stringify(rows)],
  )
}
