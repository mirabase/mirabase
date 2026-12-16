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

/**
 * 在控制台里换页，不重新加载：改地址栏，再发一个 `popstate`，`App` 的路由照它切页。
 * 链接本身仍是 `<a href>`，中键、新标签页打开照常。
 */
export function navigateTo(href: string): void {
  if (leaveBlocked()) return
  history.pushState(null, "", href)
  dispatchEvent(new PopStateEvent("popstate"))
}
