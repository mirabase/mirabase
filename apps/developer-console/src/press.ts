// 按钮的像素按压，与 mirabase.io 的 useFoundationPress.ts 同一个动作：点一下，按钮在
// 240ms 里分五步下沉 4px、四角切成像素台阶、填上强调蓝，再弹回。颜色读样式表里的 --accent-fill / --accent-ink，
// 危险按钮保留自己的红。官网的链接会等动作做完再跳转；控制台是单页应用，不拦点击，只叠一个动画。
// 系统要求减少动态时只闪一下颜色，不位移；没有 Web Animations API 时只剩样式表里 :active 的颜色。

const DURATION = 240
// 横向切 8px、纵向切 4px 的台阶形（与官网同一个多边形）。
const PIXEL_CORNERS = "polygon(8px 0, calc(100% - 8px) 0, calc(100% - 8px) 4px, 100% 4px, 100% calc(100% - 4px), calc(100% - 8px) calc(100% - 4px), calc(100% - 8px) 100%, 8px 100%, 8px calc(100% - 4px), 0 calc(100% - 4px), 0 4px, 8px 4px)"
const SQUARE = PIXEL_CORNERS.replaceAll(/[48]px/g, "0px")
const PRESSABLE = ".button:not(.button-link)"

export function installPress(root: Document = document): () => void {
  const reducedMotion = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : undefined
  const running = new WeakMap<HTMLElement, Animation>()

  function onClick(event: MouseEvent) {
    if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const control = event.target instanceof Element ? event.target.closest<HTMLElement>(PRESSABLE) : null
    if (control === null || typeof control.animate !== "function") return
    if (control.matches(':disabled, .is-disabled, [aria-disabled="true"], [aria-busy="true"]')) return
    running.get(control)?.cancel()
    const style = getComputedStyle(control)
    const fill = control.classList.contains("button-danger") ? {} : {
      backgroundColor: style.getPropertyValue("--accent-fill").trim(),
      borderColor: style.getPropertyValue("--accent-fill").trim(),
      color: style.getPropertyValue("--accent-ink").trim(),
    }
    const reduce = reducedMotion?.matches === true
    const resting = { transform: "none", clipPath: SQUARE }
    const pressed = { ...fill, transform: "translateY(4px) scale(0.98)", clipPath: PIXEL_CORNERS }
    const animation = control.animate(
      reduce ? [fill, {}] : [resting, { ...pressed, offset: 0.2 }, { ...pressed, offset: 0.6 }, resting],
      { duration: reduce ? 120 : DURATION, easing: reduce ? "linear" : "steps(5, end)" },
    )
    running.set(control, animation)
    const done = () => { if (running.get(control) === animation) running.delete(control) }
    animation.finished.then(done, done)
  }

  root.addEventListener("click", onClick)
  return () => { root.removeEventListener("click", onClick) }
}
