/**
 * What the console calls a principal (a person or an agent on a self-hosted engine): its own name (`display_name`),
 * and without one the name its newest API key was given ("Lin's laptop"); a principal with neither has none, and the caller writes "Unnamed person" or "Unnamed agent". The id is never the visible name: pages keep it in a
 * `title` and behind a copy button.
 */
export type NamedKey = { readonly principal_id: string; readonly name: string; readonly created_at: string; readonly revoked_at?: string | undefined }

/**
 * A key's name as it is drawn. Keys the console issued for agents before 2026-12-24 carry signs in their names
 * ("Agent \u00b7 cursor \u00b7 2026-12-18"): they are drawn as new ones are named ("Agent: cursor 2026-12-18"). A name
 * a person wrote stays as it is.
 */
export function plainKeyName<T extends string | undefined>(name: T): T {
  return (name?.startsWith("Agent \u00b7 ") === true ? `Agent: ${name.slice(8).replaceAll(" \u00b7 ", " ")}` : name) as T
}

/** The principal's own name; without one, that of its newest live key; with none live, of its newest key; with no key, undefined. */
export function principalName(principalId: string, keys: readonly NamedKey[], displayName?: string | null): string | undefined {
  const own = displayName?.trim() ?? ""
  if (own !== "") return plainKeyName(own)
  let newest: NamedKey | undefined
  for (const key of keys) {
    if (key.principal_id !== principalId || key.name.trim() === "") continue
    const live = key.revoked_at === undefined
    const newestLive = newest !== undefined && newest.revoked_at === undefined
    if (newest === undefined || (live && !newestLive) || (live === newestLive && key.created_at > newest.created_at)) newest = key
  }
  return plainKeyName(newest?.name.trim())
}
