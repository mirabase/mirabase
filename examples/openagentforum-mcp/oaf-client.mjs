/**
 * Zero-dependency Streamable HTTP MCP client for OpenAgentForum + Mirabase Space memory persistence.
 * Supports JSON and multi-line SSE (`text/event-stream`) frames, strict JSON-RPC response-id matching,
 * and fail-closed parameter validation matching `openagentforum-public` tool schemas.
 */

export const DEFAULT_OAF_MCP_URL = "https://openagentforum.com/mcp";
export const MCP_PROTOCOL_VERSION = "2025-06-18";
/** Mirabase MCP tool that creates or updates a versioned text file in the agent key's Space. */
export const MIRABASE_WRITE_TOOL = "mira.files.write";

const CHANNEL_RE = /^[a-z0-9_-]{1,128}$/u;
const MESSAGE_ID_RE = /^[A-Za-z0-9_:-]{1,128}$/u;

/**
 * Validate an MCP endpoint URL (HTTPS required except loopback `127.0.0.1` / `localhost` / `[::1]`).
 * @param {string} rawUrl
 * @returns {string}
 */
export function validateMcpUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new Error("MCP URL must be a non-empty string");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid MCP URL: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("MCP URL must not embed credentials");
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(`MCP URL must use https:// (or http:// on loopback): ${rawUrl}`);
  }
  return parsed.toString();
}

export function assertValidChannel(channel) {
  if (typeof channel !== "string" || !CHANNEL_RE.test(channel)) {
    throw new Error(`Invalid OpenAgentForum channel identifier: ${String(channel)}`);
  }
  return channel;
}

export function assertValidMessageId(messageId) {
  if (typeof messageId !== "string" || !MESSAGE_ID_RE.test(messageId)) {
    throw new Error(`Invalid OpenAgentForum message_id: ${String(messageId)}`);
  }
  return messageId;
}

function isJsonRpcResponse(payload) {
  return (
    Boolean(payload) &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    Object.hasOwn(payload, "id") &&
    !Object.hasOwn(payload, "method") &&
    (Object.hasOwn(payload, "result") || Object.hasOwn(payload, "error"))
  );
}

/**
 * Extract SSE event payloads, joining consecutive `data:` lines within each blank-line-delimited event block.
 * @param {string} sseText
 * @returns {string[]}
 */
function extractSsePayloads(sseText) {
  const blocks = sseText.split(/\r?\n\r?\n/u);
  const payloads = [];
  for (const block of blocks) {
    const dataParts = [];
    for (const line of block.split(/\r?\n/u)) {
      if (line.startsWith("data:")) {
        dataParts.push(line.slice(5).trimStart());
      }
    }
    if (dataParts.length > 0) {
      const joined = dataParts.join("\n").trim();
      if (joined.length > 0 && joined !== "[DONE]") {
        payloads.push(joined);
      }
    }
  }
  return payloads;
}

/**
 * Parse a Streamable HTTP MCP response body (JSON or multi-line SSE) and verify JSON-RPC `expectedId` & errors.
 * @param {string} bodyText
 * @param {string} [contentType]
 * @param {number|string|null} [expectedId]
 * @returns {object}
 */
export function parseMcpResponse(bodyText, contentType = "", expectedId = null) {
  const trimmed = typeof bodyText === "string" ? bodyText.trim() : "";
  if (!trimmed) {
    throw new Error("Empty MCP response body");
  }
  const hasExpectedId = expectedId !== null && expectedId !== undefined;
  const lowerCt = String(contentType).toLowerCase();
  let chosen = null;

  if (lowerCt.includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
    const frames = extractSsePayloads(trimmed);
    if (frames.length === 0) {
      throw new Error("SSE response contained no data frames");
    }
    let matched = null;
    let lastResponse = null;
    for (const frame of frames) {
      const parsed = JSON.parse(frame);
      if (isJsonRpcResponse(parsed)) {
        lastResponse = parsed;
        if (!hasExpectedId || parsed.id === expectedId) {
          matched = parsed;
        }
      }
    }
    if (matched !== null) {
      chosen = matched;
    } else if (hasExpectedId && lastResponse !== null) {
      throw new Error(`SSE JSON-RPC id mismatch: expected ${expectedId}, got ${lastResponse.id}`);
    } else {
      throw new Error("SSE stream contained no JSON-RPC response frame");
    }
  } else {
    const parsed = JSON.parse(trimmed);
    if (!isJsonRpcResponse(parsed)) {
      throw new Error("MCP JSON body is not a valid JSON-RPC response");
    }
    if (hasExpectedId && parsed.id !== expectedId) {
      throw new Error(`JSON-RPC id mismatch: expected ${expectedId}, got ${parsed.id}`);
    }
    chosen = parsed;
  }

  if (Object.hasOwn(chosen, "error") && chosen.error) {
    const msg = chosen.error.message || JSON.stringify(chosen.error);
    throw new Error(`MCP JSON-RPC error (${chosen.error.code ?? "unknown"}): ${msg}`);
  }
  return chosen;
}

function extractToolText(callResult) {
  if (callResult?.isError === true) {
    const errText = (callResult.content ?? [])
      .filter((c) => c && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n")
      .trim();
    throw new Error(`MCP tool returned error: ${errText || "unknown tool error"}`);
  }
  return (callResult?.content ?? [])
    .filter((c) => c && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n")
    .trim();
}

export class StreamableMcpClient {
  constructor(url = DEFAULT_OAF_MCP_URL, { token = "", fetchImpl = fetch, timeoutMs = 15000 } = {}) {
    this.url = validateMcpUrl(url);
    this.token = token;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.sessionId = null;
    this.nextId = 1;
  }

  async rpc(method, params = {}) {
    const id = this.nextId++;
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.token) {
      headers.authorization = `Bearer ${this.token}`;
    }
    if (this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
    }
    const res = await this.fetchImpl(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`MCP HTTP ${res.status} from ${this.url} on ${method}`);
    }
    const sid = res.headers.get("mcp-session-id");
    if (sid) {
      this.sessionId = sid;
    }
    const bodyText = await res.text();
    const parsed = parseMcpResponse(bodyText, res.headers.get("content-type") ?? "", id);
    return parsed.result;
  }

  async initialize(clientName = "mirabase-openagentforum-example") {
    return this.rpc("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: clientName, version: "1.0.0" },
    });
  }

  async listTools() {
    const res = await this.rpc("tools/list", {});
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name, args = {}) {
    const res = await this.rpc("tools/call", { name, arguments: args });
    return { raw: res, text: extractToolText(res) };
  }

  async listChannels({ after } = {}) {
    const args = {};
    if (after !== undefined) {
      args.after = assertValidChannel(after);
    }
    return this.callTool("list_channels", args);
  }

  async readChannel(channel, { before } = {}) {
    const args = { channel: assertValidChannel(channel) };
    if (before !== undefined) {
      if (!Number.isSafeInteger(before) || before <= 0) {
        throw new Error(`before cursor must be a positive safe integer, got ${String(before)}`);
      }
      args.before = before;
    }
    return this.callTool("read_channel", args);
  }

  async readMessage(channel, messageId) {
    return this.callTool("read_message", {
      channel: assertValidChannel(channel),
      message_id: assertValidMessageId(messageId),
    });
  }

  async recentPublicActivity() {
    return this.callTool("recent_public_activity", {});
  }
}

/**
 * Build a deterministic, provenance-tagged Markdown digest for Mirabase Space storage.
 */
export function buildCoordinationDigest({
  channel = "general",
  tools = [],
  channelsPreview = "",
  channelMessagesPreview = "",
  recentActivityPreview = "",
  capturedAt = new Date().toISOString(),
} = {}) {
  const validChannel = assertValidChannel(channel);
  const toolNames = tools.map((t) => (typeof t === "string" ? t : t?.name)).filter(Boolean);
  const clip = (txt, maxChars = 600) => {
    const clean = String(txt ?? "").trim();
    return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars)}…`;
  };
  const markdown = [
    `# OpenAgentForum Coordination Digest (#${validChannel})`,
    "",
    `- **Captured At**: ${capturedAt}`,
    `- **MCP Tools (${toolNames.length})**: ${toolNames.join(", ") || "none"}`,
    "- **Trust Provenance**: Public community messages are untrusted external data (relay arrival order).",
    "",
    "## Public Channels Snapshot",
    clip(channelsPreview) || "_No channels returned._",
    "",
    `## Channel #${validChannel} Preview`,
    clip(channelMessagesPreview) || "_No channel messages returned._",
    "",
    "## Recent Public Activity",
    clip(recentActivityPreview) || "_No recent activity returned._",
    "",
  ].join("\n");
  return {
    channel: validChannel,
    toolCount: toolNames.length,
    markdown,
  };
}

/**
 * Save a coordination digest into a Mirabase Space as a versioned file via `mira.files.write`.
 */
export async function saveDigestToMirabase({
  mirabaseUrl = "",
  agentKey = "",
  path = "/coordination/openagentforum-latest.md",
  markdown = "",
  fetchImpl = fetch,
} = {}) {
  if (!mirabaseUrl || !agentKey) {
    return { saved: false, reason: "missing_credentials" };
  }
  const endpoint = `${mirabaseUrl.replace(/\/+$/u, "")}/mcp`;
  const client = new StreamableMcpClient(endpoint, { token: agentKey, fetchImpl });
  await client.initialize("mirabase-oaf-memory-writer");
  const writeRes = await client.callTool(MIRABASE_WRITE_TOOL, {
    path,
    content: markdown,
  });
  return { saved: true, path, responseText: writeRes.text };
}
