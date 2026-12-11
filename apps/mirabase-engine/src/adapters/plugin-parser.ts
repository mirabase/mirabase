import { noRecallableDocument, normalizeDocumentText, type FilePayload, type ParsedDocument } from "@mirabase/document-parsing"

import { PermanentProcessingError } from "../processing-contracts/permanent.js"
import { assertWithinContentLimit } from "./parsers.js"
import { fileParserRegistry, type PluginParserCall } from "./registry/file-parsers.js"
import { loadPluginFiles } from "./registry/plugins.js"

/**
 * Runs a plugin's file parser (`registry/file-parsers.ts`). This is a parser like the built-in ones: it is called
 * only from the extraction worker (`extraction-tasks.ts`), so plugin code that loops or allocates without bound is
 * stopped by the worker's time and memory budget, and `extraction-isolation.test.ts` keeps it out of the pipeline's
 * own thread.
 *
 * The worker thread has its own module instances, so the plugin files are loaded here first (once per thread). A
 * parser that was registered in memory (`registerProviderPlugin`) does not exist in the worker: the parse fails with
 * a message that says so, rather than reading the file as plain text.
 */
export async function runPluginParser(file: FilePayload, call: PluginParserCall): Promise<ParsedDocument> {
  await loadPluginFiles(call.files)
  const registered = fileParserRegistry.get(call.parser)
  if (registered === undefined) {
    throw new PermanentProcessingError(
      `parser_plugin_failed: parser "${call.parser}" is not available in the extraction worker; `
        + "a file parser must be registered by a plugin file listed in MIRABASE_PROVIDER_PLUGINS",
    )
  }
  let output: unknown
  try {
    output = await registered.parser.parse(file)
  } catch (error) {
    // Deterministic for the same bytes, so permanent. The plugin's message may quote the file: only its first line
    // and a bounded length are kept.
    const detail = (error instanceof Error ? error.message : String(error)).split("\n")[0]?.slice(0, 300) ?? ""
    throw new PermanentProcessingError(`parser_plugin_failed: parser "${call.parser}" threw${detail === "" ? "" : `: ${detail}`}`)
  }
  return pluginDocument(call.parser, file, output)
}

export const META_MAX_BYTES = 64 * 1024
const TITLE_MAX_CHARS = 512

function invalid(id: string, what: string): PermanentProcessingError {
  return new PermanentProcessingError(`parser_plugin_failed: parser "${id}" ${what}`)
}

/**
 * Checks what a plugin parser returned and makes the document the pipeline stores. The plugin decides the text, the
 * format, the title and one metadata object; every other key of `documents.meta` is the engine's (`modality`,
 * `outcome`, `table`, `outline`, …), so the plugin's metadata is kept apart under `parser_meta` and the engine records
 * which parser produced the document.
 */
export function pluginDocument(id: string, file: FilePayload, output: unknown): ParsedDocument {
  if (typeof output !== "object" || output === null) throw invalid(id, "must return an object { content, … }")
  const { content, format, title, meta, noRecallableContent } = output as Readonly<Record<string, unknown>>
  if (typeof content !== "string") throw invalid(id, "must return content as a string")
  if (format !== undefined && format !== "text" && format !== "markdown") throw invalid(id, 'returned a format other than "text" or "markdown"')
  if (title !== undefined && typeof title !== "string") throw invalid(id, "returned a title that is not a string")
  if (noRecallableContent !== undefined && typeof noRecallableContent !== "string") throw invalid(id, "returned a noRecallableContent that is not a string")
  let parserMeta: Record<string, unknown> | undefined
  if (meta !== undefined) {
    if (typeof meta !== "object" || meta === null || Array.isArray(meta)) throw invalid(id, "returned a meta that is not a plain object")
    let json: string | undefined
    try { json = JSON.stringify(meta) } catch { json = undefined }
    if (json === undefined) throw invalid(id, "returned a meta that is not JSON data")
    if (Buffer.byteLength(json) > META_MAX_BYTES) throw invalid(id, `returned ${String(Buffer.byteLength(json))} bytes of meta, over the ${String(META_MAX_BYTES)}-byte limit`)
    // A copy through JSON: what is stored is exactly plain data, whatever getters or prototypes the object had.
    parserMeta = JSON.parse(json) as Record<string, unknown>
  }
  assertWithinContentLimit(file, content, `plugin:${id}`)
  const text = normalizeDocumentText(content)
  const provenance = { parser: `plugin:${id}`, ...(parserMeta === undefined ? {} : { parser_meta: parserMeta }) }
  if (text === "") {
    const reason = typeof noRecallableContent === "string" && noRecallableContent.trim() !== ""
      ? noRecallableContent.trim().slice(0, 300)
      : `parser "${id}" found no text in the file`
    const empty = noRecallableDocument(file, "text", [reason])
    return { ...empty, meta: { ...empty.meta, ...provenance } }
  }
  const cleanTitle = typeof title === "string" ? title.replace(/\s+/gu, " ").trim().slice(0, TITLE_MAX_CHARS) : ""
  return {
    content: text,
    format: format ?? "text",
    meta: { filename: file.filename, modality: "text", ...provenance },
    ...(cleanTitle === "" ? {} : { title: cleanTitle }),
  }
}
