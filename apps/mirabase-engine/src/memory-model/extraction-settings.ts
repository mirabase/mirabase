import { z } from "zod"

/**
 * A Space's extraction settings: standing guidance for distillation and the Space's own fact types.
 *
 * Both are off until the Space owner sets them (`PATCH /v2/spaces/{id}` with `extraction`); a Space without them
 * distils with exactly the prompts it had before. They are stored on the Space (`collections.extraction_settings`,
 * core migration `extraction-settings`) and read by distillation on the developer API (`ingest/stage-distill.ts`).
 *
 * Neither part reaches a system prompt. Both go on the user side of the request, each embedded as one JSON value after
 * a fixed preamble (`consolidation/entry-distillation.ts`), so the same code serves every build whatever prompt files it
 * ships. What keeps a Space's text from rewriting the rules is not the wording of that preamble: the reply is parsed,
 * every fact is checked against the stored text and every custom field against the Space's own definitions in code
 * (`customFieldsOf`), whatever the model was talked into.
 *
 * This file is pure: shapes, limits, sanitising and validation. It reads and writes nothing.
 */

/** Unicode code points of the instructions. The same limit as a conversation batch's `memory_instructions`. */
export const EXTRACTION_INSTRUCTIONS_MAX_CHARS = 2000
/** Estimated tokens of the instructions as they are sent, one JSON string (`estimatedPromptTokens`). Every distillation window carries a copy. */
export const EXTRACTION_INSTRUCTIONS_MAX_TOKENS = 800
export const EXTRACTION_TYPES_MAX = 20
/** Estimated tokens of the type definitions as they are sent (one JSON array). */
export const EXTRACTION_TYPES_MAX_TOKENS = 1600
export const EXTRACTION_TYPE_DESCRIPTION_MAX_CHARS = 300
export const EXTRACTION_ATTRIBUTES_MAX = 10
export const EXTRACTION_ATTRIBUTE_DESCRIPTION_MAX_CHARS = 200
export const EXTRACTION_ENUM_VALUES_MAX = 20
export const EXTRACTION_ENUM_VALUE_MAX_CHARS = 60
/** Code points of a string attribute value a model returned; a longer one is dropped. */
export const EXTRACTION_ATTRIBUTE_VALUE_MAX_CHARS = 500

/** Type and attribute names: lower-case snake_case, at most 40 characters. */
export const EXTRACTION_NAME = /^[a-z][a-z0-9_]{0,39}$/u

export const EXTRACTION_ATTRIBUTE_TYPES = ["string", "number", "integer", "boolean", "date"] as const
export type ExtractionAttributeType = (typeof EXTRACTION_ATTRIBUTE_TYPES)[number]

export type ExtractionAttribute = {
  readonly name: string
  readonly type: ExtractionAttributeType
  readonly description?: string
  /** Only on `string`: the values the attribute may take. */
  readonly enum?: readonly string[]
  /** A fact without a valid value for a required attribute does not get the type. */
  readonly required?: boolean
}

export type ExtractionType = {
  readonly name: string
  readonly description: string
  readonly attributes?: readonly ExtractionAttribute[]
}

export type SpaceExtractionSettings = {
  readonly instructions?: string
  readonly types?: readonly ExtractionType[]
}

/**
 * Attribute values of a typed fact. The keys are the attribute names the Space declared for the fact's type; nothing
 * else is ever stored under them.
 */
export type CustomAttributes = Readonly<Record<string, string | number | boolean>>

/**
 * A conservative token estimate of text that goes into a prompt: one token per three UTF-8 bytes, so a CJK character
 * counts as one token and three ASCII characters as one. It is a budget, not a bill.
 */
export function estimatedPromptTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 3)
}

function codePoints(value: string): number {
  let count = 0
  for (const _point of value) count += 1
  return count
}

// Control, format (zero-width, bidirectional overrides, tag characters), private-use and unpaired surrogate characters,
// and the two Unicode line separators. None of them carries meaning a person typed, and each can hide text from the
// person who reviews the setting while a model still reads it.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\u2028\u2029]/gu

/**
 * Text as it is stored and sent: NFC, without invisible characters, trimmed. `multiline` keeps line breaks and tabs
 * (instructions); otherwise every run of white space becomes one space (names of things, descriptions, enum values).
 */
export function sanitizedExtractionText(raw: string, multiline: boolean): string {
  const normalized = raw.normalize("NFC")
  if (!multiline) return normalized.replace(INVISIBLE, " ").replace(/\s+/gu, " ").trim()
  return normalized
    .replace(/\r\n?/gu, "\n")
    .replace(INVISIBLE, (character) => (character === "\n" || character === "\t" ? character : ""))
    .replace(/\n{3,}/gu, "\n\n")
    .trim()
}

function boundedText(maximum: number, multiline: boolean, what: string) {
  return z.string()
    // Bound the raw value first: sanitising never lengthens it.
    .refine((value) => value.length <= maximum * 2 && codePoints(value) <= maximum, { message: `${what} holds at most ${String(maximum)} characters` })
    .transform((value) => sanitizedExtractionText(value, multiline))
    .refine((value) => value.length > 0, { message: `${what} must not be empty` })
}

const NameSchema = z.string().regex(EXTRACTION_NAME, {
  message: "a name is lower-case letters, digits and underscores, starts with a letter and has at most 40 characters",
})

function distinct(values: readonly string[]): boolean {
  return new Set(values).size === values.length
}

const AttributeSchema = z.object({
  name: NameSchema,
  type: z.enum(EXTRACTION_ATTRIBUTE_TYPES, { error: () => `type is one of ${EXTRACTION_ATTRIBUTE_TYPES.join(", ")}` }),
  description: boundedText(EXTRACTION_ATTRIBUTE_DESCRIPTION_MAX_CHARS, false, "an attribute description").optional(),
  enum: z.array(boundedText(EXTRACTION_ENUM_VALUE_MAX_CHARS, false, "an enum value")).min(1).max(EXTRACTION_ENUM_VALUES_MAX).optional(),
  required: z.boolean().optional(),
}).strict().superRefine((attribute, context) => {
  if (attribute.enum === undefined) return
  if (attribute.type !== "string") context.addIssue({ code: "custom", message: "enum is only for an attribute of type string", path: ["enum"] })
  if (!distinct(attribute.enum.map((value) => value.toLowerCase()))) {
    context.addIssue({ code: "custom", message: "enum values must differ, ignoring case", path: ["enum"] })
  }
}).transform((attribute): ExtractionAttribute => ({
  name: attribute.name,
  type: attribute.type,
  ...(attribute.description === undefined ? {} : { description: attribute.description }),
  ...(attribute.enum === undefined ? {} : { enum: attribute.enum }),
  // `false` is the default and is not stored, so the same definition always serialises to the same prompt.
  ...(attribute.required === true ? { required: true } : {}),
}))

const TypeSchema = z.object({
  name: NameSchema,
  description: boundedText(EXTRACTION_TYPE_DESCRIPTION_MAX_CHARS, false, "a type description"),
  attributes: z.array(AttributeSchema).max(EXTRACTION_ATTRIBUTES_MAX).optional(),
}).strict().superRefine((type, context) => {
  if (type.attributes !== undefined && !distinct(type.attributes.map((attribute) => attribute.name))) {
    context.addIssue({ code: "custom", message: "attribute names must differ within a type", path: ["attributes"] })
  }
}).transform((type): ExtractionType => ({
  name: type.name,
  description: type.description,
  ...(type.attributes === undefined || type.attributes.length === 0 ? {} : { attributes: type.attributes }),
}))

/**
 * The instructions as a request gives them. The result is what is stored and sent. The token budget is counted on the
 * text as the prompt carries it, inside a JSON string (`spaceInstructionLines`), where a line break, a quote and a
 * backslash take two characters each.
 */
export const ExtractionInstructionsSchema = boundedText(EXTRACTION_INSTRUCTIONS_MAX_CHARS, true, "instructions")
  .refine((value) => estimatedPromptTokens(JSON.stringify(value).slice(1, -1)) <= EXTRACTION_INSTRUCTIONS_MAX_TOKENS, {
    message: `instructions hold at most about ${String(EXTRACTION_INSTRUCTIONS_MAX_TOKENS)} tokens (three ASCII characters or one CJK character count as one)`,
  })

/** The type definitions as a request gives them. */
export const ExtractionTypesSchema = z.array(TypeSchema).max(EXTRACTION_TYPES_MAX)
  .refine((types) => distinct(types.map((type) => type.name)), { message: "type names must differ" })
  .refine((types) => estimatedPromptTokens(JSON.stringify(types)) <= EXTRACTION_TYPES_MAX_TOKENS, {
    message: `the type definitions together hold at most about ${String(EXTRACTION_TYPES_MAX_TOKENS)} tokens; shorten descriptions or remove types`,
  })

const StoredSettingsSchema = z.object({
  instructions: ExtractionInstructionsSchema.optional(),
  types: ExtractionTypesSchema.optional(),
})

/**
 * Settings read back from the store. A stored value that no longer validates (a limit was lowered, a row was edited by
 * hand) counts as no settings: distillation then runs as it does for a Space that set nothing, instead of failing or
 * sending text that was never checked.
 */
export function storedExtractionSettings(raw: unknown): SpaceExtractionSettings | undefined {
  if (raw === null || raw === undefined) return undefined
  const parsed = StoredSettingsSchema.safeParse(raw)
  if (!parsed.success) return undefined
  return presentExtractionSettings(parsed.data)
}

/**
 * What happens in a Space when a memory saved there changes an earlier one (`ingest/memory-conflicts.ts`): `propose`
 * notes it for a person, `replace` lets a plain change by the same writer take effect. Unset is off. Stored in the same
 * column as the settings above but read apart from them: it steers no distillation, and distillation must go on
 * treating a Space that set only this as one without settings.
 */
export const CONFLICT_MODES = ["propose", "replace"] as const
export type ConflictMode = (typeof CONFLICT_MODES)[number]

/** Anything but a known mode counts as off. */
export function storedConflictMode(raw: unknown): ConflictMode | undefined {
  if (!plainObject(raw)) return undefined
  return CONFLICT_MODES.find((mode) => mode === raw["conflicts"])
}

/** Drops empty parts; undefined when nothing is left. */
export function presentExtractionSettings(settings: {
  readonly instructions?: string | undefined
  readonly types?: readonly ExtractionType[] | undefined
}): SpaceExtractionSettings | undefined {
  const instructions = settings.instructions === undefined || settings.instructions === "" ? undefined : settings.instructions
  const types = settings.types === undefined || settings.types.length === 0 ? undefined : settings.types
  if (instructions === undefined && types === undefined) return undefined
  return { ...(instructions === undefined ? {} : { instructions }), ...(types === undefined ? {} : { types }) }
}

const DATE = /^\d{4}-\d{2}-\d{2}$/u
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/u
const DECIMAL = /^-?\d{1,15}(?:\.\d{1,15})?$/u

function realDate(value: string): boolean {
  if (!DATE.test(value) && !DATE_TIME.test(value)) return false
  const day = value.slice(0, 10)
  const parsed = new Date(`${day}T00:00:00Z`)
  // `Date` rolls 2026-02-30 over into March; a real calendar day reads back as itself.
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day && !Number.isNaN(new Date(value).getTime())
}

function attributeValue(attribute: ExtractionAttribute, raw: unknown): string | number | boolean | undefined {
  switch (attribute.type) {
    case "string": {
      if (typeof raw !== "string") return undefined
      const text = sanitizedExtractionText(raw, false)
      if (text === "" || codePoints(text) > EXTRACTION_ATTRIBUTE_VALUE_MAX_CHARS) return undefined
      if (attribute.enum === undefined) return text
      // The declared spelling is what is stored, whatever case the model answered in.
      return attribute.enum.find((value) => value.toLowerCase() === text.toLowerCase())
    }
    case "number":
    case "integer": {
      const value = typeof raw === "number" ? raw : typeof raw === "string" && DECIMAL.test(raw.trim()) ? Number(raw.trim()) : undefined
      if (value === undefined || !Number.isFinite(value)) return undefined
      if (attribute.type === "integer" && !Number.isSafeInteger(value)) return undefined
      return value
    }
    case "boolean": {
      if (typeof raw === "boolean") return raw
      if (typeof raw !== "string") return undefined
      const text = raw.trim().toLowerCase()
      return text === "true" ? true : text === "false" ? false : undefined
    }
    case "date": {
      if (typeof raw !== "string") return undefined
      const text = raw.trim()
      return realDate(text) ? text : undefined
    }
  }
}

function plainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * What a fact keeps of the custom fields a model returned, judged against the Space's own definitions:
 *
 * - a type the Space does not define gives nothing (the fact itself is kept, untyped);
 * - only declared attributes are kept, each only with a value of its declared type (and, with `enum`, one of the
 *   declared values); anything else is dropped;
 * - when a required attribute has no valid value the fact does not get the type.
 *
 * So a stored `customType` always names a type the Space defined at that moment and every stored attribute is one that
 * type declared.
 */
export function customFieldsOf(
  candidate: { readonly customType?: unknown; readonly attributes?: unknown },
  types: readonly ExtractionType[],
): { readonly customType: string; readonly attributes?: CustomAttributes } | undefined {
  if (typeof candidate.customType !== "string") return undefined
  const wanted = candidate.customType.trim().toLowerCase()
  const type = types.find((defined) => defined.name === wanted)
  if (type === undefined) return undefined
  const given = plainObject(candidate.attributes) ? candidate.attributes : {}
  const kept: [string, string | number | boolean][] = []
  for (const attribute of type.attributes ?? []) {
    const value = Object.hasOwn(given, attribute.name) ? attributeValue(attribute, given[attribute.name]) : undefined
    if (value !== undefined) kept.push([attribute.name, value])
    else if (attribute.required === true) return undefined
  }
  return kept.length === 0 ? { customType: type.name } : { customType: type.name, attributes: Object.fromEntries(kept) }
}

/**
 * Custom fields as they come back from the store (`facts.custom_type`, `facts.custom_attributes`): the shape is checked,
 * the definitions are not, since the type may have been changed or removed after the fact was written.
 */
export function storedCustomFields(
  customType: unknown,
  attributes: unknown,
): { readonly customType: string; readonly attributes?: CustomAttributes } | undefined {
  if (typeof customType !== "string" || !EXTRACTION_NAME.test(customType)) return undefined
  if (!plainObject(attributes)) return { customType }
  const kept = Object.entries(attributes).filter((entry): entry is [string, string | number | boolean] => {
    const [name, value] = entry
    return EXTRACTION_NAME.test(name) && (typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)))
  })
  return kept.length === 0 ? { customType } : { customType, attributes: Object.fromEntries(kept) }
}
