/** The Credential tab: prefix, dates, limits, and for a key Show, Rotate, Replace and Issue restricted key. */
import type { AgentInspectorProps } from "./AgentInspector.tsx"

export type CredentialTabProps = Pick<AgentInspectorProps, "api" | "session" | "row" | "read" | "onChanged">

export function CredentialTab(_: CredentialTabProps) {
  return null
}
