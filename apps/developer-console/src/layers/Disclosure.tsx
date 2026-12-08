/**
 * A click-to-expand detail: a real button with `aria-expanded`
 * that shows or hides the region it controls. Enter and Space work because it is a button. `help` draws it as a
 * single "?" for a short explanation. Escape closes it and returns focus to the button.
 */
import { useId, useRef, useState, type ReactNode } from "react"

export function Disclosure({ label, help = false, className, children }: {
  readonly label: string
  readonly help?: boolean
  readonly className?: string
  readonly children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  return (
    <div
      className={["lx-disclosure", help ? "lx-disclosure-help" : "", className ?? ""].filter(Boolean).join(" ")} data-open={open || undefined}
      onKeyDown={(event) => { if (event.key === "Escape" && open) { event.stopPropagation(); setOpen(false); button.current?.focus() } }}
    >
      <button ref={button}
        type="button" className="lx-disclosure-button" aria-expanded={open} aria-controls={id}
        aria-label={help ? label : undefined} title={help ? label : undefined}
        onClick={() => { setOpen((current) => !current) }}
      >
        {help ? <span aria-hidden="true">?</span> : <><span className="lx-disclosure-mark" aria-hidden="true">{open ? "−" : "+"}</span>{label}</>}
      </button>
      <div id={id} className="lx-disclosure-body" hidden={!open}>{children}</div>
    </div>
  )
}
