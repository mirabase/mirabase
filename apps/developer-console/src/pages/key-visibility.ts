import { useEffect, useRef, useState } from "react"

export const SHOWN_KEY_MS = 60_000

/** Ordinary renders (including first-request polling) must not extend the reveal window. */
export function useKeyAutoHide(visible: boolean, onHide: () => void, hideAfterMs = SHOWN_KEY_MS) {
  const hide = useRef(onHide)
  hide.current = onHide
  useEffect(() => {
    if (!visible) return
    if (document.hidden) { hide.current(); return }
    const conceal = () => { hide.current() }
    const visibility = () => { if (document.hidden) conceal() }
    const timer = setTimeout(conceal, hideAfterMs)
    window.addEventListener("blur", conceal)
    window.addEventListener("pagehide", conceal)
    window.addEventListener("beforeprint", conceal)
    document.addEventListener("visibilitychange", visibility)
    return () => {
      clearTimeout(timer)
      window.removeEventListener("blur", conceal)
      window.removeEventListener("pagehide", conceal)
      window.removeEventListener("beforeprint", conceal)
      document.removeEventListener("visibilitychange", visibility)
    }
  }, [visible, hideAfterMs])
}

/** Masking a newly issued key must keep it available to copy until the panel closes. */
export function useMaskedKey(token: string | undefined) {
  const [revealed, setRevealed] = useState(false)
  useKeyAutoHide(revealed, () => { setRevealed(false) })
  return { revealed, toggle: () => { setRevealed(!revealed) }, display: revealed ? token : "••••••••••••••••" }
}
