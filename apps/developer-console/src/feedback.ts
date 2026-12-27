/**
 * The address of the public form where a person tells us how it went (`.github/ISSUE_TEMPLATE/01-tried.yml`), with its
 * field `setup` filled in. Only what is named here goes into it: the versions and the kind of page, never the address
 * of the page, the server, a Space or a name. Nothing is sent until the person sends the form.
 */
import type { RoutePath } from "./routes.ts"

/** The versions of what serves the console, as far as they are known. */
export type Versions = { readonly engine?: string | undefined; readonly cli?: string | undefined }

const FORM = "https://github.com/mirabase/mirabase/issues/new"
/** A server words its own version: anything that is not one is left out. */
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,39}$/u

export function feedbackUrl(edition: "hosted" | "local", versions: Versions | undefined, route: RoutePath | undefined): string {
  const named = (name: string, version: string | undefined) => (version !== undefined && VERSION.test(version) ? [`${name} ${version}`] : [])
  const setup = [edition === "hosted" ? "Mirabase Cloud console" : "Console", ...named("engine", versions?.engine), ...named("CLI", versions?.cli), ...(route === undefined ? [] : [`page ${route}`])]
  return `${FORM}?${new URLSearchParams({ template: "01-tried.yml", setup: setup.join(", ") }).toString()}`
}
