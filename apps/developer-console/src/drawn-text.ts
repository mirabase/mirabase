/**
 * A text the engine put together from parts of a file (a fact read from a record, the column names of a table), as it
 * is drawn: the engine sets the parts apart with " \u00b7 ", the console with commas. The stored text is not changed, so
 * what is edited, sent or searched for stays the stored one.
 */
export function drawnText(text: string): string {
  return text.replace(/\s+\u00b7\s+/gu, ", ")
}
