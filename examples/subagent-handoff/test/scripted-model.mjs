// Plays the model for the real Claude Code and Codex programs: no account, no key, no cost. The main agent starts one
// subagent, the subagent returns REPORT, and the main agent ends. Every request is kept, so a test can see what reached
// the subagent.
import { createServer } from "node:http";

export const TASK = "SUBAGENT-TASK";

export async function startModel(report) {
  const seen = []; // the text of every request that a subagent made
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request.setEncoding("utf8")) body += chunk;
    const input = body === "" ? {} : JSON.parse(body);
    const send = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    if (request.method !== "POST" || !/^\/v1\/(messages|responses)(\?|$)/.test(request.url)) {
      return response.writeHead(404, { "Content-Type": "application/json" }).end("{}");
    }
    const claude = request.url.startsWith("/v1/messages");
    const text = JSON.stringify(claude ? [input.system, input.messages] : input.input);
    const started = /tool_result|function_call_output/.test(text);
    const subagent = !started && text.includes(TASK);
    if (subagent) seen.push(text);
    const answer = subagent ? report : "Done.";
    const spawn = !subagent && !started;

    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (claude) {
      const usage = { input_tokens: 1, output_tokens: 1 };
      const message = { id: "msg_1", type: "message", role: "assistant", model: input.model, content: [], stop_reason: null, usage };
      const call = { subagent_type: "Explore", description: "Look at the code", prompt: TASK };
      send("message_start", { message });
      send("content_block_start", {
        index: 0,
        content_block: spawn ? { type: "tool_use", id: "toolu_1", name: "Agent", input: {} } : { type: "text", text: "" },
      });
      send("content_block_delta", {
        index: 0,
        delta: spawn ? { type: "input_json_delta", partial_json: JSON.stringify(call) } : { type: "text_delta", text: answer },
      });
      send("content_block_stop", { index: 0 });
      send("message_delta", { delta: { stop_reason: spawn ? "tool_use" : "end_turn", stop_sequence: null }, usage });
      send("message_stop", {});
    } else {
      // Codex: start the subagent, wait for it, end.
      const waited = (text.match(/function_call_output/g) ?? []).length;
      const call = (name, args) => ({ type: "function_call", id: `fc_${waited}`, call_id: `call_${waited}`, namespace: "collaboration", name, arguments: JSON.stringify(args) });
      const item = spawn
        ? call("spawn_agent", { task_name: "look", message: TASK, fork_turns: "none" })
        : started && waited === 1
          ? call("wait_agent", { timeout_ms: 20_000 })
          : { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: answer, annotations: [] }] };
      send("response.created", { response: { id: "resp_1" } });
      send("response.output_item.done", { output_index: 0, item });
      send("response.completed", { response: { id: "resp_1", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    }
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => (server.closeAllConnections(), server.close()) };
}
