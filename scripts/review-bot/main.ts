import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type ChangedFile, type Comment, GitHub, type Issue, type Pull, id } from './github.ts';
import { type ReviewInput, reviewComment, reviewInput } from './review-pr.ts';
import { fromApp, isTally, maySummon, tally } from './tally.ts';
import { triageComment, triageInput } from './triage-issue.ts';

type Request =
  | { kind: 'inspect' | 'review'; number: number; head?: string; capped?: boolean }
  | { kind: 'tally'; number: number; command: string };
export type Plan =
  | { kind: 'issue'; number: number; input: ReturnType<typeof triageInput> }
  | { kind: 'review'; number: number; input: ReviewInput }
  | { kind: 'tally'; number: number; command: string };
export type Options = { slug: string; drafts: boolean; reviews: boolean; issuesPerDay?: number | undefined; now?: Date };

const ISSUES_PER_DAY = 20;
type Event = {
  action?: string;
  inputs?: { number?: string };
  issue?: Issue;
  comment?: Comment;
  workflow_run?: {
    event: string;
    conclusion: string;
    path: string;
    display_title: string;
    head_sha?: string;
    pull_requests?: { number: number }[];
  };
};

export async function route(
  api: GitHub,
  name: string,
  event: Event,
  slug: string,
): Promise<Request | undefined> {
  if (name === 'workflow_dispatch') return { kind: 'inspect', number: id(event.inputs?.number) };
  if (name === 'issues' && event.action === 'opened')
    return { kind: 'inspect', number: id(event.issue?.number), capped: true };
  if (
    name === 'issue_comment' &&
    event.action === 'created' &&
    event.issue?.pull_request &&
    event.comment?.user?.type === 'User' &&
    maySummon(event.comment) &&
    isTally(event.comment.body, slug)
  ) {
    return { kind: 'tally', number: id(event.issue.number), command: `timeline-${id(event.comment.id)}` };
  }
  if (name !== 'workflow_run') return;
  const run = event.workflow_run;
  if (run?.conclusion !== 'success' || run.path !== '.github/workflows/review-bot-events.yml') return;
  if (run.event === 'pull_request') {
    const match = /^Review PR ([1-9]\d*)$/.exec(run.display_title);
    if (!match || !run.head_sha || !/^[a-f0-9]{40}$/.test(run.head_sha)) return;
    const number = id(match[1]);
    if (run.pull_requests?.length && !run.pull_requests.some((pr) => pr.number === number)) return;
    // Fork notifications can have an empty PR list. prepare() also verifies GitHub's current head SHA.
    return { kind: 'review', number, head: run.head_sha };
  }
  if (run.event !== 'pull_request_review_comment') return;
  const match = /^Inline tally ([1-9]\d*)$/.exec(run.display_title);
  if (!match) return;
  // Only the comment ID crosses the fork boundary. Read its contents and parent from GitHub again.
  const comment = await api.request<Comment>(`pulls/comments/${id(match[1])}`);
  const prefix = `${api.root}/pulls/`;
  if (
    comment.user?.type !== 'User' ||
    !maySummon(comment) ||
    !isTally(comment.body, slug) ||
    !comment.pull_request_url?.startsWith(prefix)
  )
    return;
  return {
    kind: 'tally',
    number: id(comment.pull_request_url.slice(prefix.length)),
    command: `inline-${id(comment.id)}`,
  };
}

export function marker(plan: Plan): string {
  const key = plan.kind === 'review' ? plan.input.head : plan.kind === 'tally' ? plan.command : 'opened';
  return `<!-- mirabase-repo-agent:${plan.kind}:${plan.number}:${key} -->`;
}
function posted(comments: Comment[], plan: Plan, slug: string): boolean {
  return comments.some((c) => fromApp(c, slug) && c.body?.startsWith(marker(plan) + '\n'));
}
function canReview(pr: Pull, opts: Options): boolean {
  return pr.state === 'open' && opts.reviews && (!pr.draft || opts.drafts);
}

export async function prepare(api: GitHub, req: Request, opts: Options): Promise<Plan | undefined> {
  const issue = await api.request<Issue>(`issues/${req.number}`);
  if (issue.state !== 'open') return;
  let plan: Plan;
  if (req.kind === 'tally') {
    if (!issue.pull_request) return;
    plan = req;
  } else if (issue.pull_request) {
    const pr = await api.request<Pull>(`pulls/${req.number}`);
    if (!canReview(pr, opts) || (req.head && pr.head.sha !== req.head)) return;
    // GitHub exposes at most 3,000 file patches for a pull request.
    const files = await api.list<ChangedFile>(`pulls/${req.number}/files`, 3000);
    plan = { kind: 'review', number: req.number, input: reviewInput(pr, files) };
  } else {
    if (req.kind === 'review') return;
    if (req.capped && (await issueBudgetSpent(api, req.number, opts))) return;
    const labels = (await api.list<{ name: string }>('labels'))
      .map((l) => l.name)
      .filter((l) => /^(?:type|area)\/[a-z0-9-]+$/.test(l) || ['needs-info', 'needs-repro'].includes(l));
    plan = { kind: 'issue', number: req.number, input: triageInput(issue, labels) };
  }
  const comments = await api.list<Comment>(`issues/${plan.number}/comments`);
  return posted(comments, plan, opts.slug) ? undefined : plan;
}

/**
 * Anyone can open an issue, and each one starts a Cloud task, so issue triage stops for the day once the App has
 * answered `issuesPerDay` issues in the last 24 hours, or that many were opened before this one: a task takes minutes,
 * and those of a burst are not answered yet. A maintainer can still replay an issue by number.
 */
async function issueBudgetSpent(api: GitHub, number: number, opts: Options): Promise<boolean> {
  const limit = opts.issuesPerDay ?? ISSUES_PER_DAY;
  const since = new Date((opts.now ?? new Date()).getTime() - 24 * 3600 * 1000).toISOString();
  const recent = await api.list<Comment>(`issues/comments?since=${since}`, 3000);
  const answered = recent.filter(
    (c) => fromApp(c, opts.slug) && c.body?.startsWith('<!-- mirabase-repo-agent:issue:') && (c.created_at ?? since) >= since,
  ).length;
  // `since` goes by the last update, so the list also holds older issues; it holds pull requests too.
  const updated = await api.list<Issue>(`issues?state=all&since=${since}`);
  const before = updated.filter((i) => !i.pull_request && i.number < number && (i.created_at ?? since) >= since).length;
  if (answered < limit && before < limit) return false;
  console.log(`Issue triage paused: ${answered} issues answered and ${before} opened before this one in the last 24 hours (limit ${limit})`);
  return true;
}

export async function publish(
  api: GitHub,
  plan: Plan,
  result: Record<string, unknown>,
  opts: Options,
): Promise<boolean> {
  const comments = await api.list<Comment>(`issues/${plan.number}/comments`);
  if (posted(comments, plan, opts.slug)) return false;
  let body: string;
  if (plan.kind === 'issue') {
    const current = await api.request<Issue>(`issues/${plan.number}`);
    if (current.state !== 'open' || current.pull_request) return false;
    body = triageComment(result, plan.input.labels);
  } else {
    const activity = await tally(api, plan.number, comments, opts.slug);
    const current = await api.request<Pull>(`pulls/${plan.number}`);
    if (current.state !== 'open') return false;
    if (plan.kind === 'review') {
      if (!canReview(current, opts) || current.head.sha !== plan.input.head) return false;
      body = reviewComment(result, plan.input, activity);
    } else body = `## Review tally\n\n${activity}`;
  }
  await api.request(`issues/${plan.number}/comments`, { body: `${marker(plan)}\n${body}` });
  return true;
}

async function main() {
  const env = process.env;
  const api = new GitHub(env.GITHUB_REPOSITORY ?? '', env.REVIEW_GITHUB_TOKEN ?? '');
  const opts = {
    slug: env.REVIEW_APP_SLUG ?? '',
    drafts: env.REVIEW_DRAFTS === 'true',
    reviews: env.REVIEW_PULL_REQUESTS === 'true',
    issuesPerDay: /^\d+$/.test(env.REVIEW_ISSUES_PER_DAY ?? '') ? Number(env.REVIEW_ISSUES_PER_DAY) : undefined,
  };
  if (!opts.slug) throw new Error('Missing GitHub App slug');
  const dir = env.RUNNER_TEMP!;
  const planFile = join(dir, 'mirabase-review-plan.json');
  if (process.argv[2] === 'prepare') {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, 'utf8')) as Event;
    const req = await route(api, env.GITHUB_EVENT_NAME!, event, opts.slug);
    const plan = req && (await prepare(api, req, opts));
    if (plan) writeFileSync(planFile, JSON.stringify(plan), { mode: 0o600 });
    appendFileSync(env.GITHUB_OUTPUT!, `kind=${plan?.kind ?? 'skip'}\n`);
  } else if (process.argv[2] === 'publish') {
    const plan = JSON.parse(readFileSync(planFile, 'utf8')) as Plan;
    const result =
      plan.kind === 'tally' ? {} : JSON.parse(readFileSync(join(dir, 'mirabase-review-result.json'), 'utf8'));
    const sent = await publish(api, plan, result, opts);
    console.log(`${plan.kind} #${plan.number}: ${sent ? 'posted' : 'already handled or out of date'}`);
  } else throw new Error('Expected prepare or publish');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
