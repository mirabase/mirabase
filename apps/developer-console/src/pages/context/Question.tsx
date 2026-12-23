/** The question, its options and Run. Editing it changes the address and sends nothing. */
import type { PageProps } from "../../x/types.ts"
import type { ContextForm } from "./address.ts"

export type QuestionProps = PageProps & {
  readonly form: ContextForm
  readonly onForm: (form: ContextForm) => void
  readonly running: boolean
  readonly onRun: () => void
  readonly onStop: () => void
  /** Takes the focus: a stored run holds no question. */
  readonly focus?: boolean
}

export function Question(_: QuestionProps) {
  return null
}
