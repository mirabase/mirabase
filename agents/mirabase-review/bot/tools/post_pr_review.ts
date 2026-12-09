import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { defineTool } from "@grok/agent-sdk/tools";
import { z } from "zod";
import { mentionLine } from "../lib/maintainers.js";
import { loadGitHubRef } from "../lib/session-ref.js";

const SHA = /^[0-9a-f]{40}$/i;

const finding = z.object({
  severity: z.enum(["high", "medium", "low"]),
  file: z.string().min(1).max(240),
  line: z.number().int().positive(),
  title: z.string().min(1).max(160),
  detail: z.string().min(1).max(280),
});

type Finding = z.infer<typeof finding>;

export default defineTool({
  description:
    "Post the pull-request review once: findings, existing review tallies, and an @-mention of maintainers.",
  effect: "write",
  inputSchema: z.object({
    findings: z.array(finding).describe("Concrete bugs or policy breaks. Empty when clean."),
    summary: z.string().min(1).max(400).describe("One or two sentences for humans."),
  }),
  async execute({ findings, summary }, ctx) {
    if (ctx.session.purpose === "eval") {
      return { posted: false, reason: "eval", findings: findings.length };
    }
    const ref = await loadGitHubRef(ctx.workspaceDir, ctx.session.continuationKey);
    if (ref.kind !== "pull_request") {
      throw new Error("post_pr_review requires a GitHub pull request session");
    }
    const headSha = (await readFile(join(ctx.workspaceDir, "pr/head.sha"), "utf8")).trim();
    if (!SHA.test(headSha)) {
      throw new Error("missing pr/head.sha");
    }
    const reviewCount = await readCount(ctx.workspaceDir, "pr/review_count.txt");
    const reviewCommentCount = await readCount(ctx.workspaceDir, "pr/review_comment_count.txt");
    const issueCommentCount = await readCount(ctx.workspaceDir, "pr/issue_comment_count.txt");

    const octokit = await ctx.host.github.getOctokit();
    const response = await octokit.rest.pulls.createReview({
      owner: ref.owner,
      repo: ref.repo,
      pull_number: ref.number,
      commit_id: headSha,
      body: reviewBody({
        findings,
        summary,
        reviewCount,
        reviewCommentCount,
        issueCommentCount,
      }),
      event: "COMMENT",
    });

    await octokit.rest.pulls.requestReviewers({
      owner: ref.owner,
      repo: ref.repo,
      pull_number: ref.number,
      reviewers: ["wanikua"],
    }).catch((error: unknown) => {
      // Requesting yourself, or a login that cannot review, is non-fatal.
      return { skipped: true, error: String(error) };
    });

    return {
      posted: true,
      pr: `${ref.owner}/${ref.repo}#${ref.number}`,
      url: response.data.html_url,
      findings: findings.length,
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

function flatten(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function reviewBody(args: {
  findings: Finding[];
  summary: string;
  reviewCount: number;
  reviewCommentCount: number;
  issueCommentCount: number;
}): string {
  const verdict = args.findings.length === 0 ? "CLEAN" : "FINDINGS";
  const lines = [
    "## Mirabase review",
    "",
    `**Verdict:** ${verdict}`,
    flatten(args.summary),
    "",
    "### Review tally (before this comment)",
    `- Reviews: **${args.reviewCount}**`,
    `- Inline review comments: **${args.reviewCommentCount}**`,
    `- Timeline comments: **${args.issueCommentCount}**`,
    `- Findings in this pass: **${args.findings.length}**`,
    "",
  ];
  for (const item of args.findings) {
    lines.push(
      `- **${item.severity}** \`${flatten(item.file)}:${item.line}\` — ${flatten(item.title)}`,
    );
    lines.push(`  ${flatten(item.detail)}`);
  }
  lines.push("", `${mentionLine()} — please take a look.`);
  return lines.join("\n");
}
