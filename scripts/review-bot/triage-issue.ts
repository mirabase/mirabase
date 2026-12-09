import { type Issue, plain } from './github.ts';
import { cc } from './maintainers.ts';

export function triageInput(issue: Issue, labels: string[]) {
  return { task: 'triage the issue', title: issue.title, body: (issue.body ?? '').slice(0, 16_000), labels };
}

export function triageComment(result: Record<string, unknown>, allowed: string[]): string {
  const labels = result.labels;
  if (
    !Array.isArray(labels) ||
    !labels.length ||
    labels.length > 6 ||
    !labels.every((l) => typeof l === 'string' && allowed.includes(l))
  ) {
    throw new Error('Codex must suggest existing repository labels');
  }
  return [
    '## Issue triage',
    plain(result.summary, 700),
    `Suggested labels: ${[...new Set(labels)].map((l) => `\`${l}\``).join(', ')}`,
    cc,
  ].join('\n\n');
}
