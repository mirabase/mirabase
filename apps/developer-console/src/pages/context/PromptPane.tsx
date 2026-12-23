/** Beside the items: the exact text an agent receives (`rendered.text`), and the answer once it is asked for. */
import type { ContextPack } from "../../knowledge-api.ts"

export type PromptPaneProps = {
  readonly pack: ContextPack
  readonly marked: string | undefined
}

export function PromptPane(_: PromptPaneProps) {
  return null
}
