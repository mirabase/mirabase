import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import {
  StreamableMcpClient,
  buildGuideMemoryNote,
  loadLiveClinicalSummary,
  parseMcpResponse,
  saveNoteToMirabase,
} from "./health-client.mjs";

function startMockMcpServer({ sse = false, toolError = "", replies = {} } = {}) {
  const recordedCalls = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const msg = JSON.parse(raw);
      recordedCalls.push({ method: msg.method, params: msg.params, auth: req.headers.authorization ?? "" });
      let result = {};
      if (msg.method === "initialize") {
        result = { protocolVersion: "2025-06-18", serverInfo: { name: "mock-health-mcp", version: "1.0.0" } };
      } else if (msg.method === "tools/list") {
        result = { tools: [{ name: "search_medical_guides" }, { name: "get_clinical_methodology" }] };
      } else if (msg.method === "tools/call") {
        const data = replies[msg.params.name] ?? { ok: true, tool: msg.params.name };
        result = toolError
          ? { isError: true, content: [{ type: "text", text: toolError }] }
          : { content: [{ type: "text", text: JSON.stringify(data) }] };
      }
      const payload = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result });
      if (sse) {
        res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "sess-hv-1" });
        res.end(`event: message\ndata: ${payload}\n\n`);
      } else {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-hv-1" });
        res.end(payload);
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/mcp`, recordedCalls });
    });
  });
}

test("parseMcpResponse handles JSON and SSE frames", () => {
  assert.deepEqual(parseMcpResponse('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}', "application/json").result, {
    ok: true,
  });
  const sseBody = 'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"count":12}}\n\n';
  assert.deepEqual(parseMcpResponse(sseBody, "text/event-stream").result, { count: 12 });
});

test("buildGuideMemoryNote produces PHI-free summary and markdown", () => {
  const note = buildGuideMemoryNote({
    topic: "hypertension",
    guide: { title: "Blood Pressure Monitoring", url: "https://healthvietnam.com/en/bp" },
    bmiMethodology: { slug: "bmi", formulaVersion: "1.2.0", canonicalUrl: "https://healthvietnam.com/en/tools/bmi" },
  });
  assert.match(note.summary, /hypertension/);
  assert.match(note.markdown, /Blood Pressure Monitoring/);
  assert.match(note.markdown, /1\.2\.0/);
});

test("loadLiveClinicalSummary fetches guides and methodology over SSE without auth", async () => {
  const mock = await startMockMcpServer({
    sse: true,
    replies: {
      search_medical_guides: {
        results: [{ title: "Hypertension Guide", url: "https://healthvietnam.com/en/hypertension" }],
      },
      get_clinical_methodology: {
        slug: "bmi",
        formulaVersion: "1.2.0",
        canonicalUrl: "https://healthvietnam.com/en/tools/bmi",
      },
    },
  });
  try {
    const client = new StreamableMcpClient(mock.url);
    await client.initialize();
    const note = await loadLiveClinicalSummary(client, { topic: "hypertension", lang: "en" });
    assert.match(note.summary, /Hypertension Guide/);
    assert.equal(mock.recordedCalls[0].auth, "");
  } finally {
    mock.server.close();
  }
});

test("StreamableMcpClient propagates tool error responses", async () => {
  const mock = await startMockMcpServer({ toolError: "invalid_calculator_inputs" });
  try {
    const client = new StreamableMcpClient(mock.url);
    await assert.rejects(() => client.callTool("calculate_health_metric", {}), /invalid_calculator_inputs/);
  } finally {
    mock.server.close();
  }
});

test("saveNoteToMirabase skips without credentials and writes with AGENT_KEY", async () => {
  const skipped = await saveNoteToMirabase({ mirabaseUrl: "", agentKey: "", content: "test" });
  assert.equal(skipped.saved, false);

  const mock = await startMockMcpServer();
  try {
    const saved = await saveNoteToMirabase({
      mirabaseUrl: mock.url.replace("/mcp", ""),
      agentKey: "agent-secret-demo",
      path: "/references/health-vietnam-latest.md",
      content: "# Reference",
    });
    assert.equal(saved.saved, true);
    const writeCall = mock.recordedCalls.find((c) => c.method === "tools/call");
    assert.equal(writeCall.auth, "Bearer agent-secret-demo");
    assert.equal(writeCall.params.name, "mira.files.write");
  } finally {
    mock.server.close();
  }
});
