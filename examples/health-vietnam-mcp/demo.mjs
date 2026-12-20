import {
  DEFAULT_HEALTH_VIETNAM_MCP_URL,
  StreamableMcpClient,
  buildGuideMemoryNote,
  loadLiveClinicalSummary,
  saveNoteToMirabase,
} from "./health-client.mjs";

const live = process.argv.includes("--live");
const mcpUrl = process.env.HEALTH_VIETNAM_MCP_URL || DEFAULT_HEALTH_VIETNAM_MCP_URL;

async function main() {
  if (!live) {
    const sample = buildGuideMemoryNote({
      topic: "hypertension",
      guide: {
        title: "How Is Hypertension Diagnosed? Thresholds, Repeat Measurements and Tests",
        url: "https://healthvietnam.com/en/articles/how-is-hypertension-diagnosed",
      },
      bmiMethodology: {
        slug: "bmi",
        formulaVersion: "1.2.0",
        canonicalUrl: "https://healthvietnam.com/en/tools/bmi",
      },
    });
    console.log("[offline] Sample reference note:", sample.summary);
    console.log("Pass --live to query https://healthvietnam.com/mcp (zero auth).");
    return;
  }

  const client = new StreamableMcpClient(mcpUrl);
  const init = await client.initialize();
  const tools = await client.listTools();
  console.log(`Connected to ${mcpUrl} (${init?.serverInfo?.name ?? "healthvietnam"}), tools=${tools.length}`);

  const note = await loadLiveClinicalSummary(client, { topic: "hypertension", lang: "en" });
  console.log("[live] Reference summary:", note.summary);

  const bmi = await client.callTool("calculate_health_metric", {
    tool: "bmi",
    inputs: { sex: "female", age: 32, heightCm: 165, weightKg: 60, activityFactor: 1.375 },
    lang: "en",
  });
  console.log("[live] Synthetic BMI sample result:", JSON.stringify(bmi).slice(0, 180));

  const sync = await saveNoteToMirabase({
    mirabaseUrl: process.env.MIRABASE_API_URL,
    agentKey: process.env.AGENT_KEY,
    path: "/references/health-vietnam-latest.md",
    content: note.markdown,
  });
  console.log("Mirabase sync:", JSON.stringify(sync));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
