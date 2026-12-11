import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { CHUNKER_VERSION } from "@mirabase/chunking"
import { PARSER_VERSION } from "@mirabase/document-parsing"
import { LOCATOR_VERSION } from "@mirabase/evidence"
import { TOKENIZER_VERSION } from "@mirabase/lexical"
import { expect, test } from "vitest"

import { hashFingerprintValue } from "./fingerprint-hash.js"
import {
  indexPipelineComponents,
  processorIdentity,
  processorVersion,
  REGISTERED_STAGES,
  registeredStageOf,
} from "./processor-registry.js"

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..")

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((item) => {
    const path = join(directory, item.name)
    if (item.isDirectory()) return sourceFiles(path)
    return item.name.endsWith(".ts") && !item.name.endsWith(".test.ts") && !item.name.endsWith(".d.ts") ? [path] : []
  })
}

/**
 * Writers of `processing_runs` that are not processors of the registry: they copy, import or backfill output that a
 * registered processor made earlier, so a version of their own says nothing about the output. Adding a writer here
 * needs a reason; a new processing stage goes through `processorIdentity` instead.
 */
const UNREGISTERED_WRITERS: Readonly<Record<string, string>> = {
  "mirabase-generated-sources": "records generated sources; no processing output",
  "mirabase-legacy-backfill": "backfills lineage for rows that predate it",
  "mirabase-lifecycle-import": "imports a canonical export",
  "mirabase-space-fork": "copies a Space's processed rows",
  "mirabase-reprocess-cache": "copies a cached parse; the copied run keeps its parser version in its fingerprint",
}

test("every stage has a name, a version and a component table whose hash is the config hash", () => {
  for (const stage of REGISTERED_STAGES) {
    const identity = processorIdentity(stage, { model: "embed-x", dimensions: 1024 })
    expect(identity.version).toBe(processorVersion(stage))
    expect(identity.components).toBeDefined()
    expect(identity.configHash).toBe(hashFingerprintValue(identity.components))
    expect(registeredStageOf(identity.name)).toBe(stage)
  }
  expect(registeredStageOf("mirabase-space-fork")).toBeUndefined()
})

test("the registry reads the package versions, so a package bump changes the lineage and the index cache key", () => {
  expect(processorIdentity("normalize").components).toEqual({ parser: PARSER_VERSION })
  expect(indexPipelineComponents()).toMatchObject({ chunker: CHUNKER_VERSION, tokenizer: TOKENIZER_VERSION, locator: LOCATOR_VERSION })
  const index = processorIdentity("index", { model: "embed-x", dimensions: 1024 })
  expect(index).toMatchObject({ name: "mirabase-embedder", modelId: "embed-x" })
  expect(index.components).toMatchObject({ dimensions: 1024 })
  // The model is not a component: two embedders of the same shape share the contract, and `model_id` tells them apart.
  expect(processorIdentity("index", { model: "embed-y", dimensions: 1024 }).configHash).toBe(index.configHash)
  expect(processorIdentity("index", { model: "embed-x", dimensions: 512 }).configHash).not.toBe(index.configHash)
  expect(processorIdentity("publish")).not.toHaveProperty("modelId")
})

test("no literal processor identity at a lineage call site: registered names go through the registry", () => {
  const registered = new Set(REGISTERED_STAGES.map((stage) => processorIdentity(stage).name))
  const literal = /processor:\s*\{\s*name:\s*"([^"]+)"/gu
  const found: string[] = []
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, "utf8")
    for (const match of text.matchAll(literal)) {
      const name = match[1] ?? ""
      const where = relative(SRC, file)
      if (registered.has(name)) found.push(`${where}: ${name} is a registered processor; use processorIdentity`)
      else if (!(name in UNREGISTERED_WRITERS)) found.push(`${where}: ${name} is neither registered nor listed`)
    }
  }
  expect(found).toEqual([])
})
