/** `Access` on the Overview tab: what may be changed depends on the kind of the row (`AgentSource.kind`). */
import type { AgentInspectorProps } from "./AgentInspector.tsx"

export type AccessBlockProps = Pick<AgentInspectorProps, "api" | "session" | "row" | "read" | "onChanged">

export function AccessBlock(_: AccessBlockProps) {
  return null
}
