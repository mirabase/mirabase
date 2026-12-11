import type { FilePayload } from "@mirabase/document-parsing"

import { PROVIDER_ID_PATTERN, ProviderRegistrationError } from "./registry.js"

/**
 * File parser plugins: a self-hosted deployment teaches the engine a file type it does not read, without changing the
 * engine. A plugin registers a parser for file name extensions and media types (`api.parser.register` in `plugins.ts`);
 * a file that matches is classified as text (`classifyFile` in `adapters/parsers.ts`) and parsed by the plugin instead
 * of the built-in text parser (`adapters/plugin-parser.ts`).
 *
 * Three rules a plugin cannot talk its way past:
 *
 * - **A plugin parser runs only in the extraction worker** (`extraction-pool.ts`), under the same wall-clock and memory
 *   budget as the built-in parsers. The plugin file is loaded a second time inside each worker thread, so the parser
 *   must be a pure function of the file: it shares no state with the main thread.
 * - **Built-in formats are not replaceable.** An extension or media type a built-in parser recognizes is refused at
 *   registration (`builtInFormatOf` in `adapters/parsers.ts`), as a built-in provider name is; and a file whose name
 *   has a built-in extension is never matched through its declared media type (`pluginParserFor` there), so a caller
 *   cannot send a PDF to a plugin by mislabelling it. "Built-in format" means a format a built-in parser gives
 *   structure to or lists by name; names the engine reads as plain text only by default (`.json`, `.py`, `.log`)
 *   are free to claim.
 * - **The output is checked** (`pluginDocument` in `adapters/plugin-parser.ts`): text and a few plain fields. A plugin cannot
 *   set the engine's own metadata keys; its metadata is stored under `parser_meta`.
 *
 * Unlike the model ports this is not a factory: the claims must be known before any engine is assembled (uploads are
 * classified from the name alone), and the parser runs in another thread than the one that read the environment.
 */
export type FileParser = {
  /** File name extensions, lowercase with the leading dot (`".ics"`). At least one extension or media type. */
  readonly extensions?: readonly string[]
  /** Media types, lowercase, without parameters (`"text/calendar"`). Wildcards and generic types are refused. */
  readonly mediaTypes?: readonly string[]
  /**
   * Turns the file into text. Runs in the extraction worker thread. Throwing fails the version permanently with
   * `parser_plugin_failed`: the same bytes give the same result on a retry.
   */
  parse(file: FilePayload): FileParserOutput | Promise<FileParserOutput>
}

export type FileParserOutput = {
  /** The searchable text. Empty (after trimming) means the file has nothing to recall, which is not a failure. */
  readonly content: string
  /** Defaults to `"text"`. */
  readonly format?: "text" | "markdown"
  readonly title?: string
  /** Plain JSON data about the file, at most 64 KiB; stored as `documents.meta.parser_meta`. */
  readonly meta?: Readonly<Record<string, unknown>>
  /** Why there is no text, when `content` is empty. */
  readonly noRecallableContent?: string
}

export type FileParserMatch = { readonly id: string; readonly parser: FileParser }

/** `.ics`, `.org`; `.tar.gz` is not one extension: only the last dot counts when a file name is matched. */
export const PARSER_EXTENSION_PATTERN = /^\.[a-z0-9][a-z0-9_+-]{0,15}$/u
export const PARSER_MEDIA_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/u

/** Types that say nothing about the content: claiming one would take every upload that omits its type. */
export const GENERIC_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "application/octet-stream", "binary/octet-stream", "application/unknown", "application/binary",
])

type Registration = FileParserMatch & { readonly origin: string }

export class FileParserRegistry {
  readonly #byId = new Map<string, Registration>()
  readonly #byExtension = new Map<string, Registration>()
  readonly #byMediaType = new Map<string, Registration>()

  /** `origin` is the name of the registering plugin, used to identify it in errors. */
  register(id: string, parser: FileParser, origin: string): void {
    if (!PROVIDER_ID_PATTERN.test(id)) {
      throw new ProviderRegistrationError(`${origin}: parser id "${id}" is invalid; use 1 to 64 of a-z, 0-9, '-', '_', starting with a letter`)
    }
    const existing = this.#byId.get(id)
    if (existing !== undefined) throw new ProviderRegistrationError(`${origin}: parser id "${id}" is already registered by ${existing.origin}`)
    if (typeof parser !== "object" || parser === null || typeof parser.parse !== "function") {
      throw new ProviderRegistrationError(`${origin}: parser "${id}" needs a parse(file) function`)
    }
    const extensions = claims(parser.extensions, `${origin}: parser "${id}" extensions`)
    const mediaTypes = claims(parser.mediaTypes, `${origin}: parser "${id}" mediaTypes`)
    if (extensions.length + mediaTypes.length === 0) {
      throw new ProviderRegistrationError(`${origin}: parser "${id}" must claim at least one extension or media type`)
    }
    for (const extension of extensions) {
      if (!PARSER_EXTENSION_PATTERN.test(extension)) {
        throw new ProviderRegistrationError(`${origin}: parser "${id}" extension "${extension}" is invalid; write it lowercase with the leading dot, such as ".ics"`)
      }
      const taken = this.#byExtension.get(extension)
      if (taken !== undefined) throw new ProviderRegistrationError(`${origin}: extension "${extension}" is already claimed by parser "${taken.id}" of ${taken.origin}`)
    }
    for (const mediaType of mediaTypes) {
      if (!PARSER_MEDIA_TYPE_PATTERN.test(mediaType) || GENERIC_MEDIA_TYPES.has(mediaType)) {
        throw new ProviderRegistrationError(`${origin}: parser "${id}" media type "${mediaType}" is invalid; write a specific lowercase type without parameters, such as "text/calendar"`)
      }
      const taken = this.#byMediaType.get(mediaType)
      if (taken !== undefined) throw new ProviderRegistrationError(`${origin}: media type "${mediaType}" is already claimed by parser "${taken.id}" of ${taken.origin}`)
    }
    const registration: Registration = { id, parser, origin }
    this.#byId.set(id, registration)
    for (const extension of extensions) this.#byExtension.set(extension, registration)
    for (const mediaType of mediaTypes) this.#byMediaType.set(mediaType, registration)
  }

  /** No parser is registered: the callers on hot paths (`classifyFile`) return before computing anything. */
  get empty(): boolean {
    return this.#byId.size === 0
  }

  get(id: string): FileParserMatch | undefined {
    return this.#byId.get(id)
  }

  /** `extension` is lowercase with the leading dot. */
  byExtension(extension: string): FileParserMatch | undefined {
    return this.#byExtension.get(extension)
  }

  /** `mediaType` is lowercase, without parameters. */
  byMediaType(mediaType: string): FileParserMatch | undefined {
    return this.#byMediaType.get(mediaType)
  }

  // Which parser claims a given file is not asked here: `pluginParserFor` in `adapters/parsers.ts` decides, because a
  // media type claim must give way to a built-in extension, and which extensions are built in is the parsers' knowledge.

  ids(): readonly string[] {
    return [...this.#byId.keys()].sort()
  }

  /** For tests only: removes all registered parsers. */
  clear(): void {
    this.#byId.clear()
    this.#byExtension.clear()
    this.#byMediaType.clear()
  }
}

function claims(value: unknown, what: string): readonly string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new ProviderRegistrationError(`${what} must be an array of strings`)
  const list = value as readonly string[]
  if (new Set(list).size !== list.length) throw new ProviderRegistrationError(`${what} lists a value twice`)
  return list
}

/** Per process, like the provider registries. The extraction worker threads have their own, loaded from the same files. */
export const fileParserRegistry = new FileParserRegistry()

/**
 * The plugin files this thread has loaded, in load order (`plugins.ts` adds to it). `extraction.ts` sends the list
 * along with a file a plugin parser claims, so the worker thread can load the same files before it parses.
 */
const loadedFiles: string[] = []

export function noteLoadedPluginFile(path: string): void {
  if (!loadedFiles.includes(path)) loadedFiles.push(path)
}

export function loadedPluginFiles(): readonly string[] {
  return [...loadedFiles]
}

/** For tests only (`forgetLoadedPluginsForTest`). */
export function forgetLoadedPluginFiles(): void {
  loadedFiles.length = 0
}

/** What `extraction.ts` sends to the worker for a file a plugin claims: which parser, and the files that define it. */
export type PluginParserCall = { readonly parser: string; readonly files: readonly string[] }
