/** A unified diff as the console draws it: added and removed lines marked, or the reason there is nothing to draw. */
export type DiffContent = { readonly identical: boolean; readonly unified_diff?: string; readonly diff_omitted?: string }

export type DiffMessages = {
  readonly identical: string
  readonly omitted: (reason: string) => string
  readonly label: string
}

export type DiffLine = { readonly text: string; readonly kind: "added" | "removed" | "hunk" | undefined }

/** A unified diff's lines for people: without the file header and the `@@` positions; "…" stands between two places. */
export function diffLines(diff: string): readonly DiffLine[] {
  const lines = diff.replace(/\n$/u, "").split("\n")
  const first = lines.findIndex((line) => line.startsWith("@@"))
  // Below the first `@@` a line starting with `---` is a removed line, not the header.
  return lines.slice(first + 1).map((line) => (
    line.startsWith("@@") ? { text: "…", kind: "hunk" } : { text: line, kind: line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : undefined }
  ))
}

export function UnifiedDiff({ diff, messages }: { readonly diff: DiffContent; readonly messages: DiffMessages }) {
  return (
    <>
      {diff.identical && <p className="muted">{messages.identical}</p>}
      {diff.diff_omitted !== undefined && <p className="muted">{messages.omitted(diff.diff_omitted)}</p>}
      {diff.unified_diff !== undefined && diff.unified_diff !== "" && (
        <pre className="review-diff" tabIndex={0} aria-label={messages.label}>
          {diffLines(diff.unified_diff).map((line, index) => (
            <span key={index} data-line={line.kind}>{line.text}{"\n"}</span>
          ))}
        </pre>
      )}
    </>
  )
}
