import {
  defaultGitHubAuth,
  defaultGitHubPullRequestDispatch,
  githubChannel,
} from "@grok/agent-sdk/channels/github";
import { REPOS, watches } from "../lib/repos.js";

const MAX_DIFF_CHARS = 150_000;
const MAX_ISSUE_CHARS = 20_000;

export default githubChannel({
  botName: "mirabase-review",
  cursorAccount: { repos: REPOS, permissions: "pr-write" },
  // Issues and PRs share this channel; each wake is self-contained.
  continuation: "github.none/v2",
  deliverReplies: false,
  onIssue: (ctx, issue) => {
    if (!watches(ctx.repository.fullName)) {
      return null;
    }
    if (issue.action !== "opened") {
      return null;
    }
    return {
      auth: defaultGitHubAuth(ctx),
      context: [
        "Triage this GitHub issue.",
        "Read issue/body.md.",
        "Call post_issue_triage once.",
      ],
      async workspaceFiles() {
        const body = issue.body ?? "";
        return {
          "github/ref.json": JSON.stringify({
            kind: "issue",
            owner: ctx.repository.owner,
            repo: ctx.repository.name,
            number: issue.number,
          }),
          "issue/kind.txt": "issue",
          "issue/title.txt": issue.title,
          "issue/number.txt": String(issue.number),
          "issue/author.txt": issue.authorLogin ?? "",
          "issue/body.md":
            body.length > MAX_ISSUE_CHARS
              ? `${body.slice(0, MAX_ISSUE_CHARS)}\n…[truncated]\n`
              : body,
        };
      },
    };
  },
  onPullRequest: (ctx, pr) => {
    if (!watches(ctx.repository.fullName) || pr.draft) {
      return null;
    }
    const dispatch = defaultGitHubPullRequestDispatch(ctx, pr);
    if (dispatch === null) {
      return null;
    }
    return {
      auth: dispatch.auth,
      context: [
        "Review this pull request.",
        "Read pr/diff.patch.",
        "Call post_pr_review once with findings and a review-comment count.",
      ],
      async workspaceFiles() {
        const octokit = await ctx.github.getOctokit();
        const pull = {
          owner: ctx.repository.owner,
          repo: ctx.repository.name,
          pull_number: pr.number,
        };
        const [meta, diff, reviews, reviewComments, issueComments] = await Promise.all([
          octokit.rest.pulls.get(pull),
          octokit.rest.pulls.get({ ...pull, mediaType: { format: "diff" } }),
          octokit.rest.pulls.listReviews(pull),
          octokit.rest.pulls.listReviewComments(pull),
          octokit.rest.issues.listComments({
            owner: ctx.repository.owner,
            repo: ctx.repository.name,
            issue_number: pr.number,
          }),
        ]);
        const text = typeof diff.data === "string" ? diff.data : "";
        return {
          "github/ref.json": JSON.stringify({
            kind: "pull_request",
            owner: ctx.repository.owner,
            repo: ctx.repository.name,
            number: pr.number,
          }),
          "issue/kind.txt": "pull_request",
          "pr/title.txt": meta.data.title,
          "pr/author.txt": meta.data.user?.login ?? "",
          "pr/head.sha": meta.data.head.sha,
          "pr/review_count.txt": String(reviews.data.length),
          "pr/review_comment_count.txt": String(reviewComments.data.length),
          "pr/issue_comment_count.txt": String(issueComments.data.length),
          "pr/diff.patch":
            text.length > MAX_DIFF_CHARS
              ? `${text.slice(0, MAX_DIFF_CHARS)}\n…[truncated]\n`
              : text,
        };
      },
    };
  },
  onComment: (ctx, comment) => {
    if (!watches(ctx.repository.fullName)) {
      return null;
    }
    const body = comment.body.toLowerCase();
    const asked =
      body.includes("@mirabase-review") &&
      (body.includes("tally") || body.includes("count") || body.includes("summary"));
    if (!asked) {
      return null;
    }
    if (ctx.conversation.kind !== "pull_request") {
      return null;
    }
    return {
      auth: defaultGitHubAuth(ctx),
      context: [
        "Someone asked for a review tally on this pull request.",
        "Call tally_reviews once.",
      ],
      async workspaceFiles() {
        const octokit = await ctx.github.getOctokit();
        const pull = {
          owner: ctx.repository.owner,
          repo: ctx.repository.name,
          pull_number: ctx.conversation.number,
        };
        const [reviews, reviewComments, issueComments] = await Promise.all([
          octokit.rest.pulls.listReviews(pull),
          octokit.rest.pulls.listReviewComments(pull),
          octokit.rest.issues.listComments({
            owner: ctx.repository.owner,
            repo: ctx.repository.name,
            issue_number: ctx.conversation.number,
          }),
        ]);
        return {
          "github/ref.json": JSON.stringify({
            kind: "pull_request",
            owner: ctx.repository.owner,
            repo: ctx.repository.name,
            number: ctx.conversation.number,
          }),
          "issue/kind.txt": "pull_request",
          "pr/review_count.txt": String(reviews.data.length),
          "pr/review_comment_count.txt": String(reviewComments.data.length),
          "pr/issue_comment_count.txt": String(issueComments.data.length),
        };
      },
    };
  },
});
