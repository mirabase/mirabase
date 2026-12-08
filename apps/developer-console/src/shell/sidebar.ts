/**
 * How the console's navigation sits at each width. Kept apart from the shell so it can be tested:
 *
 * - `strip`  (< 768px, phones): a row across the top that scrolls sideways, as before.
 * - `drawer` (768–1023px: iPad portrait, small windows): hidden; the button in the bar slides it in over the page.
 * - `docked` (≥ 1024px: iPad landscape, desktops): a column on the left that the same button folds away, remembered
 *   on this device.
 *
 * The widths match the style sheet (`shell/shell.css`, `styles.css`); both read the window, so they switch together.
 */
export type NavMode = "strip" | "drawer" | "docked"

export const DRAWER_MIN_WIDTH = 768
export const DOCKED_MIN_WIDTH = 1024

export function navModeFor(width: number): NavMode {
  if (width >= DOCKED_MIN_WIDTH) return "docked"
  return width >= DRAWER_MIN_WIDTH ? "drawer" : "strip"
}

/** Whether a docked sidebar was folded away, kept on this device. */
export const SIDEBAR_KEY = "mirabase-console-sidebar"

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">

export function readCollapsed(storage: Store | undefined): boolean {
  try { return storage?.getItem(SIDEBAR_KEY) === "collapsed" } catch { return false }
}

export function rememberCollapsed(storage: Store | undefined, collapsed: boolean): void {
  try {
    if (collapsed) storage?.setItem(SIDEBAR_KEY, "collapsed")
    else storage?.removeItem(SIDEBAR_KEY)
  } catch { /* 记不住只是下次打开时侧栏照常展开 */ }
}

type Keys = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">

/** ⌘\ on Apple keyboards, Ctrl+\ elsewhere: shows or hides the navigation (the shortcut of many sidebars). */
export function isNavShortcut(event: Keys, apple: boolean): boolean {
  if (event.key !== "\\" || event.altKey || event.shiftKey) return false
  return apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
}

/** A field the person is typing in: a shortcut there is text, not a command. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (target === null || typeof (target as { tagName?: unknown }).tagName !== "string") return false
  const element = target as HTMLElement
  if (element.isContentEditable) return true
  const tag = element.tagName.toLowerCase()
  if (tag === "textarea" || tag === "select") return true
  if (tag !== "input") return false
  const type = (element.getAttribute("type") ?? "text").toLowerCase()
  return !["button", "checkbox", "radio", "submit", "reset", "range", "color", "file", "image"].includes(type)
}

/** Apple keyboards say ⌘ where others say Ctrl. iPadOS reports itself as a Mac. */
export function isApplePlatform(platform: string, userAgent: string): boolean {
  return /Mac|iPhone|iPad|iPod/u.test(platform) || /Macintosh|iPhone|iPad/u.test(userAgent)
}

/** What the toggle says about the navigation: open (drawer) or shown (docked); a strip has no toggle. */
export function navExpanded(mode: NavMode, drawerOpen: boolean, collapsed: boolean): boolean | undefined {
  if (mode === "strip") return undefined
  return mode === "drawer" ? drawerOpen : !collapsed
}

/**
 * Where Tab goes in an open drawer, which holds focus like a dialog: through the toggle and the drawer's controls and
 * round again, never to the page behind or the bar's other links. From outside the set, Tab starts at the first and
 * Shift+Tab at the last. Undefined when there is nowhere to go.
 */
export function nextStop<T>(stops: readonly T[], current: T | null, back: boolean): T | undefined {
  if (stops.length === 0) return undefined
  const at = current === null ? -1 : stops.indexOf(current)
  if (at === -1) return back ? stops[stops.length - 1] : stops[0]
  return stops[(at + (back ? -1 : 1) + stops.length) % stops.length]
}
