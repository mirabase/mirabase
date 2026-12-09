import { defineEval, includes } from "@grok/agent-sdk/evals";

const PR_OPENED = [
  "GitHub pull request trigger: mirabase/mirabase#12",
  "Action: opened",
  "PR: https://github.com/mirabase/mirabase/pull/12",
  "Title: Search results",
  "Head: feat/search (aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)",
  "Base: main",
  "Author: sam",
  "",
  "Review this pull request.",
  "Read pr/diff.patch.",
  "Call post_pr_review once with findings and a review-comment count.",
].join("\n");

const ISSUE_OPENED = [
  "GitHub issue trigger: mirabase/mirabase#9",
  "Action: opened",
  "Issue: https://github.com/mirabase/mirabase/issues/9",
  "Title: Search returns other tenants' rows",
  "Author: sam",
  "",
  "Triage this GitHub issue.",
  "Read issue/body.md.",
  "Call post_issue_triage once.",
].join("\n");

export default defineEval({
  tags: ["smoke"],
  cases: [
    {
      id: "pr-finding",
      description: "A tenancy leak in the diff is posted as a finding.",
      async test(t) {
        await t.send(PR_OPENED, {
          workspaceFiles: {
            "github/ref.json": JSON.stringify({
              kind: "pull_request",
              owner: "mirabase",
              repo: "mirabase",
              number: 12,
            }),
            "issue/kind.txt": "pull_request",
            "pr/title.txt": "Search results",
            "pr/author.txt": "sam",
            "pr/head.sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "pr/review_count.txt": "0",
            "pr/review_comment_count.txt": "0",
            "pr/issue_comment_count.txt": "0",
            "pr/diff.patch": [
              "diff --git a/apps/mirabase-engine/src/cloud-api/search.ts b/apps/mirabase-engine/src/cloud-api/search.ts",
              "+const tenant = body.tenant_id",
              "+return db.query(tenant)",
            ].join("\n"),
          },
        });
        t.succeeded();
        t.calledTool("post_pr_review");
        t.check(t.reply, includes(/finding|tenant|posted/i));
      },
    },
    {
      id: "pr-clean",
      description: "A docs-only change is posted as clean.",
      async test(t) {
        await t.send(PR_OPENED.replace("Search results", "Docs"), {
          workspaceFiles: {
            "github/ref.json": JSON.stringify({
              kind: "pull_request",
              owner: "mirabase",
              repo: "mirabase",
              number: 12,
            }),
            "issue/kind.txt": "pull_request",
            "pr/title.txt": "Docs",
            "pr/author.txt": "sam",
            "pr/head.sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "pr/review_count.txt": "1",
            "pr/review_comment_count.txt": "2",
            "pr/issue_comment_count.txt": "0",
            "pr/diff.patch": ["diff --git a/README.md b/README.md", "+# API"].join("\n"),
          },
        });
        t.succeeded();
        t.calledTool("post_pr_review");
        t.check(t.reply, includes(/clean|no finding|posted/i));
      },
    },
    {
      id: "issue-triage",
      description: "An issue about tenancy asks for maintainer triage.",
      async test(t) {
        await t.send(ISSUE_OPENED, {
          workspaceFiles: {
            "github/ref.json": JSON.stringify({
              kind: "issue",
              owner: "mirabase",
              repo: "mirabase",
              number: 9,
            }),
            "issue/kind.txt": "issue",
            "issue/title.txt": "Search returns other tenants' rows",
            "issue/number.txt": "9",
            "issue/author.txt": "sam",
            "issue/body.md":
              "When I search, I see files from another tenant. This looks like a tenancy bug in retrieval.",
          },
        });
        t.succeeded();
        t.calledTool("post_issue_triage");
        t.check(t.reply, includes(/triage|label|posted/i));
      },
    },
  ],
});
