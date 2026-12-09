import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { defineTool } from "@grok/agent-sdk/tools";
import { z } from "zod";
import { mentionLine } from "../lib/maintainers.js";
import { loadGitHubRef } from "../lib/session-ref.js";

export default defineTool({
  description:
    "Post a review-comment tally on this pull request and @-mention maintainers. Call once.",
  effect: "write",
  inputSchema: z.object({
    note: z.string().max(300).optional().describe("Optional one-line context."),
  }),
  async execute({ note }, ctx) {
    if (ctx.session.purpose === "eval") {
      return { posted: false, reason: "eval" };
    }
    const ref = await loadGitHubRef(ctx.workspaceDir, ctx.session.continuationKey);
    if (ref.kind !== "pull_request") {
      throw new Error("tally_reviews requires a GitHub pull request session");
    }

    const reviewCount = await readCount(ctx.workspaceDir, "pr/review_count.txt");
    const reviewCommentCount = await readCount(ctx.workspaceDir, "pr/review_comment_count.txt");
    const issueCommentCount = await readCount(ctx.workspaceDir, "pr/issue_comment_count.txt");

    const lines = [
      "## Review tally",
      "",
      `- Reviews: **${reviewCount}**`,
      `- Inline review comments: **${reviewCommentCount}**`,
      `- Timeline comments: **${issueCommentCount}**`,
    ];
    if (note !== undefined && note.trim() !== "") {
      lines.push("", note.trim());
    }
    lines.push("", `${mentionLine()} — review tally.`);

    const octokit = await ctx.host.github.getOctokit();
    const response = await octokit.rest.issues.createComment({
      owner: ref.owner,
      repo: ref.repo,
      issue_number: ref.number,
      body: lines.join("\n"),
    });

    return {
      posted: true,
      pr: `${ref.owner}/${ref.repo}#${ref.number}`,
      url: response.data.html_url,
      reviewCount,
      reviewCommentCount,
      issueCommentCount,
    };
  },
});

async function readCount(dir: string, name: string): Promise<number> {
  try {
    const raw = (await readFile(join(dir, name), "utf8")).trim();
    const value = Number(raw);
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}
