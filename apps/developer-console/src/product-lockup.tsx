/**
 * second artwork 「还是用这个吧」): the pixel wordmark, then a solid block resting on the baseline with CONSOLE cut out of
 * match the site's marks. The geometry is copied from the site, so the two read as one family; change both together.
 * Everything is the current colour; the dots are holes (a mask), so the page shows through on either scheme.
 */

/** `/mirabase-wordmark.svg`'s 48 x 7 grid. */
const WORDMARK = "M8 0h1v1h-1zM24 0h1v1h-1zM24 1h1v1h-1zM0 2h3v1h-3zM4 2h2v1h-2zM8 2h1v1h-1zM12 2h3v1h-3zM18 2h3v1h-3zM24 2h4v1h-4zM31 2h3v1h-3zM38 2h4v1h-4zM44 2h3v1h-3zM0 3h1v1h-1zM3 3h1v1h-1zM6 3h1v1h-1zM8 3h1v1h-1zM11 3h1v1h-1zM15 3h1v1h-1zM17 3h1v1h-1zM21 3h1v1h-1zM24 3h1v1h-1zM28 3h1v1h-1zM30 3h1v1h-1zM34 3h1v1h-1zM37 3h1v1h-1zM43 3h1v1h-1zM47 3h1v1h-1zM0 4h1v1h-1zM3 4h1v1h-1zM6 4h1v1h-1zM8 4h1v1h-1zM11 4h1v1h-1zM17 4h1v1h-1zM21 4h1v1h-1zM24 4h1v1h-1zM28 4h1v1h-1zM30 4h1v1h-1zM34 4h1v1h-1zM38 4h3v1h-3zM43 4h3v1h-3zM0 5h1v1h-1zM3 5h1v1h-1zM6 5h1v1h-1zM8 5h1v1h-1zM11 5h1v1h-1zM17 5h1v1h-1zM21 5h1v1h-1zM24 5h1v1h-1zM28 5h1v1h-1zM30 5h1v1h-1zM34 5h1v1h-1zM41 5h1v1h-1zM43 5h1v1h-1zM47 5h1v1h-1zM0 6h1v1h-1zM3 6h1v1h-1zM6 6h1v1h-1zM8 6h1v1h-1zM11 6h1v1h-1zM18 6h3v1h-3zM22 6h1v1h-1zM25 6h3v1h-3zM31 6h3v1h-3zM35 6h1v1h-1zM37 6h4v1h-4zM44 6h3v1h-3z"

/** Dot-matrix capitals, four columns by five rows (the site's glyphs for C, O, N, S, L, E). */
const GLYPHS: Readonly<Record<string, readonly string[]>> = {
  C: [".###", "#...", "#...", "#...", ".###"],
  E: ["####", "#...", "###.", "#...", "####"],
  L: ["#...", "#...", "#...", "#...", "####"],
  N: ["#..#", "##.#", "#.##", "#..#", "#..#"],
  O: [".##.", "#..#", "#..#", "#..#", ".##."],
  S: [".###", "#...", ".##.", "...#", "###."],
}

export const LOCKUP_LABEL = "CONSOLE"

/** The cut-out dots of a word in label units, and how wide the word is. */
export function lockupDots(word: string): { readonly width: number; readonly points: readonly (readonly [number, number])[] } {
  const points: [number, number][] = []
  let column = 0
  for (const letter of word) {
    const rows = GLYPHS[letter] ?? []
    rows.forEach((row, y) => { [...row].forEach((cell, x) => { if (cell === "#") points.push([column + x, y]) }) })
    column += (rows[0]?.length ?? 0) + 1
  }
  return { width: column - 1, points }
}

/** Measured from the site's artwork: dot pitch 0.69 wordmark unit, padding in label units. */
const LABEL_SCALE = 0.69
const PAD_X = 1.8
const PAD_Y = 1.05
const BOX_X = 48 + 1.6

/** The lockup's width in wordmark units (its height is 7): the CSS sizes it by height, the width follows. */
export function lockupWidth(): number {
  return BOX_X + (lockupDots(LOCKUP_LABEL).width + 2 * PAD_X) * LABEL_SCALE
}

/** Decorative: the link around it carries the readable name. */
export function ConsoleLockup({ className }: { readonly className?: string }) {
  const label = lockupDots(LOCKUP_LABEL)
  const boxWidth = label.width + 2 * PAD_X
  const boxHeight = 5 + 2 * PAD_Y
  const top = 7 - boxHeight * LABEL_SCALE
  // One mask per page is enough, but the boot frame and the shell can both be mounted for a moment: a fixed id that
  // two copies share still resolves to identical geometry, so the drawing is the same whichever one wins.
  const maskId = "console-lockup-mask"
  return (
    <svg
      className={className} viewBox={`0 0 ${String(lockupWidth())} 7`} width={Math.round((lockupWidth() * 18) / 7)} height={18}
      aria-hidden="true" focusable="false"
    >
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse" x={0} y={0} width={boxWidth} height={boxHeight}>
          <rect x={0} y={0} width={boxWidth} height={boxHeight} fill="#fff" />
          {label.points.map(([x, y]) => <circle key={`${String(x)}-${String(y)}`} cx={PAD_X + x + 0.5} cy={PAD_Y + y + 0.5} r={0.5} fill="#000" />)}
        </mask>
      </defs>
      <path fill="currentColor" shapeRendering="crispEdges" d={WORDMARK} />
      <g transform={`translate(${String(BOX_X)} ${String(top)}) scale(${String(LABEL_SCALE)})`}>
        <rect x={0} y={0} width={boxWidth} height={boxHeight} fill="currentColor" mask={`url(#${maskId})`} />
      </g>
    </svg>
  )
}
