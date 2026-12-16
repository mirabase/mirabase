import { leaveBlocked } from "./unsaved.ts"

/**
 * 窄屏上导航是横着滑的一行。当前页那一项要看得见：算出把它放到正中时这一行该滑到哪里。
 * `linkStart` 是这一项左边到这一行内容起点的距离（已经加上当前滑动量）。
 */
export function centeredScrollLeft(view: { readonly viewport: number; readonly content: number; readonly linkStart: number; readonly linkWidth: number }): number {
  const wanted = view.linkStart - (view.viewport - view.linkWidth) / 2
  return Math.round(Math.min(Math.max(0, wanted), Math.max(0, view.content - view.viewport)))
}

/** 把带 `aria-current="page"` 的那一项滑进视野。放得下、不用滑的时候什么都不做。 */
export function revealCurrent(nav: HTMLElement): void {
  const link = nav.querySelector<HTMLElement>('[aria-current="page"]')
  if (link === null || nav.scrollWidth <= nav.clientWidth) return
  const navBox = nav.getBoundingClientRect()
  const linkBox = link.getBoundingClientRect()
  nav.scrollLeft = centeredScrollLeft({
    viewport: nav.clientWidth, content: nav.scrollWidth,
    linkStart: linkBox.left - navBox.left + nav.scrollLeft, linkWidth: linkBox.width,
  })
}

/** The address the console last accepted: where it goes back to when the browser's Back or Forward is refused. */
let accepted = { path: "", full: "" }
let announcing = false

/** Remembers the address as the page the console is showing (also after a parameter was written in place). */
export function acceptAddress(): void {
  accepted = { path: location.pathname, full: `${location.pathname}${location.search}` }
}

/** Tells the console that the address changed: the router and the pages read it again. For the console's own moves only. */
export function announceNavigation(): void {
  acceptAddress()
  announcing = true
  try {
    dispatchEvent(new PopStateEvent("popstate"))
  } finally {
    announcing = false
  }
}

/**
 * Asks before the browser's own Back and Forward leave a page that holds work (`unsaved.ts`); on No the address goes
 * back to the page that is still there and nothing else hears of it. Heard first (capture). Returns the stop function.
 */
export function watchHistory(): () => void {
  acceptAddress()
  const onPop = (event: Event) => {
    if (announcing) return
    if (location.pathname !== accepted.path && leaveBlocked()) {
      event.stopImmediatePropagation()
      history.pushState(null, "", accepted.full)
      return
    }
    acceptAddress()
  }
  window.addEventListener("popstate", onPop, true)
  return () => { window.removeEventListener("popstate", onPop, true) }
}

/**
 * 在控制台里换页，不重新加载：改地址栏，再发一个 `popstate`，`App` 的路由照它切页。
 * 链接本身仍是 `<a href>`，中键、新标签页打开照常。换的只是同一页的地址（`/files` 到 `/files?select=…`）时页面不会丢
 * 东西，也就不问。返回 false 表示用户留在了原处。
 */
export function navigateTo(href: string): boolean {
  if (new URL(href, location.href).pathname !== location.pathname && leaveBlocked()) return false
  history.pushState(null, "", href)
  announceNavigation()
  return true
}
