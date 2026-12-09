import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('the Cloud client uses stdin, passes the trusted branch and reads a JSON diff without passing GitHub credentials', (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'mirabase-review-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const bin = join(temp, 'review-cli/node_modules/.bin');
  mkdirSync(bin, { recursive: true });
  const output = { summary: 'Clarify the Starter docs.', labels: ['type/docs'] };
  const diff = [
    'diff --git a/review-bot-result.json b/review-bot-result.json',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/review-bot-result.json',
    '@@ -0,0 +1 @@',
    '+' + JSON.stringify(output),
  ].join('\n');
  const fake = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.REVIEW_GITHUB_TOKEN || process.env.CODEX_CLOUD_ACCESS_TOKEN) process.exit(9);
if (args[0] === 'login' && args[1] === '--with-access-token' && fs.readFileSync(0,'utf8').trim() === 'test-only') process.exit(0);
if (args.join(' ') === 'cloud exec --env sandbox --branch main -' && fs.readFileSync(0,'utf8').includes('Clarify the instructions')) console.log('https://chatgpt.com/codex/tasks/task_fixture');
else if (args.join(' ') === 'cloud status task_fixture') console.log('[READY] Triage');
else if (args.join(' ') === 'cloud diff task_fixture') console.log(${JSON.stringify(diff)});
else process.exit(8);
`;
  writeFileSync(join(bin, 'codex'), fake, { mode: 0o700 });
  const plan = {
    kind: 'issue',
    number: 5,
    input: {
      task: 'triage',
      title: 'Clarify the instructions',
      body: 'Which compose file?',
      labels: ['type/docs'],
    },
  };
  writeFileSync(join(temp, 'mirabase-review-plan.json'), JSON.stringify(plan));
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('./cloud.ts', import.meta.url))], {
    cwd: temp,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      RUNNER_TEMP: temp,
      CODEX_CLOUD_ACCESS_TOKEN: 'test-only',
      REVIEW_GITHUB_TOKEN: 'not-for-the-model',
      REVIEW_DEFAULT_BRANCH: 'main',
      REVIEW_CLOUD_ENVIRONMENT: 'sandbox',
    },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(temp, 'mirabase-review-result.json'), 'utf8')), output);
});
