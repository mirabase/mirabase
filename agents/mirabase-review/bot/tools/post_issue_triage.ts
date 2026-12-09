import { defineTool } from "@grok/agent-sdk/tools";
import { z } from "zod";
import { mentionLine } from "../lib/maintainers.js";
import { loadGitHubRef } from "../lib/session-ref.js";

const ALLOWED_LABELS = [
  "type/bug",
  "type/feature",
  "type/docs",
  "type/chore",
  "type/security",
  "good first issue",
  "help wanted",
  "needs-info",
  "needs-repro",
  "triage",
  "priority/p0",
  "priority/p1",
  "priority/p2",
  "area/engine",
  "area/sdk-ts",
  "area/sdk-python",
  "area/sdk-go",
  "area/cli",
  "area/docs",
  "area/integrations",
  "area/retrieval",
  "area/memory",
  "migration",
  "rfc",
] as const;

export default defineTool({
  description:
    "Post the issue triage comment once: summary, suggested labels, and an @-mention of maintainers.",
  effect: "write",
  inputSchema: z.object({
    summary: z.string().min(1).max(500),
    suggestedLabels: z.array(z.string()).max(8),
    needsMaintainer: z.boolean().describe("True when auth, tenancy, migrations or API shape are involved."),
    duplicateOf: z.number().int().positive().optional(),
  }),
  async execute({ summary, suggestedLabels, needsMaintainer, duplicateOf }, ctx) {
    if (ctx.session.purpose === "eval") {
      return { posted: false, reason: "eval", suggestedLabels };
    }
    const ref = await loadGitHubRef(ctx.workspaceDir, ctx.session.continuationKey);
    if (ref.kind !== "issue") {
      throw new Error("post_issue_triage requires a GitHub issue session");
    }

    const labels = suggestedLabels
      .map((label) => label.trim())
      .filter((label): label is (typeof ALLOWED_LABELS)[number] =>
        (ALLOWED_LABELS as readonly string[]).includes(label),
      );

    const lines = [
      "## Issue triage",
      "",
      summary.trim(),
      "",
      labels.length > 0
        ? `Suggested labels: ${labels.map((label) => `\`${label}\``).join(", ")}`
        : "Suggested labels: _(none clear from the report)_",
    ];
    if (duplicateOf !== undefined) {
      lines.push("", `Possible duplicate of #${duplicateOf}.`);
    }
    if (needsMaintainer) {
      lines.push(
        "",
        "This looks like auth, tenancy, migrations or public API — a maintainer should confirm before large code changes.",
      );
    }
    lines.push("", `${mentionLine()} — triage ping.`);

    const octokit = await ctx.host.github.getOctokit();
    const response = await octokit.rest.issues.createComment({
      owner: ref.owner,
      repo: ref.repo,
      issue_number: ref.number,
      body: lines.join("\n"),
    });

    if (labels.length > 0) {
      await octokit.rest.issues.addLabels({
        owner: ref.owner,
        repo: ref.repo,
        issue_number: ref.number,
        labels: [...labels],
      }).catch(() => undefined);
    }

    return {
      posted: true,
      issue: `${ref.owner}/${ref.repo}#${ref.number}`,
      url: response.data.html_url,
      labels,
    };
  },
});
