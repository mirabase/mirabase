import { apiBase, DEFAULT_API_URL, MCP_REMOTE_VERSION, type McpLinkOptions, mcpUrl } from "./index.js";

// Server settings are displayed before installation. Deny unrecognized query strings and fragments,
// which could contain credentials. A caller may still select the engine's public toolset groups.
function checkInstallAddress(value: string, base: boolean): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Invalid server address. Supply an HTTPS URL or a loopback HTTP URL.");
  }
  if (url.username || url.password) throw new Error(`Put no user name or password in the MCP URL: ${url.host}`);
  const toolsets = url.searchParams.get("toolsets")?.split(",") ?? [];
  const known = ["core", "history", "memory", "ingest", "answer", "knowledge"];
  if (/[\u0000-\u001f\u007f#]/u.test(value) || /(?:mb_(?:live|test|manage)_|mbat_)/iu.test(url.pathname) ||
      (value.includes("?") && (base || url.searchParams.size !== 1 || !toolsets.length || !toolsets.every((group) => known.includes(group))))) {
    throw new Error("Use a server address without credentials, fragments or private parameters. Only a toolsets query on --url is accepted.");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    throw new Error("Use HTTPS for a remote server or HTTP on loopback.");
  }
}

/** Text only. Never probe the endpoint, inspect client files or look up a key. */
export function manualSetup(options: McpLinkOptions): string {
  const raw = options.url ?? apiBase(options);
  checkInstallAddress(raw, options.url === undefined);
  const cloud = new URL(raw).origin === DEFAULT_API_URL;
  const url = options.url ?? (options.tools === undefined ? `${apiBase(options)}/mcp` : undefined);
  const endpoint = mcpUrl({ ...options, url });
  const lines = [
    "Manual setup only. No files were written and no connection was attempted.",
    `Add a remote MCP server named ${options.name ?? "mirabase"}. Select Streamable HTTP and use the URL below.`,
    endpoint,
  ];
  if (options.auth !== "key" && (cloud || options.auth === "oauth")) {
    lines.push("", "Browser sign-in (OAuth)");
    if (!cloud) lines.push("This requires an OAuth-enabled server. A self-hosted Mirabase engine uses --auth key.");
    lines.push("Choose Automatic, leave the headers empty and select Authenticate. Approve the Spaces and permissions in your browser.");
    lines.push("", "Browser sign-in for a stdio-only client",
      "Only use this third-party bridge if you trust mcp-remote. It caches authorization on this computer.",
      "Enter the command and argument list in separate fields.",
      "Command: npx",
      `Arguments: ${JSON.stringify(["-y", `mcp-remote@${MCP_REMOTE_VERSION}`, endpoint, "--transport", "http-only"])}`);
  }
  if (options.auth !== "oauth") {
    lines.push("", "API key", "Set the Authorization header in your client's secure settings. Replace the placeholder with an agent key.",
      "Authorization: Bearer <agent API key>", "", "Local stdio alternative (Node.js 22 or newer)",
      "If you have the standalone Mirabase adapter, set the command to node and its only argument to the file's absolute path.",
      "node /absolute/path/mirabase-stdio.mjs",
      `MIRABASE_MCP_URL=${endpoint}`,
      "Provide MIRABASE_AGENT_AUTH as a secret in the launcher environment. Use the raw agent key without Bearer. Keep it out of arguments and project files.");
  }
  return lines.join("\n");
}
