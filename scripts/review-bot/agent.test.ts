import assert from 'node:assert/strict';
import { test } from 'node:test';
import { promptFor, resultFromDiff } from './cloud.ts';
import { type Comment, GitHub, type Pull, plain } from './github.ts';
import { marker, type Options, prepare, publish, route } from './main.ts';
import { reviewComment, reviewInput } from './review-pr.ts';
import { isTally } from './tally.ts';
import { triageComment } from './triage-issue.ts';

const repo = 'mirabase/mirabase';
const opts: Options = { slug: 'mirabase-review', drafts: false, reviews: true };
const user = { login: 'contributor', type: 'User' };
const app = { login: 'mirabase-review[bot]', type: 'Bot' };
const issue = {
  number: 5,
  state: 'open',
  title: 'Clarify the Starter instructions',
  body: 'Which compose file?',
};
const pr: Pull = {
  ...issue,
  number: 9,
  pull_request: {},
  head: { sha: 'a'.repeat(40) },
  draft: false,
  changed_files: 1,
};
const file = { filename: 'src/format.ts', patch: '@@ -1 +1 @@\n-old\n+new', status: 'modified', changes: 2 };
const result = { summary: 'Document the correct Compose file.', labels: ['type/docs', 'area/docs'] };

function fixture() {
  const timeline: Comment[] = [];
  const data: Record<string, unknown> = {
    issues: [issue],
    'issues/5': issue,
    'issues/9': { ...pr },
    'pulls/9': { ...pr },
    labels: [{ name: 'type/docs' }, { name: 'area/docs' }, { name: 'priority/p0' }],
    'pulls/9/files': [file],
    'issues/5/comments': timeline,
    'issues/9/comments': timeline,
    'issues/comments': timeline,
    'pulls/9/reviews': [],
    'pulls/9/comments': [],
  };
  const calls: string[] = [];
  const api = new GitHub(repo, 'fixture-token', async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.github.com');
    const path = url.pathname.replace('/repos/mirabase/mirabase/', '');
    calls.push(`${init?.method} ${path}${url.search}`);
    if (init?.method === 'POST') {
      assert.match(path, /^issues\/(5|9)\/comments$/);
      const { body } = JSON.parse(String(init.body));
      timeline.push({ id: timeline.length + 1, user: app, body });
      return Response.json({ id: timeline.length }, { status: 201 });
    }
    let reply = data[path];
    if (reply === undefined) return Response.json({}, { status: 404 });
    if (Array.isArray(reply)) {
      const offset = (Number(url.searchParams.get('page') ?? 1) - 1) * 100;
      reply = reply.slice(offset, offset + 100);
    }
    return Response.json(reply);
  });
  return { api, calls, data, timeline };
}

test('issue opened and manual replay suggest actual labels, with one App-authored response', async () => {
  const { api, timeline } = fixture();
  const request = await route(api, 'issues', { action: 'opened', issue }, opts.slug);
  const plan = await prepare(api, request!, opts);
  assert.equal(plan?.kind, 'issue');
  if (plan?.kind !== 'issue') throw new Error('expected issue');
  assert.deepEqual(plan.input.labels, ['type/docs', 'area/docs']);
  timeline.push({ id: 80, user, body: marker(plan) + '\nA copied marker.' });
  assert.equal(await publish(api, plan, result, opts), true);
  assert.match(timeline.at(-1)!.body!, /Suggested labels: `type\/docs`, `area\/docs`\n\ncc @wanikua$/);
  const replay = await route(api, 'workflow_dispatch', { inputs: { number: '5' } }, opts.slug);
  assert.equal(await prepare(api, replay!, opts), undefined);
  assert.equal(await publish(api, plan, result, opts), false);
});

function prNotification(pull: Pull) {
  return {
    workflow_run: {
      event: 'pull_request',
      conclusion: 'success',
      path: '.github/workflows/review-bot-events.yml',
      display_title: `Review PR ${pull.number}`,
      head_sha: pull.head.sha,
      pull_requests: [{ number: pull.number }],
    },
  };
}

test('PR publishes findings and counts once per current SHA; a subsequent push gets its own review', async () => {
  const { api, data, timeline } = fixture();
  const request = await route(api, 'workflow_run', prNotification(pr), opts.slug);
  const plan = await prepare(api, request!, opts);
  if (plan?.kind !== 'review') throw new Error('expected review');
  const found = {
    summary: 'The formatter changes the return value.',
    findings: [
      { severity: 'P2', file: file.filename, line: 1, explanation: 'Preserve the previous return type.' },
    ],
  };
  assert.equal(await publish(api, plan, found, opts), true);
  assert.match(timeline[0]!.body!, /src\/format\.ts:1/);
  assert.match(timeline[0]!.body!, /Submitted reviews: \*\*0\*\*/);
  assert.match(timeline[0]!.body!, /cc @wanikua$/);
  assert.equal(await prepare(api, request!, opts), undefined);
  const next = { ...pr, head: { sha: 'b'.repeat(40) } };
  data['pulls/9'] = next;
  const updated = await route(api, 'workflow_run', prNotification(next), opts.slug);
  const second = await prepare(api, updated!, opts);
  assert.ok(second && marker(second) !== marker(plan));
  assert.equal(await publish(api, second, { ...found, findings: [] }, opts), true);
});

test('drafts, stale SHAs, closed PRs, and the staged rollout cannot publish an automatic review', async () => {
  const { api, data, timeline } = fixture();
  const req = { kind: 'review' as const, number: pr.number, head: pr.head.sha };
  const plan = (await prepare(api, req, opts))!;
  data['pulls/9'] = { ...pr, draft: true };
  assert.equal(await prepare(api, req, opts), undefined);
  assert.equal(await publish(api, plan, {}, opts), false);
  assert.equal((await prepare(api, req, { ...opts, drafts: true }))?.kind, 'review');
  assert.equal(await prepare(api, req, { ...opts, drafts: true, reviews: false }), undefined);
  data['pulls/9'] = { ...pr, head: { sha: 'b'.repeat(40) } };
  assert.equal(await prepare(api, req, opts), undefined);
  assert.equal(await publish(api, plan, {}, opts), false);
  data['pulls/9'] = { ...pr, state: 'closed' };
  assert.equal(await publish(api, plan, {}, opts), false);
  assert.deepEqual(timeline, []);
});

test('tally is a standalone PR command; paginate all activity, ignore commands and agent replies', async () => {
  const { api, data, timeline, calls } = fixture();
  const cmd = { id: 22, user, author_association: 'COLLABORATOR', body: '@mirabase-review tally' };
  assert.equal(isTally('  @bot TALLY  ', opts.slug), true);
  for (const other of ['I ran /tally', '> /tally', '```\n/tally\n```', '/tally later'])
    assert.equal(isTally(other, opts.slug), false);
  assert.equal(
    await route(api, 'issue_comment', { action: 'created', issue, comment: cmd }, opts.slug),
    undefined,
  );
  assert.equal(
    await route(
      api,
      'issue_comment',
      { action: 'created', issue: pr, comment: { ...cmd, user: app } },
      opts.slug,
    ),
    undefined,
  );
  data['pulls/9'] = { ...pr, draft: true };
  data['pulls/9/reviews'] = [
    ...Array.from({ length: 102 }, () => ({ state: 'COMMENTED' })),
    { state: 'PENDING' },
  ];
  data['pulls/9/comments'] = [
    { user, body: 'Check the tests.' },
    { ...cmd, body: '/tally' },
  ];
  timeline.push(
    cmd,
    { id: 40, user, body: 'Why this change?' },
    { id: 50, user: app, body: 'Earlier summary' },
  );
  const req = (await route(api, 'issue_comment', { action: 'created', issue: pr, comment: cmd }, opts.slug))!;
  const plan = (await prepare(api, req, opts))!;
  assert.equal(plan.kind, 'tally');
  assert.equal(await publish(api, plan, {}, opts), true);
  assert.match(
    timeline.at(-1)!.body!,
    /Submitted reviews: \*\*102\*\*\n- Inline review comments: \*\*1\*\*\n- Timeline comments: \*\*1\*\*$/,
  );
  assert.doesNotMatch(timeline.at(-1)!.body!, /@|findings/i);
  assert.ok(calls.some((c) => c.includes('reviews?per_page=100&page=2')));
  assert.equal(await publish(api, plan, {}, opts), false);
});

test('an inline notification re-reads the real comment and its repository and ignores edited commands', async () => {
  const { api, data } = fixture();
  const event = {
    workflow_run: {
      event: 'pull_request_review_comment',
      conclusion: 'success',
      path: '.github/workflows/review-bot-events.yml',
      display_title: 'Inline tally 123',
    },
  };
  const comment = {
    id: 123,
    body: '/tally',
    user,
    author_association: 'MEMBER',
    pull_request_url: `${api.root}/pulls/9`,
  };
  data['pulls/comments/123'] = comment;
  assert.deepEqual(await route(api, 'workflow_run', event, opts.slug), {
    kind: 'tally',
    number: 9,
    command: 'inline-123',
  });
  for (const updates of [
    { body: 'edited' },
    { user: app },
    { pull_request_url: 'https://api.github.com/repos/example/other/pulls/9' },
    { author_association: 'NONE' },
    { author_association: undefined },
  ]) {
    data['pulls/comments/123'] = { ...comment, ...updates };
    assert.equal(await route(api, 'workflow_run', event, opts.slug), undefined);
  }
});

test('Cloud output is data: validate the single JSON file, labels, paths, mention formatting and patch coverage', () => {
  const patch = [
    'diff --git a/review-bot-result.json b/review-bot-result.json',
    'new file mode 100644',
    'index 0000000..bcdef12',
    '--- /dev/null',
    '+++ b/review-bot-result.json',
    '@@ -0,0 +1 @@',
    '+' + JSON.stringify(result),
    '',
  ].join('\n');
  assert.deepEqual(resultFromDiff(patch), result);
  assert.throws(() => resultFromDiff(patch + patch));
  assert.throws(() => resultFromDiff(patch.replace('+++ b/review-bot-result.json', '+++ b/another-file')));
  assert.throws(() => triageComment(result, ['area/engine']));
  assert.doesNotMatch(triageComment({ ...result, summary: 'Ask @everyone.' }, result.labels), /@everyone/);
  const input = reviewInput(
    { ...pr, changed_files: 2 },
    [file, { ...file, filename: 'large', patch: 'x'.repeat(230) }],
    100,
  );
  assert.equal(input.omitted, 1);
  assert.match(
    reviewComment({ summary: 'One patch inspected.', findings: [] }, input, 'counts'),
    /Reviewed 1\/2/,
  );
  assert.throws(() =>
    reviewComment(
      {
        summary: 'A finding',
        findings: [{ severity: 'P1', file: 'other', line: 1, explanation: 'Wrong file.' }],
      },
      input,
      'counts',
    ),
  );
  assert.match(
    promptFor({ kind: 'review', number: 9, input }, 'Rule from default branch'),
    /Rule from default branch/,
  );
});

test('failed GitHub reads stop publication instead of posting a count of zero', async () => {
  const { api, data, timeline } = fixture();
  delete data['pulls/9/reviews'];
  await assert.rejects(
    publish(api, { kind: 'tally', number: 9, command: 'timeline-123' }, {}, opts),
    /HTTP 404/,
  );
  assert.deepEqual(timeline, []);
});

test('the GitHub file cap stops before an unsupported page and incomplete patches reduce reported coverage', async () => {
  const { api, data, calls } = fixture();
  data['pulls/9/files'] = Array.from({ length: 101 }, () => file);
  assert.equal((await api.list('pulls/9/files', 100)).length, 100);
  assert.ok(calls.every((call) => !call.includes('page=2')));
  const input = reviewInput(pr, [{ ...file, changes: file.changes + 1 }]);
  assert.equal(input.patches.length, 0);
  assert.equal(input.omitted, 1);
});

test('review notifications bind the PR number to GitHub run metadata and verify fork heads on the API', async () => {
  const { api } = fixture();
  const run = prNotification(pr).workflow_run;
  for (const replacement of [
    { conclusion: 'failure' },
    { path: '.github/workflows/ci.yml' },
    { pull_requests: [{ number: 7 }] },
    { head_sha: 'broken' },
  ]) {
    assert.equal(
      await route(api, 'workflow_run', { workflow_run: { ...run, ...replacement } }, opts.slug),
      undefined,
    );
  }
  const forkEvent = { workflow_run: { ...run, pull_requests: [] } };
  const valid = (await route(api, 'workflow_run', forkEvent, opts.slug))!;
  assert.equal((await prepare(api, valid, opts))?.kind, 'review');
  const stale = (await route(
    api,
    'workflow_run',
    { workflow_run: { ...forkEvent.workflow_run, head_sha: 'c'.repeat(40) } },
    opts.slug,
  ))!;
  assert.equal(await prepare(api, stale, opts), undefined);
});

test('only people with write access can summon a tally', async () => {
  const { api } = fixture();
  for (const author_association of ['NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', undefined]) {
    const comment = { id: 30, user, author_association, body: '/tally' };
    assert.equal(await route(api, 'issue_comment', { action: 'created', issue: pr, comment }, opts.slug), undefined);
  }
});

test('issue triage stops for the day at the cap; a maintainer replay still runs', async () => {
  const { api, data, calls } = fixture();
  const now = new Date('2026-12-11T12:00:00Z');
  const answered = (n: number, at: string): Comment[] =>
    Array.from({ length: n }, (_, i) => ({
      id: 100 + i,
      user: app,
      created_at: at,
      body: `<!-- mirabase-repo-agent:issue:${200 + i}:opened -->\nLabels`,
    }));
  const capped = { ...opts, issuesPerDay: 3, now };
  const opened = (await route(api, 'issues', { action: 'opened', issue }, opts.slug))!;
  data['issues/comments'] = answered(3, '2026-12-11T01:00:00Z');
  assert.equal(await prepare(api, opened, capped), undefined);
  assert.ok(calls.some((c) => c.startsWith('GET issues/comments?since=2026-12-10T12:00:00.000Z&per_page=100')));
  const replay = (await route(api, 'workflow_dispatch', { inputs: { number: '5' } }, opts.slug))!;
  assert.equal((await prepare(api, replay, capped))?.kind, 'issue');
  data['issues/comments'] = [...answered(2, '2026-12-11T01:00:00Z'), ...answered(5, '2026-12-10T11:00:00Z')];
  assert.equal((await prepare(api, opened, capped))?.kind, 'issue');
});

test('the cap holds when many issues are opened before the first one is answered', async () => {
  const { api, data, calls } = fixture();
  const now = new Date('2026-12-11T12:00:00Z');
  const capped = { ...opts, issuesPerDay: 3, now };
  const opened = (number: number, created_at: string, more = {}) => ({ ...issue, number, created_at, ...more });
  const burst = Array.from({ length: 50 }, (_, i) => opened(300 + i, '2026-12-11T11:59:00Z'));
  // None of these takes a place: an older issue with a new comment, and a pull request.
  data.issues = [...burst, opened(250, '2026-12-11T11:00:00Z', { pull_request: {} }), opened(7, '2026-12-01T00:00:00Z')];
  const started: number[] = [];
  for (const one of burst) {
    data[`issues/${one.number}`] = one;
    data[`issues/${one.number}/comments`] = [];
    const request = (await route(api, 'issues', { action: 'opened', issue: one }, opts.slug))!;
    if (await prepare(api, request, capped)) started.push(one.number);
  }
  assert.deepEqual(started, [300, 301, 302]);
  assert.ok(calls.some((c) => c.startsWith('GET issues?state=all&since=2026-12-10T12:00:00.000Z&per_page=100')));
  const replay = (await route(api, 'workflow_dispatch', { inputs: { number: '349' } }, opts.slug))!;
  assert.equal((await prepare(api, replay, capped))?.kind, 'issue');
});

test('model text cannot post links or HTML entities', () => {
  const text = plain('See https://evil.example/login & &amp;#64;admin', 200);
  assert.doesNotMatch(text, /https:\/\//);
  assert.doesNotMatch(text, /&amp;#64;/);
  assert.match(text, /&amp;amp;\\#64;/);
});
