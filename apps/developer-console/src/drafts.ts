/**
 * What a person typed and has not saved, kept so that nothing takes it away: a refused save, a lost connection, a reload
 * of the tab, a sign-in in between. Four forms keep theirs here: a correction, a new memory, a note, the text editor.
 *
 * Kept in `sessionStorage`, so for this tab only and never in `localStorage`; each draft belongs to one signed-in
 * principal, one Space and one record. It goes when the text is saved, when the person discards it, at sign-out
 * (`clearDrafts`) and when somebody else signs in (`bindDrafts`). Drafts are never logged and never sent anywhere.
 */
export type Draft = {
  readonly text: string
  /** What the text was typed over: the memory's text, the `ETag` of the file. It says whether that changed meanwhile. */
  readonly base?: string
  /** The rest of the form: the kind of a memory, the name of a new file. */
  readonly extra?: string
}
export type DraftKind = "correct" | "memory" | "note" | "file" | "newFile"

export const DRAFT_PREFIX = "mirabase-console-draft"

let owner = ""

function tabStorage(): Storage | undefined {
  try {
    return typeof sessionStorage === "undefined" ? undefined : sessionStorage
  } catch {
    return undefined
  }
}

function drop(keep: (key: string) => boolean): void {
  const store = tabStorage()
  try {
    const names = Array.from({ length: store?.length ?? 0 }, (_, at) => store?.key(at) ?? "")
    for (const name of names) if (name.startsWith(`${DRAFT_PREFIX}:`) && !keep(name)) store?.removeItem(name)
  } catch { /* A storage that cannot be read holds nothing to remove. */ }
}

const prefixOf = (account: string): string => `${DRAFT_PREFIX}:${encodeURIComponent(account)}:`

/** Ties the drafts to the signed-in principal. Those of anybody else leave the tab at once. */
export function bindDrafts(account: string): void {
  if (account === "" || account === owner) return
  owner = account
  drop((name) => name.startsWith(prefixOf(account)))
}

/** Sign-out: no text of the account stays in this tab, and a form that is still drawn keeps nothing more. */
export function clearDrafts(): void {
  owner = ""
  drop(() => false)
}

/** Whether the signed-in principal has text in this tab that is not saved. */
export function hasDrafts(): boolean {
  if (owner === "") return false
  try {
    const store = tabStorage()
    return Array.from({ length: store?.length ?? 0 }, (_, at) => store?.key(at) ?? "").some((name) => name.startsWith(prefixOf(owner)))
  } catch {
    return false
  }
}

/** The name of one draft; without a Space or a signed-in principal there is none, and nothing is kept. */
function nameOf(kind: DraftKind, spaceId: string | undefined, id: string): string | undefined {
  return owner === "" || spaceId === undefined || spaceId === "" ? undefined : `${prefixOf(owner)}${[spaceId, kind, id].map(encodeURIComponent).join(":")}`
}

export function readDraft(kind: DraftKind, spaceId: string | undefined, id = ""): Draft | undefined {
  const name = nameOf(kind, spaceId, id)
  if (name === undefined) return undefined
  try {
    const found: unknown = JSON.parse(tabStorage()?.getItem(name) ?? "null")
    if (typeof found !== "object" || found === null || typeof (found as Draft).text !== "string") return undefined
    const { text, base, extra } = found as Draft
    return { text, ...(typeof base === "string" ? { base } : {}), ...(typeof extra === "string" ? { extra } : {}) }
  } catch {
    return undefined
  }
}

/** Keeps a draft in place of the one before. False when the browser has no room for it: the open form still holds it. */
export function writeDraft(kind: DraftKind, spaceId: string | undefined, id: string, draft: Draft): boolean {
  const name = nameOf(kind, spaceId, id)
  if (name === undefined) return false
  try {
    const store = tabStorage()
    if (store === undefined) return false
    store.setItem(name, JSON.stringify(draft))
    return true
  } catch {
    // An older, shorter text must not come back in the place of the one that did not fit.
    dropDraft(kind, spaceId, id)
    return false
  }
}

export function dropDraft(kind: DraftKind, spaceId: string | undefined, id = ""): void {
  const name = nameOf(kind, spaceId, id)
  try { if (name !== undefined) tabStorage()?.removeItem(name) } catch { /* Nothing was kept. */ }
}
