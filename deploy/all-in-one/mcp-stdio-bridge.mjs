// The engine's MCP server on standard input and output, for clients that start a local process (`start.sh mcp-stdio`).
// It reads one JSON-RPC message per line, posts it to the engine in this container (Streamable HTTP, with the starter's
// key) and writes each reply as one line. It talks to 127.0.0.1 only. Logs go to standard error.
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { createInterface } from "node:readline"

const root = process.env.MIRABASE_STORAGE_ROOT || "/var/lib/mirabase"
const credentials = JSON.parse(await readFile(join(root, "starter", "credentials.json"), "utf8"))
const url = `http://127.0.0.1:${process.env.MIRABASE_PORT || "4010"}${process.env.MIRABASE_MCP_PATH || "/mcp"}`

let session
const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)

async function forward(line) {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })
    return
  }
  const headers = {
    authorization: `Bearer ${credentials.api_key}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  }
  if (session) headers["mcp-session-id"] = session
  try {
    const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(message) })
    session = response.headers.get("mcp-session-id") ?? session
    const text = await response.text()
    if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
      for (const data of text.split("\n").filter((l) => l.startsWith("data:"))) write(JSON.parse(data.slice(5)))
    } else if (text.trim() !== "") {
      const body = JSON.parse(text)
      if (body.jsonrpc) write(body)
      else if (message.id !== undefined) write({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: body?.error?.message ?? `HTTP ${response.status}` } })
    }
  } catch (error) {
    console.error(`mcp-stdio-bridge: ${error instanceof Error ? error.message : String(error)}`)
    if (message.id !== undefined) write({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "the engine did not answer" } })
  }
}

// One message at a time, in order: a reply never overtakes the one before it.
let queue = Promise.resolve()
const lines = createInterface({ input: process.stdin })
lines.on("line", (line) => {
  if (line.trim() !== "") queue = queue.then(() => forward(line))
})
lines.on("close", () => queue.then(() => process.exit(0)))
