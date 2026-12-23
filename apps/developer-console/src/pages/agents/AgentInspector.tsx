/** One agent or API key: what it may do, its requests, its writes, and its credential. */
import type { PageProps } from "../../x/types.ts"
import type { AgentTab } from "./address.ts"
import type { AgentSource, AgentSourcesRead } from "./contract.ts"

export type AgentInspectorProps = PageProps & {
  readonly row: AgentSource
  readonly read: AgentSourcesRead
  readonly tab: AgentTab
  /** Previous (-1) and Next (1) through the list as filtered. */
  readonly onStep?: ((dir: -1 | 1) => void) | undefined
  readonly onClose: () => void
  /** Its access or a key changed: the page reads the rows again. */
  readonly onChanged: () => void
}

export function AgentInspector(_: AgentInspectorProps) {
  return null
}
