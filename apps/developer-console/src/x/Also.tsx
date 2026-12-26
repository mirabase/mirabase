import type { ReactNode } from "react"

/**
 * What stands after a name or a figure on the same line (`Claude Code  Lin`), set apart by room and not by a sign.
 * The room is a comma that is not painted, so the two are apart when read aloud and when copied.
 */
export function Also({ children, className, title }: { readonly children: ReactNode; readonly className?: string | undefined; readonly title?: string | undefined }) {
  return <span className={className === undefined ? "x-also" : `x-also ${className}`} title={title}><span className="x-also-mark">, </span>{children}</span>
}
