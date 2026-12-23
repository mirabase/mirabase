/** `run=<trace>`: what is stored of requests already made. Reads their traces and runs nothing. */
import type { PageProps } from "../../x/types.ts"

export type StoredRunProps = PageProps & {
  /** One trace, or up to three of one question. */
  readonly traces: readonly string[]
}

export function StoredRun(_: StoredRunProps) {
  return null
}
