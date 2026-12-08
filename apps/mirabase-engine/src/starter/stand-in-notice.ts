/**
 * What a person must know before trusting what the starter says, when its model is the stand-in. The banner of `serve`
 * is in the container log, which `docker compose up -d` never shows, so `env` and `demo` say it too.
 */
export const STAND_IN_NOTICE: readonly string[] = [
  "This engine runs the stand-in model (examples/stub-model), which is NOT a language model:",
  "an answer is the best-matching sentence quoted back, and a memory is a sentence copied from the file.",
  "Versions, diffs, search, citations and provenance are real. Before you import your own files, choose a real",
  "model (a provider key, or a model on this machine): ./scripts/setup-models.sh",
  "(Windows without WSL: docs/configuration.md#windows-without-wsl)",
]
