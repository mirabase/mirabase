/**
 * 系统在浅色和深色之间切换时调一次 `apply`（比如 macOS 的“自动”外观到点切换）。样式表里的变量会自己跟着换，
 * 但画在 canvas 上的东西只在读变量的那一刻取色，要自己再读一遍。返回取消监听的函数；没有 `matchMedia` 的环境里什么都不做。
 */
export function onColorSchemeChange(
  apply: () => void,
  match: ((query: string) => Pick<MediaQueryList, "addEventListener" | "removeEventListener">) | undefined =
    typeof matchMedia === "function" ? matchMedia : undefined,
): () => void {
  if (match === undefined) return () => undefined
  let query: Pick<MediaQueryList, "addEventListener" | "removeEventListener">
  try {
    query = match("(prefers-color-scheme: dark)")
  } catch {
    return () => undefined
  }
  const listener = (): void => { apply() }
  query.addEventListener("change", listener)
  return () => { query.removeEventListener("change", listener) }
}
