/** "New API key": the form, then the key once with its first call. Also replaces a key, or starts from one. */
import { useStrings } from "../../i18n.ts"
import { CONNECT_STRINGS } from "./connect.strings.ts"
import type { NewKeyProps } from "./contract.ts"
import "./connect.css"

export function NewKey({ replace, from }: NewKeyProps) {
  const s = useStrings(CONNECT_STRINGS)
  return <section className="x-con-panel" aria-label={s("newKey.title")} data-replace={replace} data-from={from} />
}
