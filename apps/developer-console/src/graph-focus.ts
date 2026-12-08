/** The next node for the arrow keys on the graph canvas: `delta` steps through `ids`, from the focused or the pinned one. */
export function stepFocus(ids: readonly string[], from: string | undefined, delta: number): string | undefined {
  if (ids.length === 0) return undefined
  const at = from === undefined ? -1 : ids.indexOf(from)
  if (at < 0) return delta > 0 ? ids[0] : ids[ids.length - 1]
  return ids[Math.min(ids.length - 1, Math.max(0, at + delta))]
}
