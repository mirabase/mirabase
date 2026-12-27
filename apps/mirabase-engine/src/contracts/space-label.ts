/**
 * How a Space's name is written into text a model reads: the label of a context item, a memory line, a receipt.
 *
 * Whoever may rename a Space writes its name, and people share Spaces, so the name is data. It is one quoted token on one
 * line: no line break it could continue on, no quote that closes it early, no invisible or bidirectional character, and
 * at most `SPACE_LABEL_MAX_CHARS` characters. JSON fields carry the stored name unchanged, as `GET /v2/spaces` does.
 */
export const SPACE_LABEL_MAX_CHARS = 40

const INVISIBLE = /\p{Cf}+/gu
const BREAKS = /[\p{Cc}\s]+/gu
const QUOTES = /["“”„‟«»＂〝〞〟]/gu

/** The cleaned and cut name without the quotes, for a JSON field that is quoted already. */
export function spaceLabelText(name: string): string {
  const line = name.replace(INVISIBLE, "").replace(BREAKS, " ").trim().replace(QUOTES, "'")
  const characters = [...line]
  return characters.length <= SPACE_LABEL_MAX_CHARS ? line : `${characters.slice(0, SPACE_LABEL_MAX_CHARS - 1).join("")}…`
}

export function spaceLabel(name: string): string {
  return `"${spaceLabelText(name)}"`
}
