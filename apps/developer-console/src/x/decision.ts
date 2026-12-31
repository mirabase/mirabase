/**
 * What a place says of a decision made here. While the call is held or on its way it says that it is being made
 * (`Confirming`); `Confirmed` only once the server has answered.
 */
import type { MessageKey } from "../i18n.ts"
import type { Settled } from "../shell/held.ts"

const MAKING = { confirm: "x.status.confirming", reject: "x.status.rejecting", correct: "x.status.correcting" } as const satisfies Readonly<Record<string, MessageKey>>
const MADE = { confirm: "x.status.confirmed", reject: "status.rejected", correct: "x.status.corrected" } as const satisfies Readonly<Record<string, MessageKey>>

export type Decision = keyof typeof MADE

/** The words of a decision; `undefined` for one that failed, or a verb that is not a decision. */
export function decisionWord(settled: Pick<Settled, "verb" | "state"> | undefined): MessageKey | undefined {
  if (settled === undefined || settled.state === "failed") return undefined
  const words: Readonly<Partial<Record<string, MessageKey>>> = settled.state === "sent" ? MADE : MAKING
  return settled.verb === undefined ? undefined : words[settled.verb]
}
