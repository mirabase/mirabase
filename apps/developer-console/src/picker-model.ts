/** Which option a typed letter moves to: the next one after `from` whose label starts with it, wrapping around. */
export function typeAheadIndex(labels: readonly string[], from: number, key: string): number {
  const wanted = key.toLocaleLowerCase()
  for (let step = 1; step <= labels.length; step += 1) {
    const index = (from + step) % labels.length
    if ((labels[index] ?? "").toLocaleLowerCase().startsWith(wanted)) return index
  }
  return from
}
