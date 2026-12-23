/**
 * "Connect agent": the prompt to hand to an agent, the clients, the access, and the steps of the chosen one, ending in
 * the line that waits for the first request. Shared by both editions; each says what it offers (`ConnectPanelOptions`).
 */
import { useStrings } from "../../i18n.ts"
import { CONNECT_STRINGS } from "./connect.strings.ts"
import type { ConnectPanelOptions, ConnectPanelProps } from "./contract.ts"
import "./connect.css"

export function ConnectPanel({ start }: ConnectPanelProps & ConnectPanelOptions) {
  const s = useStrings(CONNECT_STRINGS)
  return <section className="x-con-panel" aria-label={s("title")} data-start={start} />
}
