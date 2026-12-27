/** Which of the two jobs of a model the stand-in does. Each role can have an endpoint of its own (`LLM_ANSWER_*`, `LLM_DISTILL_*`). */
export type StandInRoles = { readonly answers: boolean; readonly memories: boolean }

/**
 * What a person must know before trusting what the starter says, when a model of it is the stand-in; empty when none is.
 * The banner of `serve` is in the container log, which `docker compose up -d` never shows, so `env` and `demo` say it too.
 */
export function standInNotice({ answers, memories }: StandInRoles): readonly string[] {
  if (!answers && !memories) return []
  const what = answers && memories
    ? [
      "This engine runs the stand-in model (examples/stub-model), which is NOT a language model:",
      "an answer is the best-matching sentence quoted back, and a memory is a sentence copied from the file.",
    ]
    : [
      `This engine uses the stand-in model (examples/stub-model) for ${answers ? "answers" : "memories"}. It is NOT a language model:`,
      answers ? "each answer is the best-matching sentence quoted back." : "each memory is a sentence copied from the file.",
    ]
  return [
    ...what,
    "Versions, diffs, search, citations and provenance are real. Before you import your own files, choose a real",
    "model (a provider key, or a model on this machine): ./scripts/setup-models.sh",
    "(Windows without WSL: docs/configuration.md#windows-without-wsl)",
  ]
}
