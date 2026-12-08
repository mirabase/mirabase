/**
 * A pixel icon for each sidebar section, in the hand of the
 * site's product and section marks (mirabase.io `ProductMarks.tsx`): a 7 x 7 grid with the drawing in the middle five
 * cells, one-unit squares, the current colour, crisp edges. Start is the site's own "get started" mark (the prompt);
 * data is a rack of shelves, manage a cog, account a head and shoulders. Each row is five cells, `#` filled.
 */
export const SECTION_ICONS = {
  "nav.start": ["#....", ".#...", "..#..", ".#...", "#..##"],
  "nav.data": ["#####", "#...#", "#####", "#...#", "#####"],
  "nav.manage": ["#.#.#", ".###.", "##.##", ".###.", "#.#.#"],
  "nav.account": [".###.", ".###.", ".....", ".###.", "#####"],
} as const satisfies Readonly<Record<string, readonly string[]>>

export type SectionIconName = keyof typeof SECTION_ICONS

/**
 * The two panel toggles of the Memory graph's toolbar, in the same hand: a frame with the side that the panel opens
 * on filled in. The list opens on the left of the graph, the Profile on the right.
 */
export const PANEL_ICONS = {
  list: ["#####", "##..#", "##..#", "##..#", "#####"],
  profile: ["#####", "#..##", "#..##", "#..##", "#####"],
} as const satisfies Readonly<Record<string, readonly string[]>>

export type PanelIconName = keyof typeof PANEL_ICONS

/** The path of five rows of five cells: a one-unit square for every filled cell, offset one cell into the 7 x 7 box. */
export function pixelIconPath(rows: readonly string[]): string {
  return rows.flatMap((row, y) => [...row].flatMap((cell, x) => (cell === "#" ? [`M${String(x + 1)} ${String(y + 1)}h1v1h-1z`] : []))).join("")
}

/** The path of one section icon. */
export function sectionIconPath(name: SectionIconName): string {
  return pixelIconPath(SECTION_ICONS[name])
}
