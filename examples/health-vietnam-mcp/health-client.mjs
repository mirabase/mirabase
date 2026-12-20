/**
 * Zero-dependency Streamable HTTP MCP client for Health Vietnam + Mirabase memory logging.
 * Supports both JSON and SSE (text/event-stream) MCP responses. Zero authentication required.
 */

export const DEFAULT_HEALTH_VIETNAM_MCP_URL = "https://healthvietnam.com/mcp";
export const MCP_PROTOCOL_VERSION = "2025-06-18";
/** Mirabase's MCP tool that creates or replaces a text file in the agent Space. */
export const MIRABASE_WRITE_TOOL = "mira.files.write";

/**
 * Parse a Streamable HTTP MCP response body (JSON or SSE `data:` frames).
 * @param {string} bodyText
 * @param {string} contentType
 * @returns {object}
 */
export function parseMcpResponse(bodyText, contentType = "") {
  const trimmed = bodyText.trim();
  if (!trimmed) {
    throw new Error("Empty MCP response body");
  }
  if (contentType.includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
    const dataLines = trimmed
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter((line) => line.length > 0 && line !== "[DONE]");
    if (dataLines.length === 0) {
      throw new Error("SSE response contained no data frames");
    }
    return JSON.parse(dataLines[dataLines.length - 1]);
  }
  return JSON.parse(trimmed);
}

/**
 * Minimal Streamable HTTP MCP client.
 */
export class StreamableMcpClient {
  constructor(url, { token = "", fetchImpl = fetch, timeoutMs = 15000 } = {}) {
    this.url = url;
    this.token = token;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.sessionId = "";
    this.nextId = 1;
  }

  async request(method, params = {}, { notify = false } = {}) {
    const body = {
      jsonrpc: "2.0",
      method,
      ...(params === undefined ? {} : { params }),
    };
    if (!notify) {
      body.id = this.nextId++;
    }
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "user-agent": "mirabase-health-vietnam-example/1.0",
    };
    if (this.token) {
      headers.authorization = `Bearer ${this.token}`;
    }
    if (this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const session = response.headers?.get?.("mcp-session-id");
      if (session) {
        this.sessionId = session;
      }
      if (!response.ok) {
        throw new Error(`MCP HTTP ${response.status} from ${this.url}`);
      }
      if (notify || response.status === 202) {
        return null;
      }
      const text = await response.text();
      if (!text.trim()) {
        return null;
      }
      const parsed = parseMcpResponse(text, response.headers?.get?.("content-type") ?? "");
      if (parsed.error) {
        throw new Error(`MCP error ${parsed.error.code}: ${parsed.error.message}`);
      }
      return parsed.result ?? null;
    } finally {
      clearTimeout(timer);
    }
  }

  async initialize() {
    const result = await this.request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "mirabase-health-vietnam-example", version: "1.0.0" },
    });
    await this.request("notifications/initialized", {}, { notify: true }).catch(() => null);
    return result;
  }

  async listTools() {
    const result = await this.request("tools/list", {});
    return result?.tools ?? [];
  }

  async callTool(name, args = {}) {
    const result = await this.request("tools/call", { name, arguments: args });
    if (result?.isError) {
      const msg = (result.content ?? []).map((c) => c.text ?? "").join(" ").trim();
      throw new Error(`MCP tool ${name} failed: ${msg || "unknown error"}`);
    }
    const text = (result?.content ?? [])
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n");
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
}

/**
 * Format a compact, PHI-free clinical reference note from retrieved guide and methodology metadata.
 * @param {{ topic: string, guide: { title?: string, url?: string }, bmiMethodology: { slug?: string, formulaVersion?: string, canonicalUrl?: string } }} data
 * @returns {{ summary: string, markdown: string }}
 */
export function buildGuideMemoryNote({ topic, guide, bmiMethodology }) {
  const title = guide?.title ?? "Health Vietnam guide";
  const url = guide?.url ?? "https://healthvietnam.com";
  const version = bmiMethodology?.formulaVersion ?? "unknown";
  const summary = `Reference topic "${topic}": "${title}" (${url}); BMI formula v${version} (informational only, no PHI).`;
  const markdown = [
    "# Clinical Reference Cache",
    "",
    `- **Topic**: ${topic}`,
    `- **Top guide**: [${title}](${url})`,
    `- **Calculator methodology**: \`${bmiMethodology?.slug ?? "bmi"}\` v${version} (${bmiMethodology?.canonicalUrl ?? "https://healthvietnam.com/en/tools/bmi"})`,
    "",
    "> Informational reference only — non-diagnostic; never store patient PHI in shared examples.",
    "",
  ].join("\n");
  return { summary, markdown };
}

/**
 * Query Health Vietnam's zero-auth MCP server for guides + BMI methodology.
 * @param {StreamableMcpClient} client
 * @param {{ topic?: string, lang?: string }} [options]
 */
export async function loadLiveClinicalSummary(client, { topic = "hypertension", lang = "en" } = {}) {
  const guidesResp = await client.callTool("search_medical_guides", { query: topic, lang, limit: 2 });
  const guides = guidesResp?.results ?? [];
  if (guides.length === 0) {
    throw new Error(`No medical guides returned for "${topic}" (${lang})`);
  }
  const methodology = await client.callTool("get_clinical_methodology", { tool: "bmi", lang });
  return buildGuideMemoryNote({ topic, guide: guides[0], bmiMethodology: methodology });
}

/**
 * Store a non-PHI reference note in Mirabase when credentials are configured.
 */
export async function saveNoteToMirabase({
  mirabaseUrl,
  agentKey,
  path = "/references/health-vietnam-latest.md",
  content,
  fetchImpl = fetch,
}) {
  if (!mirabaseUrl || !agentKey) {
    return { saved: false, reason: "MIRABASE_API_URL or AGENT_KEY not set" };
  }
  const endpoint = `${mirabaseUrl.replace(/\/+$/u, "")}/mcp`;
  const client = new StreamableMcpClient(endpoint, { token: agentKey, fetchImpl });
  await client.initialize();
  const writeRes = await client.callTool(MIRABASE_WRITE_TOOL, { path, content });
  return { saved: true, path, result: writeRes };
}
