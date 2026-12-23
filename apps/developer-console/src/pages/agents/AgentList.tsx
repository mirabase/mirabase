/** The rows of the Agents page in their groups, with the filter bar above them. */
import type { PageProps } from "../../x/types.ts"
import type { AgentFilters } from "./address.ts"
import type { AgentSource, AgentSourcesRead } from "./contract.ts"

export type AgentListProps = PageProps & {
  readonly read: AgentSourcesRead
  readonly filters: AgentFilters
  /** The row open in the inspector. */
  readonly openRow: AgentSource | undefined
  readonly onChanged: () => void
}

export function AgentList(_: AgentListProps) {
  return null
}
