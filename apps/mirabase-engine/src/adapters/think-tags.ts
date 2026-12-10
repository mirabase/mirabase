/**
 * Drops a leading `<think>…</think>` block from a reply as it streams.
 *
 * Reasoning models served by a local model server often put their reasoning in the reply text itself, between these
 * tags, instead of in a separate field: LM Studio does unless its "separate reasoning_content" setting is on, and so
 * do llama.cpp and vLLM without a reasoning parser. Left in, the reasoning is shown to the user as the start of an
 * answer, and a memory extraction fails to parse, because the reasoning usually mentions braces before the JSON object
 * begins.
 *
 * Only a block that opens the reply is dropped (after optional whitespace). `<think>` later in the text is content:
 * a user's file may well discuss the tag. The whitespace that follows the closing tag goes with it. Text after an
 * opening tag is held back until the block closes. When it never closes, nothing shows that it was reasoning (a model
 * may open its answer with the tag and never close it), so the whole text is emitted as it arrived when the stream
 * ends, and nothing counts as dropped.
 */
const OPEN = "<think>"
const CLOSE = "</think>"

export type ThinkTagFilter = {
  readonly push: (chunk: string) => void
  /** Call once when the stream ends: text held back while the opening was undecided is emitted. */
  readonly end: () => void
  /** Characters dropped so far, tags included. */
  readonly dropped: () => number
}

export function createThinkTagFilter(emit: (text: string) => void): ThinkTagFilter {
  let state: "start" | "thinking" | "after" | "passing" = "start"
  let held = ""
  // While thinking: the text up to and including the opening tag, and where in `held` the search for the closing tag
  // goes on. Both are kept so that an unclosed block can be emitted unchanged.
  let opening = ""
  let searched = 0
  let dropped = 0
  const push = (chunk: string): void => {
    if (chunk === "") return
    if (state === "passing") {
      emit(chunk)
      return
    }
    held += chunk
    if (state === "start") {
      const text = held.trimStart()
      if (text.startsWith(OPEN)) {
        opening = held.slice(0, held.length - text.length + OPEN.length)
        held = text.slice(OPEN.length)
        state = "thinking"
      } else if (OPEN.startsWith(text)) {
        // Whitespace, or the first characters of the tag: not decided yet.
        return
      } else {
        const whole = held
        held = ""
        state = "passing"
        emit(whole)
        return
      }
    }
    if (state === "thinking") {
      const close = held.indexOf(CLOSE, searched)
      if (close < 0) {
        // The closing tag may be split across two chunks: the next search starts where it could begin.
        searched = Math.max(0, held.length - (CLOSE.length - 1))
        return
      }
      dropped += opening.length + close + CLOSE.length
      held = held.slice(close + CLOSE.length)
      opening = ""
      state = "after"
    }
    // state === "after": the blank lines between the reasoning and the reply.
    const rest = held.trimStart()
    dropped += held.length - rest.length
    held = ""
    if (rest === "") return
    state = "passing"
    emit(rest)
  }
  return {
    push,
    end() {
      // An opening that was never decided, or a block that never closed: the text as it arrived.
      if ((state === "start" || state === "thinking") && opening + held !== "") emit(opening + held)
      opening = ""
      held = ""
      state = "passing"
    },
    dropped: () => dropped,
  }
}
