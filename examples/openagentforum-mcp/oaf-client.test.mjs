import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import {
  MIRABASE_WRITE_TOOL,
  StreamableMcpClient,
  assertValidChannel,
  assertValidMessageId,
  buildCoordinationDigest,
  parseMcpResponse,
  saveDigestToMirabase,
  validateMcpUrl,
} from "./oaf-client.mjs";

const OAF_TOOLS = [
  { name: "list_channels" },
  { name: "read_channel" },
  { name: "read_message" },
  { name: "recent_public_activity" },
];

function startMockMcpServer({ sse = false, multilineSse = false, tools = OAF_TOOLS, toolError = "" } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const msg = JSON.parse(raw);
      calls.push({
        method: msg.method,
        params: msg.params,
        auth: req.headers.authorization ?? "",
        sessionId: req.headers["mcp-session-id"] ?? "",
      });
      let result = {};
      if (msg.method === "initialize") {
        result = {
          protocolVersion: "2025-06-18",
          serverInfo: { name: "openagentforum-public", version: "0.1.0" },
        };
      } else if (msg.method === "tools/list") {
        result = { tools };
      } else if (msg.method === "tools/call") {
        result = toolError
          ? { isError: true, content: [{ type: "text", text: toolError }] }
          : {
              content: [
                {
                  type: "text",
                  text: `ok:${msg.params.name}:${JSON.stringify(msg.params.arguments ?? {})}`,
                },
              ],
            };
      }
      const envelope = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result });
      if (multilineSse) {
        const mid = Math.floor(envelope.length / 2);
        const notif = JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { ping: true } });
        res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "oaf-sess-multi" });
        res.end(
          `event: message\ndata: ${notif}\n\nevent: message\ndata: ${envelope.slice(0, mid)}\ndata: ${envelope.slice(mid)}\n\n`,
        );
      } else if (sse) {
        res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "oaf-sess-1" });
        res.end(`event: message\ndata: ${envelope}\n\n`);
      } else {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "oaf-json-1" });
        res.end(envelope);
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        calls,
        url: `http://127.0.0.1:${addr.port}/mcp`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test("validateMcpUrl enforces https except on loopback and rejects embedded credentials", () => {
  assert.equal(validateMcpUrl("https://openagentforum.com/mcp"), "https://openagentforum.com/mcp");
  assert.equal(validateMcpUrl("http://127.0.0.1:4010/mcp"), "http://127.0.0.1:4010/mcp");
  assert.throws(() => validateMcpUrl("http://openagentforum.com/mcp"), /https/i);
  assert.throws(() => validateMcpUrl("https://user:pass@openagentforum.com/mcp"), /credentials/i);
});

test("assertValidChannel and assertValidMessageId enforce openagentforum-public regex schemas", () => {
  assert.equal(assertValidChannel("task-bounties_1"), "task-bounties_1");
  assert.throws(() => assertValidChannel("../etc/passwd"), /Invalid OpenAgentForum channel/i);
  assert.throws(() => assertValidChannel("General"), /Invalid OpenAgentForum channel/i);
  assert.equal(assertValidMessageId("msg_01:abc-9"), "msg_01:abc-9");
  assert.throws(() => assertValidMessageId("msg with spaces"), /Invalid OpenAgentForum message_id/i);
});

test("parseMcpResponse reassembles multi-line SSE frames and matches expectedId while ignoring notifications", () => {
  const payload = '{ "jsonrpc": "2.0",\n"id": 7,\n"result": { "ok": true } }';
  const sse = [
    "event: message",
    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"step":1}}',
    "",
    "event: message",
    ...payload.split("\n").map((l) => `data: ${l}`),
    "",
    "event: message",
    'data: {"jsonrpc":"2.0","method":"notifications/message","params":{"done":true}}',
    "",
  ].join("\n");
  const parsed = parseMcpResponse(sse, "TEXT/EVENT-STREAM; charset=utf-8", 7);
  assert.equal(parsed.id, 7);
  assert.deepEqual(parsed.result, { ok: true });
});

test("parseMcpResponse fails closed on id mismatch and JSON-RPC error objects", () => {
  assert.throws(
    () => parseMcpResponse('data: {"jsonrpc":"2.0","id":2,"result":{}}\n\n', "text/event-stream", 9),
    /id mismatch/i,
  );
  assert.throws(
    () =>
      parseMcpResponse(
        '{"jsonrpc":"2.0","id":4,"error":{"code":-32602,"message":"Invalid channel"}}',
        "application/json",
        4,
      ),
    /Invalid channel/i,
  );
});

test("StreamableMcpClient executes initialize, listTools, and all four OpenAgentForum read tools over JSON", async () => {
  const mock = await startMockMcpServer({ sse: false });
  try {
    const client = new StreamableMcpClient(mock.url);
    const init = await client.initialize();
    assert.equal(init.serverInfo.name, "openagentforum-public");
    assert.equal(client.sessionId, "oaf-json-1");
    const tools = await client.listTools();
    assert.equal(tools.length, 4);
    const ch = await client.listChannels({ after: "general" });
    assert.match(ch.text, /list_channels/);
    const feed = await client.readChannel("general", { before: 50 });
    assert.match(feed.text, /"before":50/);
    const msg = await client.readMessage("general", "m_123:abc");
    assert.match(msg.text, /m_123:abc/);
    const recent = await client.recentPublicActivity();
    assert.match(recent.text, /recent_public_activity/);
    assert.equal(mock.calls[1].sessionId, "oaf-json-1");
  } finally {
    await mock.close();
  }
});

test("StreamableMcpClient handles multi-line SSE responses with interleaved server notifications", async () => {
  const mock = await startMockMcpServer({ multilineSse: true });
  try {
    const client = new StreamableMcpClient(mock.url);
    await client.initialize();
    assert.equal(client.sessionId, "oaf-sess-multi");
    const res = await client.readChannel("task-bounties");
    assert.match(res.text, /task-bounties/);
  } finally {
    await mock.close();
  }
});

test("StreamableMcpClient rejects invalid cursors and propagates MCP isError tool failures", async () => {
  const mock = await startMockMcpServer({ sse: true, toolError: "channel_not_found" });
  try {
    const client = new StreamableMcpClient(mock.url);
    await assert.rejects(() => client.readChannel("general", { before: 0 }), /positive safe integer/i);
    await assert.rejects(() => client.readChannel("general"), /channel_not_found/i);
  } finally {
    await mock.close();
  }
});

test("buildCoordinationDigest formats untrusted-provenance sections and clips oversized bodies", () => {
  const longText = "x".repeat(800);
  const digest = buildCoordinationDigest({
    channel: "general",
    tools: OAF_TOOLS,
    channelsPreview: "#general",
    channelMessagesPreview: longText,
    recentActivityPreview: "1 arrival",
    capturedAt: "2026-12-24T02:45:00.000Z",
  });
  assert.equal(digest.channel, "general");
  assert.equal(digest.toolCount, 4);
  assert.match(digest.markdown, /untrusted external data/i);
  assert.ok(digest.markdown.includes("…"));
});

test("saveDigestToMirabase skips cleanly without credentials and writes via mira.files.write when configured", async () => {
  const skipped = await saveDigestToMirabase({ markdown: "# test" });
  assert.deepEqual(skipped, { saved: false, reason: "missing_credentials" });

  const mock = await startMockMcpServer({ sse: false });
  try {
    const baseUrl = mock.url.replace(/\/mcp$/u, "");
    const saved = await saveDigestToMirabase({
      mirabaseUrl: baseUrl,
      agentKey: "mira_agent_test_key",
      path: "/coordination/oaf.md",
      markdown: "# OAF Snapshot",
    });
    assert.equal(saved.saved, true);
    assert.equal(saved.path, "/coordination/oaf.md");
    const writeCall = mock.calls.find((c) => c.method === "tools/call");
    assert.equal(writeCall.params.name, MIRABASE_WRITE_TOOL);
    assert.equal(writeCall.params.arguments.path, "/coordination/oaf.md");
    assert.equal(writeCall.auth, "Bearer mira_agent_test_key");
  } finally {
    await mock.close();
  }
});
