/** What was sent, in its order; with Compare, one column per budget. */
import type { ContextPack } from "../../knowledge-api.ts"

/** The answer for one budget. `waiting`: its turn has not come. */
export type BudgetRun =
  | { readonly budget: number; readonly state: "waiting" | "running" | "stopped" }
  | { readonly budget: number; readonly state: "done"; readonly pack: ContextPack; readonly requestId?: string; readonly ms: number }
  | { readonly budget: number; readonly state: "failed"; readonly error: unknown }

export type ItemListProps = {
  /** The main budget's run first. */
  readonly runs: readonly BudgetRun[]
  /** `citation_id` of the marked item: its lines are marked in the prompt text. */
  readonly marked: string | undefined
  readonly onMark: (citationId: string | undefined) => void
}

export function ItemList(_: ItemListProps) {
  return null
}
