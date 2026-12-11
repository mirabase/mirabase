// A Mirabase plugin. Start a self-hosted Mirabase with
//   MIRABASE_PROVIDER_PLUGINS=/absolute/path/to/plugin.mjs
// and it is loaded once at startup. It runs inside the engine process, so treat it like any code you deploy.
//
// It registers two things. Keep what you need and delete the rest:
//   1. an embedding provider, selected with MIRABASE_EMBEDDING=__PLUGIN_NAME__
//   2. an MCP tool, listed on /mcp after the built-in tools
import { createHash } from "node:crypto"

/**
 * 1. A model provider. This one hashes letter trigrams, so it runs without a network or a model; replace `embed` with
 * a call to your model. The other ports (rerank, answer, distill, classify, ocr, asr, webSearch) register the same way.
 *
 * @type {import("@mirabase/plugin-api").ProviderFactory<import("@mirabase/plugin-api").EmbeddingProvider>}
 */
function createEmbedder({ env }) {
  // Read configuration from `env`, not from process.env: the engine hands over the variables it was started with.
  const dimensions = Number(env.__ENV_PREFIX___EMBED_DIM ?? "256")
  if (!Number.isInteger(dimensions) || dimensions < 8 || dimensions > 4096) {
    throw new Error("__ENV_PREFIX___EMBED_DIM must be an integer from 8 to 4096")
  }
  return {
    // Names the vector space. Change it whenever vectors stop being comparable with the ones already stored.
    model: "__PLUGIN_NAME__-v1",
    dimensions,
    async embed(texts, _kind, signal) {
      signal?.throwIfAborted()
      return texts.map((text) => {
        const vector = new Array(dimensions).fill(0)
        const padded = ` ${text.toLowerCase()} `
        for (let index = 0; index + 3 <= padded.length; index += 1) {
          const digest = createHash("sha256").update(padded.slice(index, index + 3)).digest()
          vector[digest.readUInt32BE(0) % dimensions] += 1
        }
        const norm = Math.hypot(...vector) || 1
        return vector.map((value) => value / norm)
      })
    },
  }
}

/**
 * 2. An MCP tool. `run` receives { forward, signal } and nothing else. `forward` sends one request to the public /v2
 * API as the caller of the tool, so the tool can read and change exactly what the caller's key can.
 *
 * @type {import("@mirabase/plugin-api").McpToolPlugin}
 */
const recentEntries = {
  // Dot-separated, lowercase, with a prefix of your own. `mira.` is reserved.
  name: "__TOOL_PREFIX__.entries.recent",
  title: "List recent entries",
  // For the model: what the tool does and when to call it. At most 300 characters; it is resent with every listing.
  description: "Lists the titles of the entries of a Space, newest first. Use it to see what a Space holds before you search it.",
  behavior: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
  // A caller without this capability does not see the tool and cannot call it.
  requiredCapability: "knowledge:read",
  // "write" for a tool that changes anything stored.
  lane: "read",
  // JSON Schema. Arguments are validated against it before `run`.
  inputSchema: {
    type: "object",
    properties: {
      space_id: { type: "string", minLength: 1, maxLength: 128, description: "Space id." },
      limit: { type: "integer", minimum: 1, maximum: 20, description: "How many entries; 10 when absent." },
    },
    required: ["space_id"],
    additionalProperties: false,
  },
  async run({ forward }, input) {
    const query = new URLSearchParams({ space_id: String(input.space_id), limit: String(input.limit ?? 10) })
    const listed = await forward({ method: "GET", path: `/v2/entries?${query}` })
    // A refusal of /v2 is returned as it is: the caller sees the error REST gives.
    if (!listed.ok) return listed
    const entries = Array.isArray(listed.body?.data) ? listed.body.data : []
    return { ok: true, body: { entries: entries.map((entry) => ({ id: entry.id, title: entry.title ?? null })) } }
  },
}

/** @type {import("@mirabase/plugin-api").MirabasePlugin} */
export default {
  name: "__PLUGIN_NAME__",
  register(api) {
    api.embedding.register("__PLUGIN_NAME__", createEmbedder)
    api.mcpTool.register(recentEntries)
  },
}
