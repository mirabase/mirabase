/** One variable per key, the same in every command, prompt and snippet of a panel. No function here takes a key. */

/** For setup instructions that do not say which key they are for. */
export const DEFAULT_KEY_VARIABLE = "MIRABASE_AGENT_AUTH"

/**
 * `MIRABASE_AUTH_` and the key's id, so a second agent's key does not replace the first one's. The id follows `AUTH_`
 * because Cursor does not pass on a variable whose name ends in `_KEY`, `_TOKEN` or `_SECRET`.
 */
export function keyVariable(keyId: string | undefined): string {
  const part = (keyId ?? "").replace(/^key_/u, "").toUpperCase().replace(/[^A-Z0-9]+/gu, "_").replace(/^_+|_+$/gu, "")
  return part === "" ? DEFAULT_KEY_VARIABLE : `MIRABASE_AUTH_${part}`
}

/**
 * Asks for the key without showing it (Bash and Zsh). It exports the key only when it starts with `mb_`, and clears the
 * variable otherwise. One line, so `read` waits for the person and does not take the next pasted line.
 */
export function readKeyCommand(variable: string): string {
  return `printf 'Mirabase API key: ' && read -rs ${variable} && printf '\\n' && case "$${variable}" in mb_?*) export ${variable} && echo 'Key set.' ;; *) unset ${variable}; echo 'Key not set. It must start with mb_.' >&2; false ;; esac`
}
