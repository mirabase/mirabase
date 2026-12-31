/**
 * Which API keys reach a Space, for the counts beside the pages of that Space (the sidebar, Home). A key reaches it
 * when its own list of Spaces, if it has one, names the Space and whoever it acts as is a member there, as on the
 * Agents page. Where the members cannot be read, the key's own list decides alone.
 */
import { createAccessApi } from "./access-api.ts"
import type { Api, ApiKey } from "./api.ts"

/** `T` is a key as the API lists it: `principal_id` is there, though the general type does not name it. */
export async function splitKeys<T extends Pick<ApiKey, "allowed_space_ids">>(
  api: Pick<Api, "baseUrl" | "fetch">, spaceId: string, keys: readonly T[],
): Promise<{ readonly here: readonly T[]; readonly elsewhere: readonly T[] }> {
  const named = (key: T): boolean => key.allowed_space_ids?.includes(spaceId) !== false
  if (!keys.some(named)) return { here: [], elsewhere: keys }
  const members = await createAccessApi(api).members(spaceId).then((page) => (page.truncated ? undefined : new Set(page.items.map((member) => member.principal_id))), () => undefined)
  const reaches = (key: T): boolean => {
    const holder = (key as { readonly principal_id?: string }).principal_id
    return named(key) && (members === undefined || holder === undefined || members.has(holder))
  }
  const here = keys.filter(reaches)
  return { here, elsewhere: keys.filter((key) => !here.includes(key)) }
}
