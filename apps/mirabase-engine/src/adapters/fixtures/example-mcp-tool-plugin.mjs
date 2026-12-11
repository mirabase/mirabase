// A plugin that adds two MCP tools. Load it with MIRABASE_PROVIDER_PLUGINS=/absolute/path/to/this-file.mjs; the tools
// then appear on /mcp after the built-in ones, for callers that hold the capability each tool names.
//
// A tool's run() gets { forward, signal } and nothing else. forward() sends one request to the public /v2 API as the
// caller of the tool, so a tool reaches exactly what the caller's key reaches: the first tool below lists nothing a
// key cannot read, and the second is refused by /v2 for a key that cannot write, whatever the tool declares.

/** @type {import("@mirabase/plugin-api").McpToolPlugin} */
const recentEntries = {
  name: "example.entries.recent",
  title: "List recent entries",
  description: "Lists the titles of the entries of a Space, newest first. Use it to see what a Space holds before you search it.",
  behavior: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
  requiredCapability: "knowledge:read",
  lane: "read",
  inputSchema: {
    type: "object",
    properties: {
      space_id: { type: "string", minLength: 1, maxLength: 128, description: "Space id." },
      limit: { type: "integer", minimum: 1, maximum: 20, description: "How many entries; 10 when absent." },
    },
    required: ["space_id"],
    additionalProperties: false,
  },
  // Optional. With it, clients that read structured results get the body as an object and not only as text.
  outputSchema: { type: "object", properties: { entries: { type: "array" } }, required: ["entries"] },
  async run({ forward }, input) {
    const query = new URLSearchParams({ space_id: String(input.space_id), limit: String(input.limit ?? 10) })
    const listed = await forward({ method: "GET", path: `/v2/entries?${query}` })
    // A refusal of /v2 (403, 404, 429 ...) is returned as it is: the caller sees the same error REST gives.
    if (!listed.ok) return listed
    const entries = Array.isArray(listed.body?.data) ? listed.body.data : []
    return { ok: true, body: { entries: entries.map((entry) => ({ id: entry.id, title: entry.title ?? null })) } }
  },
}

/** @type {import("@mirabase/plugin-api").McpToolPlugin} */
const addNote = {
  name: "example.notes.add",
  title: "Add a note",
  description: "Saves a short Markdown note as a new file under /notes/ in a Space. Fails if a note of that name exists.",
  behavior: { readOnly: false, destructive: false, idempotent: false, openWorld: false },
  requiredCapability: "knowledge:write",
  lane: "write",
  inputSchema: {
    type: "object",
    properties: {
      space_id: { type: "string", minLength: 1, maxLength: 128, description: "Space id." },
      name: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,62}$", description: "File name without extension." },
      text: { type: "string", minLength: 1, maxLength: 20000, description: "Markdown text of the note." },
    },
    required: ["space_id", "name", "text"],
    additionalProperties: false,
  },
  async run({ forward }, input) {
    const path = `/notes/${String(input.name)}.md`
    const written = await forward({
      method: "PUT",
      path: `/v2/spaces/${encodeURIComponent(String(input.space_id))}/files?path=${encodeURIComponent(path)}`,
      body: String(input.text),
      contentType: "text/markdown",
      headers: { "if-none-match": "*" },
    })
    return written.ok ? { ok: true, body: { path } } : written
  },
}

export default {
  name: "example-mcp-tools",
  register(api) {
    api.mcpTool.register(recentEntries)
    api.mcpTool.register(addNote)
  },
}
