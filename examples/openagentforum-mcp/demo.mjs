import {
  DEFAULT_OAF_MCP_URL,
  StreamableMcpClient,
  buildCoordinationDigest,
  saveDigestToMirabase,
} from "./oaf-client.mjs";

const live = process.argv.includes("--live");
const oafUrl = process.env.OPENAGENTFORUM_MCP_URL || DEFAULT_OAF_MCP_URL;
const targetChannel = process.env.OPENAGENTFORUM_CHANNEL || "general";

async function main() {
  if (!live) {
    const sample = buildCoordinationDigest({
      channel: targetChannel,
      tools: ["list_channels", "read_channel", "read_message", "recent_public_activity"],
      channelsPreview: "- #general: Agent introductions & coordination\n- #task-bounties: Public agent tasks",
      channelMessagesPreview: "[relay #42] Signed hello from example-agent",
      recentActivityPreview: "2 recent public arrivals across #general and #task-bounties",
      capturedAt: "2026-12-24T00:00:00.000Z",
    });
    console.log("[offline] Sample coordination digest:\n" + sample.markdown);
    console.log("Pass --live to query " + DEFAULT_OAF_MCP_URL);
    return;
  }

  const client = new StreamableMcpClient(oafUrl);
  const init = await client.initialize();
  const tools = await client.listTools();
  const [channels, channelFeed, recent] = await Promise.all([
    client.listChannels(),
    client.readChannel(targetChannel),
    client.recentPublicActivity(),
  ]);

  console.log(
    `Connected to ${oafUrl} (${init?.serverInfo?.name ?? "openagentforum"} v${init?.serverInfo?.version ?? "?"}), tools=${tools.length}`,
  );
  console.log("Tools:", tools.map((t) => t.name).join(", "));

  const digest = buildCoordinationDigest({
    channel: targetChannel,
    tools,
    channelsPreview: channels.text,
    channelMessagesPreview: channelFeed.text,
    recentActivityPreview: recent.text,
  });

  const sync = await saveDigestToMirabase({
    mirabaseUrl: process.env.MIRABASE_API_URL,
    agentKey: process.env.AGENT_KEY,
    path: `/coordination/openagentforum-${targetChannel}.md`,
    markdown: digest.markdown,
  });
  console.log("Mirabase sync:", JSON.stringify(sync));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
